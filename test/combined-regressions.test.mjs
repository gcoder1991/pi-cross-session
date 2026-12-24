// Combined PR #2 + PR #3 regressions and SDK contract pins:
// - provider error + idle sendUserMessage (clean settle, second error, fresh peer, local lift)
// - provider error + handled local input -> custom notification & sendUserMessage stay fenced
// - idle manual /compact abort vs automatic threshold/overflow compaction abort
// - targeted agent_before_settle context_edit (unrelated vs assistant-targeted)
// - message_end replacement handler ordering (later in-place vs earlier new object)
// - unfenced idle sendUserMessage hitting HTTP 400
// - guard-on vs guard-off peer turn after provider error
// - /cross-session-resume preserving both error and cancel fences
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { component, wire, message, info } from './support/component.mjs';
import { make, send, hold, until, sleep, hasPeer, command } from './support/sdk.mjs';

const ERROR_400 = '400 {"type":"error","error":{"type":"invalid_request_error","message":"tool_use ids must be unique"}}';
const OVERFLOW_ERR = 'prompt is too long: 100000 tokens > 32000 maximum';
const reason = 'Peer-only/cancelled turn cannot authorize task creation, resume, growth or policy changes; ask the local user';
const call = (name, args = {}) => ({ name, arguments: args });
const states = b => info(b).states.map(s => s.state);
const result = (b, name) => b.session.agent.state.messages.filter(m => m.role === 'toolResult' && m.toolName === name).at(-1);
const inert = (name, count, params = Type.Object({})) => pi => pi.registerTool({
  name, label: 'Inert fixture', description: 'No spawn, peer or platform tools', parameters: params,
  async execute() { count.executions++; return { content: [{ type: 'text', text: 'inert execution' }] }; },
});

test('real SDK combined: provider error -> idle sendUserMessage stays open and fenced (clean and second 400) until local user turn', { timeout: 20000 }, async () => {
  const a = await make('comb-ext-a', { rpc: true }), count = { executions: 0 };
  const b = await make('comb-ext-b', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setError(ERROR_400);
    await command(b, 'user turn hits 400');
    await until(() => b.settled, '400 settled');
    assert.equal(info(b).stopped, false, '400 leaves inbox open');

    // Clean idle extension turn after 400 must remain tool-fenced AND must NOT pause the inbox.
    b.setToolCall(call('Agent'));
    await b.session.sendUserMessage('EXT_CLEAN_UNDER_ERROR_FENCE');
    await until(() => b.settled, 'fenced clean extension settled');
    assert.equal(count.executions, 0, 'Agent blocked under provider-error fence');
    assert.equal(result(b, 'Agent')?.isError, true);
    assert.ok(JSON.stringify(result(b, 'Agent').content).includes(reason));
    assert.equal(info(b).stopped, false, 'clean fenced extension turn must not pause inbox');

    // Second 400 inside a fenced idle extension turn also keeps inbox open and fenced.
    b.setError(ERROR_400);
    await b.session.sendUserMessage('EXT_ERROR_UNDER_ERROR_FENCE');
    await until(() => b.settled, 'fenced erroring extension settled');
    assert.equal(info(b).stopped, false, 'second definite 400 in fenced extension turn keeps inbox open');

    // Fresh peer is still admitted, and settling it does not lift the fence for extension input.
    assert.equal((await send(a, b, 'FRESH_PEER_AFTER_FENCED_EXT')).details.status, 'submitted');
    await until(() => b.calls.length === 5 && b.settled, 'fresh peer settled');
    assert.equal(hasPeer(b, 'FRESH_PEER_AFTER_FENCED_EXT'), true);

    b.setToolCall(call('Agent'));
    await b.session.sendUserMessage('EXT_AFTER_PEER_STILL_FENCED');
    await until(() => b.settled, 'post-peer extension settled');
    assert.equal(count.executions, 0, 'peer turn never lifts the provider-error fence');
    assert.equal(info(b).stopped, false);

    // Genuine local user turn lifts the fence.
    b.setToolCall(call('Agent'));
    await command(b, 'USER_LIFTS_FENCE');
    await until(() => b.settled, 'local user settled');
    assert.equal(count.executions, 1, 'local user turn lifts the fence');
    assert.equal(info(b).stopped, false);
    assert.deepEqual(b.errors, []);
  } finally { await b.session.abort(); await b.close(); await a.close(); }
});

