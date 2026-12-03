import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WEB_ROOT = resolve(ROOT, 'apps/web');
const MIME = { '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function jsonRequest(url) {
  return new Promise((resolvePromise, reject) => {
    const request = http.get(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error(`Chrome debugging endpoint returned ${response.statusCode}`));
        try { resolvePromise(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(1500, () => {
      const error = new Error('Chrome debugging endpoint timed out');
      error.code = 'ETIMEDOUT';
      request.destroy(error);
    });
  });
}

export async function waitForPageTarget(endpoint, { request = jsonRequest, sleep = delay, timeoutMs = 15000, isRunning = () => true } = {}) {
  const deadline = Date.now() + timeoutMs;
  let backoffMs = 100;
  let lastError;
  while (Date.now() < deadline) {
    if (!isRunning()) throw new Error('Chrome exited before its debugging page target became available');
    try {
      const targets = await request(`${endpoint}/json/list`);
      const target = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
      if (target) return target;
    } catch (error) {
      lastError = error;
      if (!['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE'].includes(error.code)) throw error;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(backoffMs, remainingMs));
    backoffMs = Math.min(backoffMs * 2, 1000);
  }
  const detail = lastError ? `: ${lastError.message}` : '';
  throw new Error(`Chrome debugging page target was not ready within ${timeoutMs}ms${detail}`);
}

function startServer() {
  const server = createServer(async (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname); }
    catch { return response.writeHead(400).end(); }
    if (pathname === '/') pathname = '/apps/web/index.html';
    if (!pathname.startsWith('/apps/web/')) return response.writeHead(404).end('Not found');
    const file = resolve(ROOT, `.${pathname}`);
    if (file !== WEB_ROOT && !file.startsWith(`${WEB_ROOT}${sep}`)) return response.writeHead(404).end('Not found');
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Length': body.length, 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch { response.writeHead(404).end('Not found'); }
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolvePromise({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function stopChild(child, exited, page) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (page) {
    try { await page.send('Browser.close', {}, 3000); } catch { /* Chrome may already be shutting down. */ }
  }
  let exit = await Promise.race([exited, delay(3000).then(() => null)]);
  if (!exit) {
    child.kill('SIGTERM');
    exit = await Promise.race([exited, delay(3000).then(() => null)]);
  }
  if (!exit) {
    child.kill('SIGKILL');
    exit = await Promise.race([exited, delay(3000).then(() => null)]);
  }
  if (!exit) throw new Error('Chrome did not exit after SIGTERM and SIGKILL');
}

class DevToolsPage {
  constructor(socket, origin) {
    this.socket = socket; this.origin = origin; this.nextId = 0; this.pending = new Map(); this.listeners = new Map();
    socket.addEventListener('message', event => this.onMessage(event.data));
    socket.addEventListener('close', () => this.failPending(new Error('Chrome closed the DevTools connection')));
    socket.addEventListener('error', () => this.failPending(new Error('Chrome DevTools WebSocket failed')));
  }
  onMessage(raw) {
    let message; try { message = JSON.parse(raw); } catch { return; }
    if (message.id) {
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timeout);
      if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result || {});
      return;
    }
    for (const listener of this.listeners.get(message.method) || []) listener(message.params);
  }
  on(method, listener) {
    const listeners = this.listeners.get(method) || new Set(); listeners.add(listener); this.listeners.set(method, listeners);
  }
  send(method, params = {}, timeoutMs = 5000) {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`Timed out waiting for Chrome DevTools ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async start() {
    await this.send('Page.enable'); await this.send('Runtime.enable'); await this.send('Network.enable');
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    this.on('Fetch.requestPaused', request => {
      let local = false; try { local = new URL(request.request.url).origin === this.origin; } catch { /* block malformed and external URLs */ }
      this.send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId: request.requestId } : { requestId: request.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Browser evaluation failed');
    return result.result?.value;
  }
  async waitFor(expression, label = expression, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs; let last;
    while (Date.now() < deadline) { last = await this.evaluate(expression); if (last) return last; await delay(40); }
    throw new Error(`Browser condition did not become true: ${label}${last === undefined ? '' : ` (last value: ${JSON.stringify(last)})`}`);
  }
  async navigate(pathname) {
    await this.send('Page.navigate', { url: `${this.origin}${pathname}` });
    await this.waitFor('document.readyState === "complete"', `page load ${pathname}`);
  }
  async click(selector) {
    await this.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error('Missing control: ' + ${JSON.stringify(selector)}); if (node.disabled) throw new Error('Control is disabled: ' + ${JSON.stringify(selector)}); node.click(); return true; })()`);
  }
  async clickButton(text, root = 'document') {
    await this.evaluate(`(() => { const root = ${root}; const node = [...root.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(text)}); if (!node) throw new Error('Missing button: ' + ${JSON.stringify(text)}); if (node.disabled) throw new Error('Button is disabled: ' + ${JSON.stringify(text)}); node.click(); return true; })()`);
  }
  async fill(id, value) {
    await this.evaluate(`(() => { const node = document.getElementById(${JSON.stringify(id)}); if (!node) throw new Error('Missing field: ' + ${JSON.stringify(id)}); const ctor = node instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement; Object.getOwnPropertyDescriptor(ctor.prototype, 'value').set.call(node, ${JSON.stringify(String(value))}); node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  async check(id, checked) {
    await this.evaluate(`(() => { const node = document.getElementById(${JSON.stringify(id)}); if (!node) throw new Error('Missing checkbox: ' + ${JSON.stringify(id)}); node.checked = ${Boolean(checked)}; node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  async reload() { await this.send('Page.reload', { ignoreCache: true }); await this.waitFor('document.readyState === "complete"', 'page reload'); }
  async key(key, code, windowsVirtualKeyCode) {
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode });
    if (key.length === 1) await this.send('Input.dispatchKeyEvent', { type: 'char', key, text: key, unmodifiedText: key, code, windowsVirtualKeyCode });
    if (key === 'Enter') await this.send('Input.dispatchKeyEvent', { type: 'char', key, text: '\r', unmodifiedText: '\r', code, windowsVirtualKeyCode });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  }
  async close() { try { await this.socket.close(); } catch { /* already closed */ } }
  failPending(error) { for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(error); } this.pending.clear(); }
}

export async function startWardrobeBrowser() {
  const { server, origin } = await startServer();
  const profile = await mkdtemp(`${tmpdir()}/life-planner-wardrobe-chrome-`);
  let browser; let page; let stderr = ''; let browserExited;
  try {
    browser = spawn(process.env.CHROME_BIN || 'google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--disable-crash-reporter', '--disable-breakpad', '--disable-background-networking', '--disable-component-update',
      '--disable-default-apps', '--disable-sync', '--metrics-recording-only', '--no-first-run', '--no-default-browser-check',
      '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    browserExited = new Promise(resolvePromise => browser.once('exit', (code, signal) => resolvePromise({ code, signal })));
    const spawned = new Promise((resolvePromise, reject) => {
      browser.once('spawn', resolvePromise);
      browser.once('error', reject);
    });
    browser.stderr.setEncoding('utf8'); browser.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-6000); });
    await spawned;
    let endpoint; const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (browser.exitCode !== null) throw new Error(`Chrome exited before startup (${browser.exitCode}). ${stderr}`);
      try {
        const text = await readFile(`${profile}/DevToolsActivePort`, 'utf8'); const port = Number(text.split('\n')[0]);
        if (Number.isInteger(port) && port > 0) { endpoint = `http://127.0.0.1:${port}`; break; }
      } catch { /* Chrome has not written its ephemeral debugging port yet. */ }
      await delay(50);
    }
    if (!endpoint) throw new Error(`Chrome did not expose its debugging endpoint. ${stderr}`);
    const target = await waitForPageTarget(endpoint, { isRunning: () => browser.exitCode === null && browser.signalCode === null });
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out connecting to Chrome DevTools')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Could not connect to Chrome DevTools WebSocket')); }, { once: true });
    });
    page = new DevToolsPage(socket, origin); await page.start();
    return {
      origin, page,
      async setViewport(width, height = 800) { await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }); },
      async setNarrowViewport() { await this.setViewport(360); },
      async clearViewportOverride() { await page.send('Emulation.clearDeviceMetricsOverride'); },
      async close() {
        await stopChild(browser, browserExited, page);
        await page.close();
        await new Promise(resolvePromise => server.close(resolvePromise));
        await rm(profile, { recursive: true, force: true });
      }
    };
  } catch (error) {
    if (browser?.pid) await stopChild(browser, browserExited, page);
    await page?.close();
    await new Promise(resolvePromise => server.close(resolvePromise)); await rm(profile, { recursive: true, force: true }); throw error;
  }
}
