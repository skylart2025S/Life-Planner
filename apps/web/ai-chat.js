(function () {
  'use strict';
  const ID = /^[A-Za-z0-9_-]{1,128}$/;
  const KEYS = ['id', 'title', 'kind', 'start', 'end', 'linked_to', 'fixed'];
  const MSG = {
    auth: 'Sign-in is required. Reconnect your account to continue.',
    network: 'Could not reach the planning service. Try again.',
    ai_unavailable:
      'AI planning is not configured or is temporarily unavailable. No change was applied.',
    ai_request_limit:
      'AI requests are currently disabled or the account request limit was reached. No change was applied.',
    request: 'Check the selected plan and message, then try again.',
    response: 'The planning service returned an unexpected response. No change was applied.',
    conflict:
      'The account plan changed or the preview did not match the loaded plan. Reload it before trying again.',
    canceled: 'Request canceled. No change was applied.',
    consent: 'Choose to share this plan and message before sending.',
    generic: 'The request could not be completed. No change was applied.',
  };
  const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    id = (v) => typeof v === 'string' && ID.test(v),
    exact = (v, keys) =>
      record(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k)),
    clean = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  function validTime(s) {
    if (typeof s !== 'string') return false;
    const m =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
        s,
      );
    if (!m) return false;
    const [, y, mo, d, h, mi, se] = m.map(Number);
    return (
      y >= 2000 &&
      y <= 2100 &&
      mo >= 1 &&
      mo <= 12 &&
      d >= 1 &&
      d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() &&
      h <= 23 &&
      mi <= 59 &&
      se <= 59 &&
      Number.isFinite(Date.parse(s))
    );
  }
  function item(v) {
    if (
      !exact(v, KEYS) ||
      !id(v.id) ||
      typeof v.title !== 'string' ||
      v.title.length < 1 ||
      v.title.length > 200 ||
      typeof v.kind !== 'string' ||
      v.kind.length < 1 ||
      v.kind.length > 32 ||
      !validTime(v.start) ||
      !validTime(v.end) ||
      Date.parse(v.end) <= Date.parse(v.start) ||
      !(v.linked_to === null || id(v.linked_to)) ||
      typeof v.fixed !== 'boolean'
    )
      throw Object.assign(Error('Invalid plan item'), { kind: 'response' });
    return Object.freeze({ ...v, title: clean(v.title), kind: clean(v.kind) });
  }
  function plan(v, want) {
    if (
      !record(v) ||
      v.plan_id !== want ||
      !Number.isSafeInteger(v.revision) ||
      v.revision < 0 ||
      !Array.isArray(v.items) ||
      v.items.length > 500
    )
      throw Object.assign(Error('Invalid plan'), { kind: 'response' });
    const seen = new Set(),
      items = v.items.map((raw) => {
        const x = item(raw);
        if (seen.has(x.id)) throw Object.assign(Error('Duplicate item'), { kind: 'response' });
        seen.add(x.id);
        return x;
      });
    return Object.freeze({ plan_id: v.plan_id, revision: v.revision, items: Object.freeze(items) });
  }
  const same = (a, b) => KEYS.every((k) => a[k] === b[k]);
  function proposal(v, p) {
    if (
      !exact(v, ['type', 'plan_id', 'proposal_id', 'base_revision', 'changes', 'explanation']) ||
      v.type !== 'proposal' ||
      v.plan_id !== p.plan_id ||
      v.base_revision !== p.revision ||
      !id(v.proposal_id) ||
      !Array.isArray(v.changes) ||
      !v.changes.length ||
      v.changes.length > 500 ||
      typeof v.explanation !== 'string' ||
      !v.explanation.length ||
      v.explanation.length > 1000
    )
      throw Object.assign(Error('Proposal does not match selected plan'), { kind: 'conflict' });
    const seen = new Set(),
      changes = v.changes.map((c) => {
        if (!exact(c, ['before', 'after']))
          throw Object.assign(Error('Malformed change'), { kind: 'response' });
        const before = item(c.before),
          after = item(c.after),
          current = p.items.find((x) => x.id === before.id);
        if (!current || !same(current, before) || seen.has(before.id))
          throw Object.assign(Error('Before image mismatch'), { kind: 'conflict' });
        if (
          before.id !== after.id ||
          before.title !== after.title ||
          before.kind !== after.kind ||
          before.linked_to !== after.linked_to ||
          before.fixed !== after.fixed ||
          Date.parse(before.end) - Date.parse(before.start) !==
            Date.parse(after.end) - Date.parse(after.start) ||
          (before.start === after.start && before.end === after.end)
        )
          throw Object.assign(Error('Protected details changed'), { kind: 'response' });
        seen.add(before.id);
        return Object.freeze({ before, after });
      });
    return Object.freeze({
      type: 'proposal',
      plan_id: v.plan_id,
      proposal_id: v.proposal_id,
      base_revision: v.base_revision,
      changes: Object.freeze(changes),
      explanation: clean(v.explanation),
    });
  }
  async function proposalWithAccountSnapshot(v, p, apiClient, signal) {
    if (!record(v) || v.type !== 'proposal' || !Array.isArray(v.changes)) return v;
    const items = [...p.items];
    const verified = new Set(items.map((x) => x.id));
    const loadedRanges = new Set([p.range.from]);
    for (const change of v.changes) {
      if (!record(change) || !record(change.before) || !id(change.before.id)) continue;
      if (verified.has(change.before.id)) continue;
      const before = item(change.before);
      const window = boundedWindow(new Date(before.start));
      if (!loadedRanges.has(window.from)) {
        if (loadedRanges.size >= 8)
          throw Object.assign(Error('Proposal exceeds bounded account-plan verification'), {
            kind: 'conflict',
          });
        loadedRanges.add(window.from);
        const extra = plan(await apiClient.readPlan(p.plan_id, { ...window, signal }), p.plan_id);
        if (extra.revision !== p.revision)
          throw Object.assign(Error('Account plan revision changed during proposal verification'), {
            kind: 'conflict',
          });
        items.push(...extra.items);
      }
      const current = items.find((x) => x.id === before.id);
      if (!current || !same(current, before))
        throw Object.assign(Error('Before image mismatch'), { kind: 'conflict' });
      verified.add(before.id);
    }
    return Object.freeze({ ...p, items: Object.freeze(items) });
  }
  function intent(v, p) {
    if (!record(v)) throw Object.assign(Error('Bad response'), { kind: 'response' });
    if (
      v.type === 'clarification' &&
      exact(v, ['type', 'question']) &&
      typeof v.question === 'string' &&
      v.question.length > 0 &&
      v.question.length <= 500
    )
      return Object.freeze({ type: 'clarification', question: clean(v.question) });
    if (
      v.type === 'unsupported' &&
      exact(v, ['type', 'reason']) &&
      typeof v.reason === 'string' &&
      v.reason.length > 0 &&
      v.reason.length <= 500
    )
      return Object.freeze({ type: 'unsupported', reason: clean(v.reason) });
    if (v.type === 'proposal') return proposal(v, p);
    throw Object.assign(Error('Bad response'), { kind: 'response' });
  }
  function safe(e) {
    if (e?.kind === 'auth' || e?.code === 'invalid_token' || e?.status === 401 || e?.status === 403)
      return { kind: 'auth', message: MSG.auth };
    if (e?.kind === 'network') return { kind: 'network', message: MSG.network };
    if (e?.kind === 'aborted' || e?.name === 'AbortError')
      return { kind: 'canceled', message: MSG.canceled };
    if (e?.kind === 'conflict' || e?.status === 409)
      return { kind: 'conflict', message: MSG.conflict };
    if (e?.code === 'ai_request_limit')
      return { kind: 'ai_request_limit', message: MSG.ai_request_limit };
    if (e?.code === 'ai_unavailable' || e?.code === 'intent_unavailable')
      return { kind: 'ai_unavailable', message: MSG.ai_unavailable };
    if (e?.kind === 'consent' || e?.kind === 'request')
      return { kind: e.kind, message: MSG[e.kind] };
    if (e?.kind === 'response') return { kind: 'response', message: MSG.response };
    return { kind: 'generic', message: MSG.generic };
  }
  const MIN_PLAN_TIME = Date.parse('2000-01-01T00:00:00.000Z');
  const MAX_PLAN_TIME = Date.parse('2100-12-31T23:59:59.999Z');
  const WINDOW_MS = 31 * 864e5;
  function boundedWindow(center) {
    const d = center instanceof Date ? center : new Date(center);
    if (!Number.isFinite(d.getTime())) throw TypeError('Invalid window center');
    let from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 15);
    let to = from + WINDOW_MS;
    if (from < MIN_PLAN_TIME) {
      from = MIN_PLAN_TIME;
      to = Math.min(MAX_PLAN_TIME, from + WINDOW_MS);
    }
    if (to > MAX_PLAN_TIME) {
      to = MAX_PLAN_TIME;
      from = Math.max(MIN_PLAN_TIME, to - WINDOW_MS);
    }
    if (to <= from || to - from > WINDOW_MS)
      throw Object.assign(Error('No valid account-plan window'), { kind: 'request' });
    return Object.freeze({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  }
  function range(now) {
    return boundedWindow(now);
  }
  function page(v) {
    if (
      !record(v) ||
      !Array.isArray(v.plans) ||
      v.plans.length > 20 ||
      !(v.next_after === null || id(v.next_after))
    )
      throw Object.assign(Error('Bad plan list'), { kind: 'response' });
    const seen = new Set(),
      plans = [];
    for (const p of v.plans) {
      if (!record(p) || !id(p.plan_id) || !Number.isSafeInteger(p.revision) || p.revision < 0)
        throw Object.assign(Error('Bad plan summary'), { kind: 'response' });
      if (!seen.has(p.plan_id)) {
        seen.add(p.plan_id);
        plans.push(Object.freeze({ plan_id: p.plan_id, revision: p.revision }));
      }
    }
    return Object.freeze({ plans: Object.freeze(plans), next_after: v.next_after });
  }
  function createController({
    apiClient,
    onState,
    now = () => new Date(),
    createIdempotencyKey,
  } = {}) {
    if (
      apiClient != null &&
      (!record(apiClient) ||
        ['listPlans', 'readPlan', 'chatIntent', 'applyProposal'].some(
          (k) => typeof apiClient[k] !== 'function',
        ))
    )
      throw TypeError('Complete API client required');
    let dead = false,
      gen = 0,
      active = null,
      key = null,
      uncertain = false;
    let state = Object.freeze({
      status: apiClient ? 'idle' : 'unconfigured',
      plans: Object.freeze([]),
      selectedPlan: null,
      snapshotRange: null,
      pendingClarification: null,
      result: null,
      pending: false,
      applying: false,
      uncertainApply: false,
      error: null,
      notice: null,
    });
    function publish(s) {
      if (dead) return;
      state = Object.freeze(s);
      try {
        onState?.(state);
      } catch {}
    }
    function begin() {
      active?.abort();
      const c = new AbortController(),
        n = ++gen;
      active = c;
      return { controller: c, current: () => !dead && n === gen && active === c };
    }
    function finish(op) {
      if (active === op.controller) active = null;
    }
    function fail(op, e) {
      if (!op.current()) return false;
      const x = safe(e);
      if (x.kind === 'auth') {
        key = null;
        uncertain = false;
        publish({
          ...state,
          status: 'unauthenticated',
          plans: Object.freeze([]),
          selectedPlan: null,
          snapshotRange: null,
          result: null,
          pendingClarification: null,
          pending: false,
          applying: false,
          uncertainApply: false,
          error: Object.freeze(x),
          notice: null,
        });
    } else {
      publish({
        ...state,
        status: 'error',
        pending: false,
        applying: false,
        uncertainApply: uncertain,
        ...(x.kind === 'conflict'
          ? { result: null, pendingClarification: null }
          : {}),
        error: Object.freeze(x),
      });
      }
      return false;
    }
    async function refresh() {
      if (!apiClient || dead || state.pending || state.applying || uncertain) return false;
      const op = begin();
      key = null;
      uncertain = false;
      publish({
        ...state,
        status: 'loading-plans',
        plans: Object.freeze([]),
        selectedPlan: null,
        snapshotRange: null,
        result: null,
        pendingClarification: null,
        pending: true,
        error: null,
        notice: null,
      });
      try {
        const p = page(await apiClient.listPlans({ limit: 20, signal: op.controller.signal }));
        if (!op.current()) return false;
        publish({
          status: p.plans.length ? 'plans-ready' : 'empty',
          plans: p.plans,
          selectedPlan: null,
          snapshotRange: null,
          result: null,
          pending: false,
          applying: false,
          uncertainApply: false,
          error: null,
          notice: null,
        });
        return true;
      } catch (e) {
        return fail(op, e);
      } finally {
        finish(op);
      }
    }
    async function selectPlan(planId) {
      if (
        !apiClient ||
        dead ||
        state.pending ||
        state.applying ||
        uncertain ||
        !state.plans.some((p) => p.plan_id === planId)
      )
        return false;
      const op = begin();
      key = null;
      uncertain = false;
      let r;
      try {
        r = range(now());
      } catch (e) {
        return fail(op, e);
      }
      publish({
        ...state,
        status: 'loading-plan',
        selectedPlan: null,
        snapshotRange: r,
        result: null,
        pendingClarification: null,
        pending: true,
        error: null,
        notice: null,
      });
      try {
        const loaded = plan(
          await apiClient.readPlan(planId, { ...r, signal: op.controller.signal }),
          planId,
        );
        if (!op.current()) return false;
        const p = Object.freeze({ ...loaded, range: r });
        publish({
          ...state,
          status: 'plan-ready',
          selectedPlan: p,
          snapshotRange: r,
          pendingClarification: null,
          pending: false,
          error: null,
          notice: `Loaded account plan ${planId}, revision ${p.revision}.`,
        });
        return true;
      } catch (e) {
        return fail(op, e);
      } finally {
        finish(op);
      }
    }
    async function send({ message, sharePlanWithAI, consentBinding } = {}) {
      const selected = state.selectedPlan;
      const pendingClarification = state.pendingClarification;
      const answer = typeof message === 'string' ? message.trim() : message;
      const continuation = pendingClarification
        ? Object.freeze({ ...pendingClarification, answer })
        : null;
      const validBinding = pendingClarification
        ? exact(consentBinding, ['planId', 'revision', 'message', 'continuation']) &&
          exact(consentBinding.continuation, [
            'plan_id', 'revision', 'original_request', 'question', 'answer',
          ]) &&
          consentBinding.continuation.plan_id === pendingClarification.plan_id &&
          consentBinding.continuation.revision === pendingClarification.revision &&
          consentBinding.continuation.original_request === pendingClarification.original_request &&
          consentBinding.continuation.question === pendingClarification.question &&
          consentBinding.continuation.answer === answer
        : exact(consentBinding, ['planId', 'revision', 'message']);
      if (
        sharePlanWithAI !== true ||
        !selected ||
        !validBinding ||
        consentBinding.planId !== selected.plan_id ||
        consentBinding.revision !== selected.revision ||
        consentBinding.message !== message
      ) {
        publish({ ...state, error: Object.freeze({ kind: 'consent', message: MSG.consent }) });
        return false;
      }
      if (!apiClient || dead || state.pending || state.applying || uncertain || !state.selectedPlan)
        return false;
      if (typeof message !== 'string' || !answer || answer.length > 4000) {
        publish({ ...state, error: Object.freeze({ kind: 'request', message: MSG.request }) });
        return false;
      }
      const op = begin(),
        p = state.selectedPlan;
      publish({
        ...state,
        status: 'sending',
        // Keep the clarification visible while its answer is in flight so a
        // transient failure can be retried without losing the question.
        result: continuation ? state.result : null,
        pending: true,
        error: null,
        notice: null,
      });
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        const raw = await apiClient.chatIntent(p.plan_id, {
          message: answer,
          timezone: tz,
          sharePlanWithAI: true,
          ...(continuation ? { continuation } : {}),
          signal: op.controller.signal,
        });
        if (!op.current()) return false;
        const verificationPlan = await proposalWithAccountSnapshot(
          raw,
          p,
          apiClient,
          op.controller.signal,
        );
        if (!op.current()) return false;
        const result = intent(raw, verificationPlan);
        if (!op.current()) return false;
        key = null;
        uncertain = false;
        const nextClarification = result.type === 'clarification' && !continuation
          ? Object.freeze({
              plan_id: p.plan_id,
              revision: p.revision,
              original_request: answer,
              question: result.question,
            })
          : null;
        publish({
          ...state,
          status: result.type === 'proposal' ? 'proposal-ready' : result.type,
          result,
          pendingClarification: nextClarification,
          pending: false,
          error: null,
          uncertainApply: false,
        });
        return true;
      } catch (e) {
        return fail(op, e);
      } finally {
        finish(op);
      }
    }
    function cancelPending() {
      if (dead || !state.pending || !active || state.applying || uncertain) return false;
      active.abort();
      active = null;
      gen++;
      publish({
        ...state,
        status: state.selectedPlan ? 'plan-ready' : state.plans.length ? 'plans-ready' : 'empty',
        pending: false,
        result: null,
        pendingClarification: null,
        error: Object.freeze({ kind: 'canceled', message: MSG.canceled }),
      });
      return true;
    }
    function clearSelection() {
      if (dead || state.pending || state.applying || uncertain) return false;
      key = null;
      uncertain = false;
      publish({
        ...state,
        status: state.plans.length ? 'plans-ready' : 'empty',
        selectedPlan: null,
        snapshotRange: null,
        result: null,
        pendingClarification: null,
        error: null,
        notice: null,
        uncertainApply: false,
      });
      return true;
    }
    function clearResult() {
      if (dead || state.pending || state.applying || uncertain) return false;
      key = null;
      uncertain = false;
      publish({
        ...state,
        status: state.selectedPlan ? 'plan-ready' : state.plans.length ? 'plans-ready' : 'empty',
        result: null,
        pendingClarification: null,
        error: null,
        notice: null,
        uncertainApply: false,
      });
      return true;
    }
    function clearClarification() {
      if (dead || state.pending || state.applying || uncertain || !state.pendingClarification)
        return false;
      publish({
        ...state,
        status: state.selectedPlan ? 'plan-ready' : state.plans.length ? 'plans-ready' : 'empty',
        result: null,
        pendingClarification: null,
        error: null,
        notice: null,
      });
      return true;
    }
    async function confirmProposal({ confirmed } = {}) {
      if (
        confirmed !== true ||
        !apiClient ||
        dead ||
        state.pending ||
        state.applying ||
        state.result?.type !== 'proposal' ||
        !state.selectedPlan
      )
        return false;
      const p = state.selectedPlan,
        q = state.result;
      if (q.plan_id !== p.plan_id || q.base_revision !== p.revision) {
        publish({
          ...state,
          result: null,
          error: Object.freeze({ kind: 'conflict', message: MSG.conflict }),
        });
        return false;
      }
      if (key === null) {
        try {
          key =
            typeof createIdempotencyKey === 'function'
              ? createIdempotencyKey()
              : globalThis.crypto?.randomUUID();
        } catch {
          key = null;
        }
        if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) {
          key = null;
          publish({
            ...state,
            error: Object.freeze({
              kind: 'generic',
              message: 'Secure confirmation is unavailable in this browser. No change was applied.',
            }),
          });
          return false;
        }
      }
      const op = begin();
      publish({
        ...state,
        status: 'applying',
        pending: true,
        applying: true,
        error: null,
        uncertainApply: false,
      });
      try {
        const applied = await apiClient.applyProposal(p.plan_id, q.proposal_id, {
          confirmed: true,
          idempotencyKey: key,
          signal: op.controller.signal,
        });
        if (!op.current()) return false;
        if (
          !record(applied) ||
          applied.plan_id !== p.plan_id ||
          applied.proposal_id !== q.proposal_id ||
          !Number.isSafeInteger(applied.applied_revision) ||
          applied.applied_revision <= q.base_revision
        )
          throw Object.assign(Error('Bad apply result'), { kind: 'response' });
        key = null;
        uncertain = false;
        try {
          const latestData = plan(
            await apiClient.readPlan(p.plan_id, {
              ...state.snapshotRange,
              signal: op.controller.signal,
            }),
            p.plan_id,
          );
          if (!op.current()) return false;
          const latest = Object.freeze({ ...latestData, range: state.snapshotRange });
          if (latest.revision < applied.applied_revision)
            throw Error('Plan read is older than the confirmed revision');
          publish({
            ...state,
            status: 'plan-ready',
            selectedPlan: latest,
            result: null,
            pending: false,
            applying: false,
            uncertainApply: false,
            error: null,
            notice: 'Proposal saved to the account plan and the latest plan was reloaded.',
          });
        } catch {
          if (!op.current()) return false;
          publish({
            ...state,
            status: 'saved-needs-reload',
          selectedPlan: null,
          result: null,
          pendingClarification: null,
            pending: false,
            applying: false,
            error: Object.freeze({
              kind: 'generic',
              message:
                'The proposal was saved, but the account plan could not be reloaded. Load it again to verify; do not retry the change.',
            }),
          });
        }
        return true;
      } catch (e) {
        if (!op.current()) return false;
        const x = safe(e);
        if (x.kind === 'auth') {
          key = null;
          uncertain = false;
          publish({
            ...state,
            status: 'unauthenticated',
            plans: Object.freeze([]),
            selectedPlan: null,
            snapshotRange: null,
            result: null,
            pendingClarification: null,
            pending: false,
            applying: false,
            uncertainApply: false,
            error: Object.freeze(x),
            notice: null,
          });
        } else {
          if (x.kind === 'conflict') {
            key = null;
            uncertain = false;
          } else {
            uncertain = true;
          }
          publish({
            ...state,
            status: uncertain ? 'uncertain-apply' : 'error',
            pending: false,
            applying: false,
            uncertainApply: uncertain,
            error: Object.freeze(x),
          });
        }
        return false;
      } finally {
        finish(op);
      }
    }
    function destroy() {
      if (dead) return;
      dead = true;
      gen++;
      key = null;
      uncertain = false;
      active?.abort();
      active = null;
    }
    onState?.(state);
    return Object.freeze({
      getState: () => state,
      refresh,
      selectPlan,
      clearSelection,
      send,
      cancelPending,
      clearResult,
      clearClarification,
      confirmProposal,
      destroy,
    });
  }
  function init() {
    const $ = (id) => document.getElementById(id),
      root = $('assistant');
    if (!root || !$('ai-chat-controls')) return;
    const avail = $('ai-chat-availability'),
      badge = $('ai-chat-connection-status'),
      controls = $('ai-chat-controls'),
      load = $('ai-chat-load-plans'),
      sel = $('ai-chat-plan'),
      loadPlan = $('ai-chat-load-plan'),
      status = $('ai-chat-status'),
      form = $('ai-chat-form'),
      message = $('ai-chat-message'),
      messageLabel = $('ai-chat-message-label'),
      share = $('ai-chat-share'),
      sendButton = $('ai-chat-send'),
      cancel = $('ai-chat-cancel-request'),
      resultNode = $('ai-chat-result');
    let ctl = null,
      ever = false,
      consentBinding = null,
      answerInput = null;
    const el = (tag, text, cls) => {
      const n = document.createElement(tag);
      if (text !== undefined) n.textContent = text;
      if (cls) n.className = cls;
      return n;
    };
    function render(s) {
      if (s.status === 'unconfigured') {
        avail.hidden = false;
        avail.textContent =
          'Account sign-in is not configured here. No account request has been made.';
        controls.hidden = true;
        return;
      }
      avail.hidden = s.status !== 'unauthenticated';
      if (s.status === 'unauthenticated') {
        avail.textContent =
          'Your account session expired; assistant account data was cleared. Reconnect to continue.';
        controls.hidden = true;
        badge.textContent = 'Session expired';
        message.value = '';
        share.checked = false;
        consentBinding = null;
        answerInput = null;
        form.hidden = true;
        resultNode.replaceChildren();
        resultNode.hidden = true;
        sel.replaceChildren(el('option', 'Choose a plan after loading'));
        sel.value = '';
        status.textContent = '';
        return;
      }
      controls.hidden = false;
      const chosen = s.selectedPlan?.plan_id || sel.value;
      const consentMessage = s.pendingClarification ? answerInput?.value || '' : message.value;
      if (
        consentBinding &&
        (!s.selectedPlan ||
          consentBinding.planId !== s.selectedPlan.plan_id ||
          consentBinding.revision !== s.selectedPlan.revision ||
          consentBinding.message !== consentMessage ||
          (s.pendingClarification &&
            (!exact(consentBinding.continuation, [
              'plan_id', 'revision', 'original_request', 'question', 'answer',
            ]) ||
              consentBinding.continuation.plan_id !== s.pendingClarification.plan_id ||
              consentBinding.continuation.revision !== s.pendingClarification.revision ||
              consentBinding.continuation.original_request !== s.pendingClarification.original_request ||
              consentBinding.continuation.question !== s.pendingClarification.question ||
              consentBinding.continuation.answer !== consentMessage.trim())))
      ) {
        consentBinding = null;
        share.checked = false;
      }
      const opts = [el('option', 'Choose an account plan')];
      opts[0].value = '';
      for (const p of s.plans) {
        const o = el('option', `Plan ${p.plan_id} · revision ${p.revision}`);
        o.value = p.plan_id;
        opts.push(o);
      }
      if (s.status !== 'loading-plans') {
        sel.replaceChildren(...opts);
        sel.value =
          s.selectedPlan?.plan_id || (s.plans.some((p) => p.plan_id === chosen) ? chosen : '');
      }
      if (s.pending)
        status.textContent = s.applying
          ? 'Saving confirmed proposal…'
          : s.status === 'sending'
            ? 'Sending one-time-consented request…'
            : 'Loading account data…';
      else if (s.error) status.textContent = s.error.message;
      else if (s.notice) status.textContent = s.notice;
      else if (s.selectedPlan)
        status.textContent = `Plan ${s.selectedPlan.plan_id}, revision ${s.selectedPlan.revision}: ${s.selectedPlan.items.length} event(s) in the displayed 31-day snapshot.`;
      else if (s.status === 'empty') status.textContent = 'No account-saved plans were found.';
      else if (s.status === 'plans-ready')
        status.textContent = 'Choose an account plan, then load it before sending a message.';
      else
        status.textContent =
          'Sign-in is connected. No request has been made; load account plans to begin.';
      const enabled = !s.pending && !s.applying && !s.uncertainApply;
      load.disabled = !enabled;
      sel.disabled = !enabled || !s.plans.length;
      loadPlan.disabled =
        !enabled || !sel.value || (!!s.selectedPlan && s.selectedPlan.plan_id === sel.value);
      form.hidden = !s.selectedPlan;
      sendButton.disabled = !enabled;
      message.disabled = !enabled;
      share.disabled = !enabled;
      cancel.hidden = !s.pending || s.applying;
      const priorAnswer = answerInput?.value || '';
      resultNode.replaceChildren();
      answerInput = null;
      resultNode.hidden = !s.result && !s.error;
      if (s.result?.type === 'clarification') {
        resultNode.append(el('h3', 'One detail is needed'), el('p', s.result.question));
        if (s.pendingClarification) {
          resultNode.append(el('p', `Original request: ${s.pendingClarification.original_request}`));
          const answerLabel = el('label', 'Your answer to this question');
          answerInput = el('textarea');
          answerInput.id = 'ai-chat-answer';
          answerLabel.htmlFor = answerInput.id;
          answerInput.value = priorAnswer;
          answerInput.maxLength = 4000;
          answerInput.rows = 3;
          answerInput.required = true;
          answerInput.addEventListener('input', () => {
            consentBinding = null;
            share.checked = false;
          });
          const restart = el('button', 'Start a different request', 'cancel-button');
          restart.type = 'button';
          restart.addEventListener('click', () => {
            consentBinding = null;
            share.checked = false;
            ctl?.clearClarification();
          });
          resultNode.append(answerLabel, answerInput, restart);
          message.disabled = true;
          message.hidden = true;
          if (messageLabel) messageLabel.hidden = true;
        } else {
          resultNode.append(
            el('p', 'I still need more detail. Start a new request and include the information above.', 'calendar-caption'),
          );
          message.disabled = false;
          message.hidden = false;
          if (messageLabel) messageLabel.hidden = false;
        }
      } else if (s.result?.type === 'unsupported') {
        message.disabled = false;
        message.hidden = false;
        if (messageLabel) messageLabel.hidden = false;
        resultNode.append(el('h3', 'This request is not supported yet'), el('p', s.result.reason));
      } else if (s.result?.type === 'proposal') {
        message.disabled = false;
        message.hidden = false;
        if (messageLabel) messageLabel.hidden = false;
        resultNode.append(
          el('h3', 'Review the proposed account-plan change'),
          el(
            'p',
            'Nothing is saved until you choose the confirmation button. Your device calendar remains unchanged.',
          ),
        );
        const list = el('ol', undefined, 'ai-proposal-changes');
        for (const c of s.result.changes) {
          const li = el('li');
          li.append(el('strong', `Plan item: ${c.before.title}`));
          const rows = [
            ['Title', c.before.title, c.after.title],
            ['Category', c.before.kind, c.after.kind],
            ['Starts', c.before.start, c.after.start],
            ['Ends', c.before.end, c.after.end],
            ['Linked item', c.before.linked_to || 'None', c.after.linked_to || 'None'],
            ['Fixed time', String(c.before.fixed), String(c.after.fixed)],
            [
              'Duration (minutes)',
              String((Date.parse(c.before.end) - Date.parse(c.before.start)) / 60000),
              String((Date.parse(c.after.end) - Date.parse(c.after.start)) / 60000),
            ],
          ];
          for (const [r, b, a] of rows) li.append(el('p', `${r} · Before: ${b} · After: ${a}`));
          list.append(li);
        }
        resultNode.append(list, el('p', s.result.explanation));
        const yes = el(
          'button',
          s.uncertainApply
            ? 'Retry same confirmation safely'
            : 'Confirm and save proposal to my account plan',
          'primary-button',
        );
        yes.type = 'button';
        yes.addEventListener('click', () =>
          ctl?.confirmProposal({ confirmed: true }).catch(() => {}),
        );
        const no = el('button', 'Cancel proposal', 'cancel-button');
        no.type = 'button';
        no.disabled = s.uncertainApply;
        no.addEventListener('click', () => ctl?.clearResult());
        resultNode.append(yes, no);
        if (s.uncertainApply)
          resultNode.append(
            el(
              'p',
              'Retry reuses the same temporary confirmation key to avoid applying a saved action twice.',
              'calendar-caption',
            ),
          );
      } else if (s.error) {
        message.disabled = false;
        message.hidden = false;
        if (messageLabel) messageLabel.hidden = false;
        resultNode.append(el('p', s.error.message));
      } else {
        message.disabled = false;
        message.hidden = false;
        if (messageLabel) messageLabel.hidden = false;
      }
      message.required = !s.pendingClarification;
    }
    function disconnect() {
      consentBinding = null;
      ctl?.destroy();
      ctl = null;
      sel.replaceChildren(el('option', 'Choose a plan after loading'));
      sel.value = '';
      status.textContent = '';
      resultNode.replaceChildren();
      answerInput = null;
      resultNode.hidden = true;
      message.value = '';
      share.checked = false;
      form.hidden = true;
      controls.hidden = true;
      badge.textContent = 'Not connected';
      avail.hidden = false;
      avail.textContent = ever
        ? 'Sign-in is unavailable; assistant data was cleared and pending requests were canceled.'
        : 'Account sign-in is not configured here. No account request has been made.';
    }
    function connect() {
      ctl?.destroy();
      ctl = null;
      const session = window.LifePlannerSessionProvider;
      if (
        !session ||
        typeof session.getAccessToken !== 'function' ||
        !window.LifePlannerApiClient ||
        !window.LifePlannerAiChat
      ) {
        disconnect();
        return;
      }
      try {
        const api = window.LifePlannerApiClient.createApiClient({
          getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/',
        });
        ctl = createController({ apiClient: api, onState: render });
        ever = true;
        badge.textContent = 'Sign-in available · AI not verified';
        controls.hidden = false;
        avail.hidden = true;
        message.value = '';
        share.checked = false;
      } catch {
        disconnect();
      }
    }
    load.addEventListener('click', () => ctl?.refresh().catch(() => {}));
    sel.addEventListener('change', () => {
      consentBinding = null;
      share.checked = false;
      resultNode.replaceChildren();
      resultNode.hidden = true;
      status.textContent = '';
      loadPlan.disabled = !sel.value;
      if (ctl?.getState().selectedPlan && ctl.getState().selectedPlan.plan_id !== sel.value)
        ctl.clearSelection();
    });
    loadPlan.addEventListener('click', () => {
      if (sel.value) ctl?.selectPlan(sel.value).catch(() => {});
    });
    message.addEventListener('input', () => {
      consentBinding = null;
      share.checked = false;
      ctl?.clearClarification();
    });
    share.addEventListener('change', () => {
      const selected = ctl?.getState().selectedPlan;
      const pendingClarification = ctl?.getState().pendingClarification;
      const outgoing = pendingClarification ? answerInput?.value || '' : message.value;
      consentBinding =
        share.checked && selected
          ? {
              planId: selected.plan_id,
              revision: selected.revision,
              message: outgoing,
              ...(pendingClarification
                ? {
                    continuation: {
                      ...pendingClarification,
                      answer: outgoing.trim(),
                    },
                  }
                : {}),
            }
          : null;
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const consent = share.checked;
      const binding = consentBinding;
      const pendingClarification = ctl?.getState().pendingClarification;
      const outgoing = pendingClarification ? answerInput?.value || '' : message.value;
      share.checked = false;
      consentBinding = null;
      ctl
        ?.send({ message: outgoing, sharePlanWithAI: consent, consentBinding: binding })
        .then((ok) => {
          if (ok) {
            message.value = '';
            if (answerInput) answerInput.value = '';
          }
        })
        .catch(() => {});
    });
    cancel.addEventListener('click', () => ctl?.cancelPending());
    window.addEventListener('lifeplanner:session-changed', connect);
    connect();
  }
  if (typeof module !== 'undefined' && module.exports)
    module.exports = Object.freeze({
      createController,
      normalizePlan: plan,
      normalizeProposal: proposal,
      normalizeIntent: intent,
      safeError: safe,
      snapshotRange: range,
    });
  if (typeof globalThis !== 'undefined')
    globalThis.LifePlannerAiChat = Object.freeze({ createController });
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading')
      document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
  }
})();