test('real SDK combined: provider error -> handled interactive input -> custom notification and sendUserMessage stay fenced', { timeout: 20000 }, async () => {
  const count = { executions: 0 };
  let notify;
  const b = await make('comb-handled-b', {
    rpc: true, guard: true, tools: ['Agent', 'mesh'],
    extra: pi => {
      inert('Agent', count)(pi);
      pi.registerTool({ name: 'mesh', label: 'Inert Mesh', description: 'Inert', parameters: Type.Object({ action: Type.Literal('run') }), async execute() { count.executions++; return { content: [{ type: 'text', text: 'ok' }] }; } });
      pi.on('input', e => e.text === 'HANDLED_NO_RUN' ? { action: 'handled' } : undefined);
      notify = round => pi.sendMessage({ customType: 'subagent-notification', content: `Done ${round}`, details: {} }, { deliverAs: 'followUp', triggerTurn: true });
    },
  });
  try {
    b.session.setActiveToolsByName(['Agent', 'mesh']);
    b.setError(ERROR_400);
    await command(b, 'initial 400');
    await until(() => b.settled);
    assert.equal(info(b).stopped, false);

    await command(b, 'HANDLED_NO_RUN');
    assert.equal(b.calls.length, 1, 'handled input starts no run');

    b.setToolCall(call('mesh', { action: 'run' }));
    notify(1);
    await until(() => b.calls.length === 3 && b.settled, 'notification after handled input settled');
    assert.equal(count.executions, 0, 'custom notification stays fenced after handled local input');
    assert.equal(info(b).stopped, false);

    await command(b, 'HANDLED_NO_RUN');
    b.setToolCall(call('Agent'));
    await b.session.sendUserMessage('EXT_AFTER_HANDLED_LOCAL');
    await until(() => b.calls.length === 5 && b.settled, 'extension turn after handled input settled');
    assert.equal(count.executions, 0, 'extension turn stays fenced after handled local input');
    assert.equal(info(b).stopped, false);

    b.setToolCall(call('Agent'));
    await command(b, 'REAL_USER_TURN');
    await until(() => b.settled);
    assert.equal(count.executions, 1, 'real local user turn lifts the fence');
    assert.deepEqual(b.errors, []);
  } finally { await b.session.abort(); await b.close(); }
});

test('real SDK: idle cancelled manual compaction does not poison the next 400, while aborted auto-compaction latches', { timeout: 20000 }, async () => {
  const failedEvents = [];
  const a = await make('comb-compact-a', { rpc: true });
  const b = await make('comb-compact-b', {
    rpc: true, compaction: { enabled: true, reserveTokens: 16000, keepRecentTokens: 1 },
    extra: pi => {
      pi.on('session_before_compact', () => ({ cancel: true }));
      pi.on('session_compact_failed', e => { failedEvents.push({ reason: e.reason, aborted: e.aborted }); });
    },
  });
  const thresholdHost = await make('comb-thresh-b', {
    rpc: true, compaction: { enabled: true, reserveTokens: 31990, keepRecentTokens: 1 },
    extra: pi => {
      pi.on('session_before_compact', () => ({ cancel: true }));
      pi.on('session_compact_failed', e => { failedEvents.push({ reason: e.reason, aborted: e.aborted }); });
    },
  });
  try {
    // Build enough history so manual compact() reaches session_before_compact.
    await command(b, 'turn one '.repeat(40));
    await command(b, 'turn two '.repeat(40));
    await until(() => b.settled);
    await assert.rejects(() => b.session.compact(), /cancel/i);
    assert.ok(failedEvents.some(e => e.reason === 'manual' && e.aborted === true), 'SDK emitted manual aborted session_compact_failed');

    // Next unrelated turn hitting HTTP 400 must NOT latch.
    b.setError(ERROR_400);
    await command(b, 'turn three hits 400');
    await until(() => b.settled);
    assert.equal(info(b).stopped, false, 'idle manual compaction abort must not poison next 400');
    assert.equal((await send(a, b, 'STILL_OPEN_AFTER_MANUAL_COMPACT')).details.status, 'submitted');
    await until(() => b.settled);

    // Contrast: threshold automatic compaction aborted after a 400 error MUST latch.
    await command(thresholdHost, 'seed one '.repeat(60));
    thresholdHost.setError(ERROR_400);
    await command(thresholdHost, 'seed two hits 400 '.repeat(60));
    await until(() => thresholdHost.settled);
    assert.ok(failedEvents.some(e => e.reason === 'threshold' && e.aborted === true), 'SDK emitted threshold aborted session_compact_failed');
    assert.equal(info(thresholdHost).stopped, true, 'aborted threshold auto-compaction must latch');
    assert.deepEqual(b.errors, []); assert.deepEqual(thresholdHost.errors, []);
  } finally { await b.session.abort(); await thresholdHost.session.abort(); await b.close(); await thresholdHost.close(); await a.close(); }
});

