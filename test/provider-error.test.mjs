// A definite, persisted provider error fails the turn without pausing the inbox; every
// ambiguous or cancelled ending still fails closed. Component fixtures use the real extension
// with stub contexts; real-SDK tests run the actual agent session against an offline provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { component, wire, message, info } from './support/component.mjs';
import { make, send, hold, until, sleep, hasPeer, command } from './support/sdk.mjs';

const ERROR_400 = '400 {"type":"error","error":{"type":"invalid_request_error","message":"tool_use ids must be unique"}}';
const stamp = () => new Date().toISOString();
const states = b => info(b).states.map(s => s.state);

// A host whose stub session manager exposes an active branch, like ReadonlySessionManager.getBranch.
async function branchHost(name, opts = {}) {
  const branch = [], { noBranch, throwBranch, ...rest } = opts;
  const b = await component(name, { rpc: true, ...rest, configure: ctx => {
    if (noBranch) return;
    ctx.sessionManager.getBranch = throwBranch ? () => { throw new Error('fixture: branch unavailable'); } : () => branch;
  } });
  return { b, branch };
}
// The SDK persists the very message_end object right after the extension handlers.
async function providerError(b, branch, { persist = true } = {}) {
  const message = { role: 'assistant', stopReason: 'error', errorMessage: '400 invalid_request_error fixture' };
  let entry;
  if (persist) { entry = { type: 'message', id: randomUUID(), parentId: null, timestamp: stamp(), message }; branch.push(entry); }
  await b.emit('message_end', { message });
  return { message, entry };
}
// An ordinary extension notification run, as the real SDK starts it while idle.
async function notification(b) {
  b.setIdle(false); b.controller = new AbortController(); b.ctx.signal = b.controller.signal;
  await b.emit('agent_start');
  await b.emit('message_start', { message: { role: 'custom', customType: 'subagent-notification', content: 'done', details: {} } });
}
// agent_settled.aborted without an aborted run signal.
async function abortedSettle(b) {
  b.setIdle(true); await b.emit('agent_settled', { aborted: true }); b.ctx.signal = undefined; await sleep(10);
}
async function gate(b, id, input = { action: 'run' }) { return b.emit('tool_call', { toolName: 'mesh', toolCallId: id, input }); }
// The Mesh continuation protocol, as in mesh-continuation.test.mjs: Mesh notes a run with continuation
// tasks, issues its permit over the trusted bus and binds the parent run; Cross admits one completion.
const ISSUE = 'pi-mesh:continuation:issue:v1';
const runInput = { action: 'run', tasks: [{ agent: 'worker', task: 'original' }], continuationTasks: [{ agent: 'reviewer', task: 'fixed review' }] };
async function issuePermit(x, callId, runId) {
  await x.emit('tool_call', { toolName: 'mesh', toolCallId: callId, input: runInput });
  let permit;
  x.bus.emit(ISSUE, { version: 1, callId, input: JSON.stringify(runInput), sessionId: x.ctx.sessionManager.getSessionId(), cwd: x.ctx.cwd, reply: p => { permit = p; } });
  permit?.bind(runId);
  return permit;
}
async function startGoal(host, peer) {
  await host.busy();
  const { details } = await host.tool('peer_goal', { action: 'start', objective: 'Fix the authorized metric and verify the load test' });
  await host.tool('peer_goal', { action: 'bind', goalId: details.goalId, peerIds: [peer.peer.instanceId] });
  await host.settled();
  return details.goalId;
}
async function beginDelivery(x, notification) {
  x.setIdle(false); x.controller = new AbortController(); x.ctx.signal = x.controller.signal;
  await x.emit('agent_start');
  await x.emit('message_start', { message: { role: 'custom', ...(notification ?? x.calls.at(-1).message) } });
}

