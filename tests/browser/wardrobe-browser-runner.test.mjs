import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForPageTarget } from '../../scripts/wardrobe-browser-runner.mjs';

test('Chrome target discovery retries transient startup failures with bounded backoff', async () => {
  let requests = 0;
  const delays = [];
  const target = { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/1' };

  const result = await waitForPageTarget('http://127.0.0.1:1234', {
    request: async url => {
      assert.equal(url, 'http://127.0.0.1:1234/json/list');
      requests += 1;
      if (requests < 3) {
        const error = new Error('connection refused while Chrome starts');
        error.code = 'ECONNREFUSED';
        throw error;
      }
      return [target];
    },
    sleep: async milliseconds => delays.push(milliseconds),
    timeoutMs: 5000
  });

  assert.equal(result, target);
  assert.equal(requests, 3);
  assert.deepEqual(delays, [100, 200]);
});

test('Chrome target discovery does not retry permanent HTTP or protocol errors', async () => {
  const permanentError = Object.assign(new Error('malformed debugging response'), { code: 'ERR_INVALID_JSON' });
  let requests = 0;
  await assert.rejects(waitForPageTarget('http://127.0.0.1:1234', {
    request: async () => { requests += 1; throw permanentError; },
    sleep: async () => assert.fail('permanent failures must not be retried'),
    timeoutMs: 1000
  }), /malformed debugging response/);
  assert.equal(requests, 1);
});

test('Chrome target discovery stops retrying when Chrome exits by signal', async () => {
  let running = true;
  let requests = 0;
  const delays = [];

  await assert.rejects(waitForPageTarget('http://127.0.0.1:1234', {
    request: async () => {
      requests += 1;
      running = false;
      throw Object.assign(new Error('connection reset during Chrome shutdown'), { code: 'ECONNRESET' });
    },
    sleep: async milliseconds => delays.push(milliseconds),
    isRunning: () => running,
    timeoutMs: 5000
  }), /Chrome exited before its debugging page target became available/);
  assert.equal(requests, 1);
  assert.deepEqual(delays, [100]);
});