test('real SDK: overflow error with compaction off stays open; with compaction on omits and latches', { timeout: 20000 }, async () => {
  const noCompact = await make('comb-ovf-off', { rpc: true, compaction: false });
  const withCompact = await make('comb-ovf-on', {
    rpc: true, compaction: { enabled: true, reserveTokens: 16000, keepRecentTokens: 1 },
    extra: pi => { pi.on('session_before_compact', () => ({ cancel: true })); },
  });
  try {
    noCompact.setError(OVERFLOW_ERR);
    await command(noCompact, 'overflow with compaction off');
    await until(() => noCompact.settled);
    assert.equal(info(noCompact).stopped, false, 'with compaction disabled, overflow error is unomitted -> stays open');

    await command(withCompact, 'seed history '.repeat(40));
    withCompact.setError(OVERFLOW_ERR);
    await command(withCompact, 'overflow with compaction on');
    await until(() => withCompact.settled);
    const branch = withCompact.session.sessionManager.getBranch();
    const errEntry = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
    assert.ok(branch.some(e => e.type === 'context_edit' && e.targetId === errEntry.id), 'SDK omitted overflow error before recovery');
    assert.equal(info(withCompact).stopped, true, 'with compaction enabled, overflow error is omitted before recovery -> latches');
  } finally { await noCompact.close(); await withCompact.close(); }
});

test('real SDK: agent_before_settle context_edit targeting earlier user entry keeps inbox open; targeting error latches', { timeout: 20000 }, async () => {
  let editMode = 'user';
  const b = await make('comb-edit-b', {
    rpc: true,
    extra: pi => {
      pi.on('agent_before_settle', (_event, ctx) => {
        const branch = ctx.sessionManager.getBranch();
        const target = editMode === 'user'
          ? branch.findLast(e => e.type === 'message' && e.message.role === 'user')
          : branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
        if (!target) return;
        return { entries: [{ type: 'context_edit', targetId: target.id, replacement: editMode === 'user' ? { content: 'redacted user text' } : null }] };
      });
    },
  });
  try {
    editMode = 'user';
    b.setError(ERROR_400);
    await command(b, 'unrelated user edit after 400');
    await until(() => b.settled);
    assert.equal(info(b).stopped, false, 'context_edit targeting an earlier user entry must not mask the assistant error');

    editMode = 'assistant';
    b.setError(ERROR_400);
    await command(b, 'assistant edit after 400');
    await until(() => b.settled);
    assert.equal(info(b).stopped, true, 'context_edit targeting the assistant error entry must latch');
    assert.deepEqual(b.errors, []);
  } finally { await b.session.abort(); await b.close(); }
});

test('real SDK: message_end handler replacement ordering (later same-error stays open; later stop or earlier replacement latches)', { timeout: 20000 }, async () => {
  let laterAction = 'keep-error';
  const after = await make('comb-me-after', {
    rpc: true,
    extra: pi => {
      pi.on('message_end', event => {
        if (event.message.role !== 'assistant' || event.message.stopReason !== 'error') return;
        if (laterAction === 'keep-error') return { message: { ...event.message, errorMessage: 'annotated 400' } };
        if (laterAction === 'mutate-stop') return { message: { ...event.message, stopReason: 'stop' } };
      });
    },
  });
  const before = await make('comb-me-before', {
    rpc: true,
    extraBefore: pi => {
      pi.on('message_end', event => {
        if (event.message.role !== 'assistant' || event.message.stopReason !== 'error') return;
        return { message: { ...event.message, errorMessage: 'replaced before cross-session' } };
      });
    },
  });
  try {
    laterAction = 'keep-error';
    after.setError(ERROR_400);
    await command(after, 'later handler keeps error stopReason');
    await until(() => after.settled);
    assert.equal(info(after).stopped, false, 'later message_end replacement mutates in place and preserves identity');

    laterAction = 'mutate-stop';
    after.setError(ERROR_400);
    await command(after, 'later handler mutates stopReason to stop');
    await until(() => after.settled);
    assert.equal(info(after).stopped, true, 'mutated non-error stopReason fails closed and latches');

    before.setError(ERROR_400);
    await command(before, 'earlier handler replaces message object');
    await until(() => before.settled);
    assert.equal(info(before).stopped, true, 'earlier message_end replacement breaks reference identity -> fails closed');
    assert.deepEqual(after.errors, []); assert.deepEqual(before.errors, []);
  } finally { await after.close(); await before.close(); }
});