test('component: a persisted provider error drops the queue and keeps the fence across peer turns without pausing', async () => {
  const a = await component('pe-open-a'), { b, branch } = await branchHost('pe-open-b');
  try {
    await b.busy();
    assert.equal((await wire(a, b, message('DROP_ON_ERROR'))).status, 'queued');
    await providerError(b, branch);
    // Entries the SDK flushes after the error are not evidence of omission.
    branch.push({ type: 'custom_message', id: randomUUID(), parentId: null, timestamp: stamp(), customType: 'fixture-flushed', content: 'x', display: false });
    await b.settled(false);
    assert.equal(info(b).stopped, false, 'a definite provider error does not pause the inbox');
    assert.equal(b.calls.length, 0, 'queued peers are never replayed');
    assert.deepEqual(states(b), ['dropped_cancelled']);

    await notification(b);
    assert.equal((await gate(b, 'fenced-1'))?.block, true, 'notification tools stay fenced');
    assert.equal((await wire(a, b, message('BUSY_WHILE_FENCED'))).status, 'busy', 'a fenced run cannot flush, so peers retry');
    await b.settled();
    assert.equal(info(b).stopped, false, 'a clean fenced notification run does not pause the inbox');

    assert.equal((await wire(a, b, message('FRESH_AFTER_PROVIDER_ERROR'))).status, 'submitted');
    await beginDelivery(b);
    await b.settled();
    assert.equal(info(b).stopped, false);
    assert.equal(b.calls.length, 1);
    assert.ok(b.calls.every(c => !JSON.stringify(c).includes('DROP_ON_ERROR')), 'dropped peers never reach the SDK');

    await notification(b);
    assert.equal((await gate(b, 'fenced-2'))?.block, true, 'the settled peer turn did not lift the fence');
    await b.settled();
    assert.equal(info(b).stopped, false);

    await b.busy();
    assert.equal(await gate(b, 'user-1'), undefined, 'a fresh local user turn lifts the fence');
    await b.settled();
  } finally { await b.close(); await a.close(); }
});

test('component: provider error revokes the active goal; inbox stays open', async () => {
  const a = await component('pe-goal-a'), { b, branch } = await branchHost('pe-goal-b');
  try {
    const goalId = await startGoal(b, a);
    assert.equal((await wire(a, b, message('scoped work before the error', { goalId }))).status, 'submitted');
    await beginDelivery(b);
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, false);
    assert.equal((await b.tool('peer_goal', { action: 'status' })).details.goalId, null, 'the failed turn revokes the goal');
    assert.equal((await wire(a, b, message('scoped work after revocation', { goalId }))).status, 'goal_not_authorized');
    assert.equal((await wire(a, b, message('unscoped work after revocation'))).status, 'submitted');
  } finally { await b.close(); await a.close(); }
});

test('component: a provider error revokes an outstanding Mesh continuation permit; the inbox stays open', async () => {
  const a = await component('pe-mesh-a'), { b, branch } = await branchHost('pe-mesh-b');
  try {
    await b.busy();
    const control = await issuePermit(b, 'control-call', 'control-run'), permit = await issuePermit(b, 'parent-call', 'parent-run');
    assert.ok(control); assert.ok(permit);
    await b.settled();
    // Only the ending differs between the two outstanding permits: no new local input revokes them.
    await notification(b);
    await b.settled();
    assert.equal(control.complete({}), true, 'a clean notification turn leaves an outstanding permit');

    await notification(b);
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, false, 'a definite provider error does not pause the inbox');
    const details = { ids: ['mesh:parent-run:1:1'] };
    assert.equal(permit.complete(details), false, 'the failed turn revoked the outstanding permit');

    await beginDelivery(b, { role: 'custom', customType: 'subagent-notification', content: 'done', details });
    assert.equal((await gate(b, 'revoked-continue', { action: 'continue', runId: 'parent-run' }))?.block, true, 'the revoked permit authorizes no continuation');
    assert.equal(permit.claim('revoked-continue'), false);
    await b.settled();
    assert.equal(info(b).stopped, false);
    assert.equal(b.calls.length, 0, 'nothing from the failed or blocked turns reached the SDK');

    assert.equal((await wire(a, b, message('FRESH_AFTER_PERMIT_REVOKED'))).status, 'submitted');
    await beginDelivery(b);
    await b.settled();
    assert.equal(info(b).stopped, false);
    assert.equal(b.calls.length, 1);
    assert.ok(JSON.stringify(b.calls[0]).includes('FRESH_AFTER_PERMIT_REVOKED'), 'the fresh peer is delivered while the inbox is open');
    assert.equal(permit.complete({ ids: ['mesh:parent-run:1:2'] }), false, 'the settled peer turn does not restore the revoked permit');
  } finally { await b.close(); await a.close(); }
});

// Each variant ends the erroring turn with the agent settled; all must latch.
const closed = {
  'unpersisted': async (b, branch) => { await providerError(b, branch, { persist: false }); await b.settled(false); },
  'no-getBranch': async (b, branch) => { await providerError(b, branch); await b.settled(false); },
  'getBranch-throws': async (b, branch) => { await providerError(b, branch); await b.settled(false); },
  'context-edit': async (b, branch) => {
    const { entry } = await providerError(b, branch);
    branch.push({ type: 'context_edit', id: randomUUID(), parentId: null, timestamp: stamp(), targetId: entry.id, replacement: null });
    await b.settled(false);
  },
  'context-edit-replacement': async (b, branch) => {
    const { entry } = await providerError(b, branch);
    branch.push({ type: 'context_edit', id: randomUUID(), parentId: null, timestamp: stamp(), targetId: entry.id, replacement: { content: 'edited' } });
    await b.settled(false);
  },
  'context-edit-malformed-target': async (b, branch) => {
    await providerError(b, branch);
    branch.push({ type: 'context_edit', id: randomUUID(), parentId: null, timestamp: stamp(), targetId: '', replacement: null });
    await b.settled(false);
  },
  'missing-entry-id': async (b, branch) => {
    const { entry } = await providerError(b, branch);
    entry.id = '';
    await b.settled(false);
  },
  'replaced': async (b, branch) => {
    const { message } = await providerError(b, branch, { persist: false });
    branch.push({ type: 'message', id: randomUUID(), parentId: null, timestamp: stamp(), message: { ...message } });
    await b.settled(false);
  },
  'mutated': async (b, branch) => { const { message } = await providerError(b, branch); message.stopReason = 'stop'; await b.settled(false); },
  'later-assistant': async (b, branch) => {
    await providerError(b, branch);
    branch.push({ type: 'message', id: randomUUID(), parentId: null, timestamp: stamp(), message: { role: 'assistant', stopReason: 'stop' } });
    await b.settled(false);
  },
  'settled-aborted': async (b, branch) => { await providerError(b, branch); await abortedSettle(b); },
  'signal-aborted': async (b, branch) => { await providerError(b, branch); b.controller.abort(); await b.settled(false); },
  'compaction-aborted': async (b, branch) => {
    await providerError(b, branch);
    await b.emit('session_compact_failed', { reason: 'threshold', aborted: true, willRetry: false, fromExtension: false });
    await b.settled(false);
  },
};
for (const [variant, ending] of Object.entries(closed)) {
  const opts = variant === 'no-getBranch' ? { noBranch: true } : variant === 'getBranch-throws' ? { throwBranch: true } : {};
  test(`component: a ${variant} provider error fails closed and latches`, async () => {
    const a = await component(`pe-closed-a-${variant}`), { b, branch } = await branchHost(`pe-closed-b-${variant}`, opts);
    try {
      assert.equal(info(b).stopped, false);
      await b.busy();
      assert.equal((await wire(a, b, message(`DROP_${variant}`))).status, 'queued');
      await ending(b, branch);
      assert.equal(info(b).stopped, true, `${variant} must latch`);
      assert.equal(b.calls.length, 0);
      assert.deepEqual(states(b), ['dropped_cancelled'], 'a queued peer is dropped, never replayed');
      assert.equal((await wire(a, b, message(`CLOSED_${variant}`))).status, 'stopped');
    } finally { await b.close(); await a.close(); }
  });
}