test('real SDK: unfenced idle sendUserMessage hitting HTTP 400 drops queued peers, keeps inbox open, and fences notifications', { timeout: 20000 }, async () => {
  const a = await make('comb-ext400-a', { rpc: true }), count = { executions: 0 };
  let notify;
  const b = await make('comb-ext400-b', {
    rpc: true, guard: true, tools: ['Agent'],
    extra: pi => {
      inert('Agent', count)(pi);
      notify = () => pi.sendMessage({ customType: 'subagent-notification', content: 'done', details: {} }, { deliverAs: 'followUp', triggerTurn: true });
    },
  });
  const gate = hold();
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setGate(gate); b.setError(ERROR_400);
    const ext = b.session.sendUserMessage('EXT_TURN_HITS_400');
    await until(() => b.calls.length === 1);
    for (const text of ['DROP_EXT_400_1', 'DROP_EXT_400_2']) assert.equal((await send(a, b, text)).details.status, 'queued');
    gate.release(); await ext; await until(() => b.settled);
    assert.equal(info(b).stopped, false, 'trusted extension turn hitting 400 keeps inbox open');
    assert.deepEqual(states(b), ['dropped_cancelled', 'dropped_cancelled']);

    b.setToolCall(call('Agent')); notify();
    await until(() => b.calls.length === 3 && b.settled);
    assert.equal(count.executions, 0, 'subsequent notification is fenced after extension 400');
    assert.equal(info(b).stopped, false);
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await b.close(); await a.close(); }
});

test('real SDK: guard-on vs guard-off peer turn after HTTP 400 preserves post-peer notification fence', { timeout: 20000 }, async () => {
  for (const guard of [true, false]) {
    const a = await make(`comb-guard-${guard}-a`, { rpc: true }), count = { executions: 0 };
    let notify;
    const b = await make(`comb-guard-${guard}-b`, {
      rpc: true, guard, tools: ['Agent'],
      extra: pi => {
        inert('Agent', count)(pi);
        notify = () => pi.sendMessage({ customType: 'subagent-notification', content: 'done', details: {} }, { deliverAs: 'followUp', triggerTurn: true });
      },
    });
    try {
      b.session.setActiveToolsByName(['Agent']);
      b.setError(ERROR_400);
      await command(b, 'user hits 400');
      await until(() => b.settled);
      assert.equal(info(b).stopped, false);

      b.setToolCall(call('Agent'));
      assert.equal((await send(a, b, 'PEER_AFTER_400')).details.status, 'submitted');
      await until(() => b.calls.length === 3 && b.settled, 'peer turn settled');
      assert.equal(count.executions, guard ? 0 : 1, `guard=${guard} peer direct-tool policy`);

      b.setToolCall(call('Agent')); notify();
      await until(() => b.calls.length === 5 && b.settled, 'notification after peer settled');
      assert.equal(count.executions, guard ? 0 : 1, 'notification remains fenced after peer turn in both guard modes');
      assert.equal(info(b).stopped, false);
      assert.deepEqual(b.errors, []);
    } finally { await b.session.abort(); await b.close(); await a.close(); }
  }
});

test('component: /cross-session-resume preserves both provider-error and real-abort fences', async () => {
  const branch = [];
  const b = await component('comb-resume-b', {
    rpc: true, guard: true,
    configure: ctx => { ctx.sessionManager.getBranch = () => branch; },
  });
  try {
    // 1. Provider-error fence survives /cross-session-resume; fenced extension stays open.
    await b.busy();
    const errMsg = { role: 'assistant', stopReason: 'error', errorMessage: '400' };
    branch.push({ type: 'message', id: randomUUID(), parentId: null, timestamp: new Date().toISOString(), message: errMsg });
    await b.emit('message_end', { message: errMsg });
    await b.settled(false);
    assert.equal(info(b).stopped, false);
    await b.command('cross-session-resume');
    await b.busy('extension');
    assert.equal((await b.emit('tool_call', { toolName: 'Agent', input: {} }))?.block, true, 'resume preserves provider-error fence');
    await b.settled();
    assert.equal(info(b).stopped, false, 'error-fenced extension turn stays open after resume');

    // 2. Real-abort fence survives /cross-session-resume; fenced extension stays blocked and re-latches.
    await b.busy(); b.controller.abort(); await b.settled(false);
    assert.equal(info(b).stopped, true);
    await b.command('cross-session-resume');
    assert.equal(info(b).stopped, false);
    await b.busy('extension');
    assert.equal((await b.emit('tool_call', { toolName: 'Agent', input: {} }))?.block, true, 'resume preserves abort fence');
    await b.settled();
    assert.equal(info(b).stopped, true, 'abort-fenced extension turn re-latches on settle (parity with custom notifications)');
  } finally { await b.close(); }
});