test('component: a unknown-provenance provider error fails closed and latches', async () => {
  const a = await component('pe-closed-a-unknown-provenance'), { b, branch } = await branchHost('pe-closed-b-unknown-provenance');
  try {
    assert.equal(info(b).stopped, false);
    // No input event: unknown provenance on main, with or without PR #2.
    b.setIdle(false); b.controller = new AbortController(); b.ctx.signal = b.controller.signal;
    await b.emit('agent_start');
    assert.equal((await wire(a, b, message('DROP_unknown-provenance'))).status, 'busy', 'an unknown live run is not a safe queue gate');
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, true, 'unknown provenance must latch');
    assert.equal(b.calls.length, 0);
    assert.equal((await wire(a, b, message('CLOSED_unknown-provenance'))).status, 'stopped');
  } finally { await b.close(); await a.close(); }
});

test('component: a failed but not aborted compaction does not void the exemption', async () => {
  const a = await component('pe-compaction-a'), { b, branch } = await branchHost('pe-compaction-b');
  try {
    await b.busy();
    await providerError(b, branch);
    await b.emit('session_compact_failed', { reason: 'threshold', errorMessage: 'fixture', aborted: false, willRetry: false, fromExtension: false });
    await b.settled(false);
    assert.equal(info(b).stopped, false);
  } finally { await b.close(); await a.close(); }
});

test('component: an unrelated context_edit targeting an earlier entry does not mask a persisted provider error', async () => {
  const a = await component('pe-unrelated-edit-a'), { b, branch } = await branchHost('pe-unrelated-edit-b');
  try {
    const userEntry = { type: 'message', id: randomUUID(), parentId: null, timestamp: stamp(), message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
    branch.push(userEntry);
    await b.busy();
    await providerError(b, branch);
    branch.push({ type: 'context_edit', id: randomUUID(), parentId: null, timestamp: stamp(), targetId: userEntry.id, replacement: { content: 'redacted' } });
    await b.settled(false);
    assert.equal(info(b).stopped, false, 'context_edit targeting an earlier user entry must not mask the unomitted error');
    assert.equal((await wire(a, b, message('AFTER_UNRELATED_EDIT'))).status, 'submitted');
  } finally { await b.close(); await a.close(); }
});

test('component: idle manual compaction abort does not poison the next turn, unlike automatic compaction abort', async () => {
  const a = await component('pe-manual-compact-a'), { b, branch } = await branchHost('pe-manual-compact-b');
  try {
    await b.emit('session_compact_failed', { reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
    await b.busy();
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, false, 'manual /compact abort outside any turn must not poison the next 400');

    // Contrast: automatic overflow compaction abort still latches.
    await b.busy();
    await providerError(b, branch);
    await b.emit('session_compact_failed', { reason: 'overflow', aborted: true, willRetry: false, fromExtension: false });
    await b.settled(false);
    assert.equal(info(b).stopped, true, 'aborted automatic compaction must latch');
  } finally { await b.close(); await a.close(); }
});

test('component: handled local input after provider error never unfences notifications or extension runs', async () => {
  const a = await component('pe-handled-a'), { b, branch } = await branchHost('pe-handled-b', { guard: true });
  try {
    await b.busy();
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, false);

    // Handled interactive input (starts no run) must not lift the provider-error fence.
    await b.emit('input', { source: 'interactive' });
    await b.emit('before_agent_start', { messageType: 'custom' });
    await notification(b);
    assert.equal((await gate(b, 'after-handled-notify'))?.block, true, 'notification stays fenced after handled local input');
    assert.equal((await wire(a, b, message('BUSY_FENCED_NOTIFY'))).status, 'busy');
    await b.settled();
    assert.equal(info(b).stopped, false, 'clean fenced notification still does not pause the inbox');

    await b.emit('input', { source: 'interactive' });
    await b.busy('extension');
    assert.equal((await b.emit('tool_call', { toolName: 'Agent', input: {} }))?.block, true, 'extension turn stays fenced after handled local input');
    assert.equal((await wire(a, b, message('BUSY_FENCED_EXT'))).status, 'busy');
    await b.settled();
    assert.equal(info(b).stopped, false, 'clean fenced extension turn does not pause the inbox');

    // Only a genuine started local user turn lifts the fence.
    await b.busy();
    assert.equal(await gate(b, 'real-user'), undefined);
    await b.settled();
  } finally { await b.close(); await a.close(); }
});

for (const [variant, ending] of Object.entries({
  'clean': async b => b.settled(),
  'error-persisted': async (b, branch) => { await providerError(b, branch); await b.settled(false); },
  'abort': async b => { b.controller.abort(); await b.settled(false); },
  'toolUse': async b => { await b.emit('message_end', { message: { role: 'assistant', stopReason: 'toolUse' } }); await b.settled(false); },
  'settled-aborted': async b => { await b.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } }); await abortedSettle(b); },
  'compaction-aborted': async b => {
    await b.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await b.emit('session_compact_failed', { reason: 'threshold', aborted: true, willRetry: false, fromExtension: false });
    await b.settled(false);
  },
})) {
  const latching = ['abort', 'toolUse', 'settled-aborted', 'compaction-aborted'].includes(variant);
  test(`component: a fenced notification run ending in ${variant} ${latching ? 'latches' : 'does not pause'}`, async () => {
    const a = await component(`pe-fenced-a-${variant}`), { b, branch } = await branchHost(`pe-fenced-b-${variant}`);
    try {
      await b.busy();
      await providerError(b, branch); await b.settled(false);
      assert.equal(info(b).stopped, false, 'fence established by a definite provider error');
      await notification(b);
      await ending(b, branch);
      assert.equal(info(b).stopped, latching);
    } finally { await b.close(); await a.close(); }
  });
}

test('component: an already paused inbox stays paused after a provider error, even with auto-resume', async () => {
  const a = await component('pe-paused-a'), { b, branch } = await branchHost('pe-paused-b', { autoResume: true });
  try {
    await b.busy(); b.controller.abort(); await b.settled(false);
    assert.equal(info(b).stopped, true, 'an abort pauses the inbox');
    await b.busy();
    await b.emit('message_start', { message: { role: 'user', content: [] } });
    await providerError(b, branch);
    await b.settled(false);
    assert.equal(info(b).stopped, true, 'a provider error never reopens a paused inbox');
    assert.equal((await wire(a, b, message('STILL_PAUSED'))).status, 'stopped');
  } finally { await b.close(); await a.close(); }
});

// The last assistant entry on the branch and whether a later context_edit omits it.
function lastAssistant(b) {
  const branch = b.session.sessionManager.getBranch();
  const index = branch.findLastIndex(e => e.type === 'message' && e.message.role === 'assistant');
  return { entry: branch[index], later: branch.slice(index + 1) };
}

test('real SDK: a non-retryable 400 drops two queued peers without pausing; a fresh peer is delivered', { timeout: 15000 }, async () => {
  const a = await make('pe-400-a', { rpc: true }), b = await make('pe-400-b', { rpc: true });
  const gate = hold(); b.setGate(gate); b.setError(ERROR_400); let prompt;
  try {
    prompt = command(b, 'user request hits a non-retryable provider error');
    await until(() => b.calls.length === 1);
    for (const text of ['DROP_400_ONE', 'DROP_400_TWO']) assert.equal((await send(a, b, text)).details.status, 'queued');
    gate.release(); await prompt; await until(() => b.settled, 'settled after the 400');
    assert.equal(b.calls[0].response.stopReason, 'error');
    assert.equal(b.calls.length, 1, 'no automatic successor provider call');
    assert.equal(info(b).stopped, false, 'the inbox stays open');
    assert.deepEqual(states(b), ['dropped_cancelled', 'dropped_cancelled']);
    const { entry, later } = lastAssistant(b);
    assert.equal(entry.message.stopReason, 'error');
    assert.equal(later.some(e => e.type === 'context_edit'), false, 'the persisted error is not omitted');
    assert.equal((await send(a, b, 'FRESH_AFTER_400')).details.status, 'submitted');
    await until(() => b.calls.length === 2 && b.settled, 'fresh peer delivered');
    assert.equal(hasPeer(b, 'FRESH_AFTER_400'), true);
    assert.ok(b.calls.every(c => !JSON.stringify(c).includes('DROP_400')), 'dropped peers never reach the provider');
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('real SDK DEFAULT retry: a non-retryable 400 never enters backoff and does not pause', { timeout: 15000 }, async () => {
  const a = await make('pe-400-retry-a', { rpc: true }), b = await make('pe-400-retry-b', { retry: true, rpc: true });
  const gate = hold(); b.setGate(gate); b.setError(ERROR_400); let prompt;
  try {
    assert.equal(b.session.autoRetryEnabled, true);
    prompt = command(b, 'user request hits a non-retryable provider error with retry on');
    await until(() => b.calls.length === 1);
    for (const text of ['DROP_400_RETRY_ONE', 'DROP_400_RETRY_TWO']) assert.equal((await send(a, b, text)).details.status, 'queued');
    gate.release(); await prompt; await until(() => b.settled, 'settled after the 400');
    assert.equal(b.events.includes('auto_retry_start'), false, 'a 400 is not retried');
    assert.equal(b.calls.length, 1);
    assert.equal(b.calls[0].response.stopReason, 'error');
    assert.equal(info(b).stopped, false);
    assert.deepEqual(states(b), ['dropped_cancelled', 'dropped_cancelled']);
    assert.equal((await send(a, b, 'FRESH_AFTER_400_RETRY')).details.status, 'submitted');
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('real SDK exhausted retries: the final unomitted error does not pause', { timeout: 15000 }, async () => {
  const a = await make('pe-exhausted-a', { rpc: true }), b = await make('pe-exhausted-b', { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, rpc: true });
  const gate = hold(); b.setGate(gate); b.setError('503 overloaded fixture'); let prompt;
  try {
    prompt = command(b, 'user request exhausts its retries');
    await until(() => b.calls.length === 1);
    b.setError('503 overloaded fixture');
    gate.release(); await prompt; await until(() => b.settled, 'settled after exhausted retries');
    assert.deepEqual(b.calls.map(c => c.response.stopReason), ['error', 'error']);
    assert.equal(b.events.includes('auto_retry_start'), true, 'the SDK did retry once');
    assert.equal(b.calls.length, 2);
    const { entry, later } = lastAssistant(b);
    assert.equal(entry.message.stopReason, 'error');
    assert.equal(later.some(e => e.type === 'context_edit'), false, 'the final attempt is not omitted');
    assert.equal(info(b).stopped, false);
    assert.equal((await send(a, b, 'FRESH_AFTER_EXHAUSTED')).details.status, 'submitted');
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('real SDK DEFAULT retry: abortRetry() in actual backoff still latches and drops queued peers', { timeout: 15000 }, async () => {
  const settledAborted = [];
  const a = await make('pe-abort-retry-a', { rpc: true }), b = await make('pe-abort-retry-b', { retry: true, rpc: true });
  b.session.subscribe(e => { if (e.type === 'agent_settled') settledAborted.push(e.aborted); });
  const gate = hold(); b.setGate(gate); b.setError('503 overloaded fixture'); let prompt;
  try {
    assert.equal(b.session.autoRetryEnabled, true);
    prompt = command(b, 'user request enters a real retry backoff');
    await until(() => b.calls.length === 1);
    for (const text of ['DROP_BACKOFF_ONE', 'DROP_BACKOFF_TWO']) assert.equal((await send(a, b, text)).details.status, 'queued');
    gate.release();
    await until(() => b.events.includes('auto_retry_start') && b.session.isRetrying, 'actual SDK retry backoff');
    await b.session.abortRetry(); await prompt; await sleep(150);
    assert.equal(settledAborted.at(-1), false, 'abortRetry() does not report an aborted settle');
    assert.equal(b.calls[0].signal.aborted, false, 'the old agent signal is not the retry controller');
    assert.equal(b.calls.length, 1, 'zero automatic successor provider calls');
    assert.equal(info(b).stopped, true, 'a backoff cancellation is not a definite error');
    assert.deepEqual(states(b), ['dropped_cancelled', 'dropped_cancelled']);
    const { entry, later } = lastAssistant(b);
    assert.equal(entry.message.stopReason, 'error');
    assert.ok(later.some(e => e.type === 'context_edit' && e.targetId === entry.id), 'the SDK omitted the error before the backoff');
    await assert.rejects(send(a, b, 'still closed'), e => e.code === 'stopped');
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('real SDK: notifications stay fenced after a provider error, also after a peer turn, until a local user turn', { timeout: 15000 }, async () => {
  let executions = 0, notify;
  const a = await make('pe-fence-a', { rpc: true }), b = await make('pe-fence-b', { rpc: true, tools: ['mesh'], extra: pi => {
    notify = round => pi.sendMessage({ customType: 'subagent-notification', content: `Completed ${round}`, details: { ids: [`mesh:fixture:${round}`] } }, { deliverAs: 'followUp', triggerTurn: true });
    pi.registerTool({ name: 'mesh', label: 'Inert Mesh', description: 'No actual children', parameters: Type.Object({ action: Type.Literal('run') }),
      async execute() { executions++; return { content: [{ type: 'text', text: 'inert run created' }] }; },
    });
  } });
  const call = { name: 'mesh', arguments: { action: 'run' } };
  try {
    b.session.setActiveToolsByName(['mesh']);
    b.setError(ERROR_400);
    await command(b, 'user task hits the provider error');
    assert.equal(info(b).stopped, false, 'the provider error does not pause the inbox');
    b.setToolCall(call); notify(1);
    await until(() => b.calls.length === 3 && b.settled, 'fenced notification settled');
    assert.equal(executions, 0, 'notification authority is fenced after the error');
    const first = b.session.agent.state.messages.filter(m => m.role === 'toolResult' && m.toolName === 'mesh').at(-1);
    assert.equal(first?.isError, true); assert.match(JSON.stringify(first.content), /Peer-only\/cancelled turn cannot authorize/);
    assert.equal(info(b).stopped, false, 'the fenced notification settled without pausing the inbox');

    assert.equal((await send(a, b, 'PEER_BETWEEN_NOTIFICATIONS')).details.status, 'submitted');
    await until(() => b.calls.length === 4 && b.settled, 'peer turn settled');
    assert.equal(hasPeer(b, 'PEER_BETWEEN_NOTIFICATIONS'), true);
    b.setToolCall(call); notify(2);
    await until(() => b.calls.length === 6 && b.settled, 'notification after the peer turn settled');
    assert.equal(executions, 0, 'a peer turn does not lift the fence');
    assert.equal(info(b).stopped, false);

    b.setToolCall(call); await command(b, 'user asks for a run after the error');
    await until(() => b.settled, 'local user turn settled');
    assert.equal(executions, 1, 'a local user turn lifts the fence');
    assert.equal(info(b).stopped, false);
    assert.deepEqual(b.errors, []);
  } finally { await b.session.abort(); await b.close(); await a.close(); }
});

test('real SDK auto-resume: a provider error keeps an already paused inbox paused', { timeout: 15000 }, async () => {
  const a = await make('pe-ar-a', { rpc: true }), b = await make('pe-ar-b', { autoResume: true, rpc: true });
  const gate = hold(); b.setGate(gate); let prompt;
  try {
    prompt = command(b, 'user busy turn that gets aborted');
    await until(() => b.calls.length === 1);
    await b.session.abort(); await prompt; await sleep(150);
    assert.equal(info(b).stopped, true, 'the abort paused the inbox');
    b.setError(ERROR_400);
    await command(b, 'user turn that hits the provider error');
    await until(() => b.settled, 'settled after the 400');
    assert.equal(info(b).stopped, true, 'a provider error keeps the paused inbox paused');
    await assert.rejects(send(a, b, 'STILL_PAUSED'), e => e.code === 'stopped');
    await command(b, 'clean user turn reopens under auto-resume');
    await until(() => b.settled, 'clean user turn settled');
    assert.equal(info(b).stopped, false, 'positive control: a clean user turn reopens');
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});
