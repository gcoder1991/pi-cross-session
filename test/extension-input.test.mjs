// Extension-submitted input (pi sendUserMessage, InputSource "extension") that starts a new
// turn while the SDK is idle is the trusted notification class: tool authority and a clean settle,
// never the user's turn. Busy-time steers, observed cancellation and unknown sources gain nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { make, send, hold, until, command } from './support/sdk.mjs';
import { component, info, wire, message } from './support/component.mjs';

const reason = 'Peer-only/cancelled turn cannot authorize task creation, resume, growth or policy changes; ask the local user';
const call = name => ({ name, arguments: {} });
// This is an inert fixture, NOT the platform Agent tool and never creates a child.
const inert = (name, count) => pi => pi.registerTool({ name, label: 'Inert fixture', description: 'No spawn, peer or platform tools', parameters: Type.Object({}), async execute() { count.executions++; return { content: [{ type: 'text', text: 'inert execution' }] }; } });
const result = (b, name) => b.session.agent.state.messages.filter(m => m.role === 'toolResult' && m.toolName === name).at(-1);
const blocked = { block: true, reason };

test('real SDK: an idle extension user message is a trusted in-process turn', { timeout: 15000 }, async () => {
  const a = await make('ext-A'), count = { executions: 0 };
  const b = await make('ext-B', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  try {
    b.session.setActiveToolsByName(['Agent']); b.setToolCall(call('Agent'));
    // sendUserMessage → prompt(..., { source: "extension" }): the production path of pi.sendUserMessage.
    await b.session.sendUserMessage('EXTENSION_CONTINUATION');
    await until(() => b.settled, 'extension turn settled');
    // --cross-session-guard is on, so the authority is the notification carve-out, not the peer one.
    assert.equal(count.executions, 1); assert.ok(result(b, 'Agent')); assert.notEqual(result(b, 'Agent').isError, true);
    assert.equal(b.calls.length, 2); assert.equal(info(b).stopped, false, 'a clean extension turn does not latch');
    // Peers are not paused and pending traffic flows as after any safe turn.
    assert.equal((await send(a, b, 'AFTER_EXTENSION_TURN')).details.status, 'submitted');
    await until(() => b.calls.length === 3 && b.settled, 'peer message submitted after the extension turn');
    assert.match(JSON.stringify(b.calls[2].messages), /AFTER_EXTENSION_TURN/);
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
    console.log(JSON.stringify({ evidence: 'real SDK sendUserMessage extension turn', executions: count.executions, calls: b.calls.length, stopped: info(b).stopped, errors: [...a.errors, ...b.errors].length }));
  } finally { await b.close(); await a.close(); }
});

test('real SDK: extension input after an observed abort stays fenced until local input', { timeout: 15000 }, async () => {
  const a = await make('ext-abort-A'), count = { executions: 0 };
  const b = await make('ext-abort-B', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  const gate = hold(); let prompt;
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setGate(gate); prompt = command(b, 'user run to cancel'); await until(() => b.calls.length === 1);
    await b.session.abort(); gate.release(); await prompt;
    assert.equal(info(b).stopped, true);
    // Extension input must not launder the cancellation fence it would otherwise inherit.
    b.setToolCall(call('Agent')); await b.session.sendUserMessage('EXTENSION_AFTER_ABORT');
    await until(() => b.settled, 'fenced extension turn settled');
    assert.equal(count.executions, 0); assert.equal(result(b, 'Agent')?.isError, true);
    assert.ok(JSON.stringify(result(b, 'Agent').content).includes(reason));
    assert.equal(info(b).stopped, true, 'the fence survives the extension turn');
    await assert.rejects(send(a, b, 'peer still refused'), e => e.code === 'stopped');
    b.setToolCall(call('Agent')); await command(b, 'USER_AFTER_ABORT');
    await until(() => b.settled, 'local user turn settled');
    assert.equal(count.executions, 1, 'fresh local user input restores authority');
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
    console.log(JSON.stringify({ evidence: 'real SDK extension input stays fenced after abort', extensionExecutions: 0, userExecutions: 1, stopped: info(b).stopped }));
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('component: a local steer revokes extension authority; the turn still settles cleanly', async () => {
  const x = await component('steer-ext', { guard: true, rpc: true });
  try {
    await x.busy('extension');
    assert.equal(await x.emit('tool_call', { toolName: 'Agent', input: {} }), undefined, 'idle extension input is trusted');
    await x.emit('input', { source: 'interactive' }); // busy, so a steer rather than a new turn
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked);
    await x.settled();
    assert.equal(info(x).stopped, false, 'a steered extension turn keeps a known origin');
  } finally { await x.close(); }
});

test('component: unknown non-local input sources fail closed', async () => {
  const x = await component('future-source', { guard: true, rpc: true });
  try {
    await x.busy('future-source');
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked);
    await x.settled();
    assert.equal(info(x).stopped, true, 'an unknown origin still latches');
  } finally { await x.close(); }
});

test('component: an extension turn cannot start a peer goal', async () => {
  const x = await component('goal-ext', { guard: true, rpc: true });
  try {
    await x.busy('extension');
    await assert.rejects(x.tool('peer_goal', { action: 'start', objective: 'x' }), /start requires only an objective authorized by the current local user turn/);
    // Parity with notification turns: the tool_call gate itself passes non-start peer_goal actions.
    assert.equal(await x.emit('tool_call', { toolName: 'peer_goal', input: { action: 'bind' } }), undefined);
  } finally { await x.close(); }
});

test('component: extension input during a peer turn gains nothing', async () => {
  const a = await component('peer-ext-A'), b = await component('peer-ext-B', { guard: true });
  try {
    assert.equal((await wire(a, b, message('peer'))).status, 'submitted');
    // Our own submitted peer preflight owns the turn; the input event changes nothing.
    await b.busy('extension');
    assert.deepEqual(await b.emit('tool_call', { toolName: 'Agent', input: {} }), blocked, 'the guard flag is on, and the turn was never relabelled');
  } finally { await b.close(); await a.close(); }
});

test('component: handled extension preflight grants no tool_call authority before agent_start', async () => {
  const x = await component('preflight-ext', { guard: true, rpc: true });
  try {
    await x.emit('input', { source: 'extension' }); // handled: stays in preflight, no agent_start
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked, 'preflight must not leak notification authority');
  } finally { await x.close(); }
});

test('component: local steer during preflight or before a second custom message keeps notification authority revoked', async () => {
  const x = await component('steer-preflight-ext', { guard: true, rpc: true });
  try {
    await x.emit('input', { source: 'extension' }); // idle preflight
    x.setIdle(false);
    await x.emit('input', { source: 'interactive' }); // steer during preflight (e.g. async before_agent_start)
    x.controller = new AbortController(); x.ctx.signal = x.controller.signal;
    await x.emit('agent_start');
    await x.emit('message_start', { message: { role: 'user', content: [] } });
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked, 'preflight steer revokes extension authority');
    await x.settled();
    assert.equal(info(x).stopped, false, 'steered extension turn keeps known origin');

    // Busy local steer into a custom notification cannot be undone by a later custom message in the same turn.
    x.setIdle(false); x.controller = new AbortController(); x.ctx.signal = x.controller.signal;
    await x.emit('agent_start');
    await x.emit('message_start', { message: { role: 'custom', customType: 'subagent-notification', details: {} } });
    assert.equal(await x.emit('tool_call', { toolName: 'Agent', input: {} }), undefined);
    await x.emit('input', { source: 'interactive' });
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked);
    await x.emit('message_start', { message: { role: 'custom', customType: 'subagent-notification', details: {} } });
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked, 'a second custom message cannot undo a busy local steer');
    await x.settled();
    assert.equal(info(x).stopped, false);
  } finally { await x.close(); }
});

test('component: trusted extension turn allows peer_goal bind/unbind/cancel/complete (never start) and narrows on goal-owned notifications', async () => {
  const a = await component('goal-ext-peer'), b = await component('goal-ext-host', { guard: true, rpc: true });
  try {
    await b.busy();
    const { details: started } = await b.tool('peer_goal', { action: 'start', objective: 'User authorized goal' });
    assert.equal(await b.emit('tool_call', { toolName: 'Agent', toolCallId: 'goal-agent-call', input: {} }), undefined);
    await b.emit('tool_result', { toolName: 'Agent', toolCallId: 'goal-agent-call', details: { agentId: 'owned-agent-1' }, isError: false });
    await b.settled();

    await b.busy('extension');
    await assert.rejects(b.tool('peer_goal', { action: 'start', objective: 'nope' }), /start requires only an objective authorized by the current local user turn/);
    const bound = await b.tool('peer_goal', { action: 'bind', goalId: started.goalId, peerIds: [a.peer.instanceId] });
    assert.deepEqual(bound.details.peerIds, [a.peer.instanceId]);
    const unbound = await b.tool('peer_goal', { action: 'unbind', goalId: started.goalId, peerIds: [a.peer.instanceId] });
    assert.deepEqual(unbound.details.peerIds, []);

    // A goal-owned notification joining the extension turn narrows it to the goal's scope.
    await b.emit('message_start', { message: { role: 'custom', customType: 'subagent-notification', details: { ids: ['owned-agent-1'] } } });
    assert.deepEqual(await b.emit('tool_call', { toolName: 'set_config', input: {} }), blocked, 'goal-owned notification narrows extension turn');
    assert.equal(await b.emit('tool_call', { toolName: 'Agent', input: { resume: 'owned-agent-1' } }), undefined);
    await assert.rejects(b.tool('peer_goal', { action: 'bind', goalId: started.goalId, peerIds: [a.peer.instanceId] }), /requires local/);
    const completed = await b.tool('peer_goal', { action: 'complete', goalId: started.goalId });
    assert.equal(completed.details.goalId, null);
    await b.settled();

    // Cancel also works from an unscoped trusted extension turn.
    await b.busy();
    const { details: second } = await b.tool('peer_goal', { action: 'start', objective: 'Second goal' });
    await b.settled();
    await b.busy('extension');
    const cancelled = await b.tool('peer_goal', { action: 'cancel', goalId: second.goalId });
    assert.equal(cancelled.details.goalId, null);
    await b.settled();
  } finally { await b.close(); await a.close(); }
});

test('real SDK: busy-time extension steer during guarded peer turn gains nothing', { timeout: 15000 }, async () => {
  const a = await make('busy-ext-A'), count = { executions: 0 };
  const b = await make('busy-ext-B', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  const gate = hold();
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setGate(gate);
    assert.equal((await send(a, b, 'PEER_OWNED_TURN')).details.status, 'submitted');
    await until(() => b.calls.length === 1);
    b.setToolCall(call('Agent'));
    await b.session.sendUserMessage('BUSY_EXTENSION_STEER', { deliverAs: 'steer' });
    gate.release();
    await until(() => b.calls.length === 3 && b.settled, 'steered peer turn settled');
    assert.equal(count.executions, 0, 'busy extension steer cannot grant authority to a peer turn');
    assert.equal(result(b, 'Agent')?.isError, true);
    assert.ok(JSON.stringify(result(b, 'Agent').content).includes(reason));
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await b.close(); await a.close(); }
});

test('real SDK: queued peer flushes behind a clean trusted extension turn; deferred sendUserMessage from agent_settled works', { timeout: 15000 }, async () => {
  const a = await make('flush-ext-A'), count = { executions: 0 };
  let triggerDeferred = false;
  const b = await make('flush-ext-B', {
    rpc: true, guard: true, tools: ['Agent'],
    extra: pi => {
      inert('Agent', count)(pi);
      pi.on('agent_settled', () => {
        if (!triggerDeferred) return;
        triggerDeferred = false;
        pi.sendUserMessage('DEFERRED_FROM_AGENT_SETTLED');
      });
    },
  });
  const gate = hold();
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setGate(gate);
    const extTurn = b.session.sendUserMessage('HELD_EXTENSION_TURN');
    await until(() => b.calls.length === 1);
    assert.equal((await send(a, b, 'QUEUED_BEHIND_EXTENSION')).details.status, 'queued');
    gate.release();
    await extTurn;
    await until(() => b.calls.length === 2 && b.settled, 'queued peer flushed behind extension turn');
    assert.equal(info(b).stopped, false);
    assert.match(JSON.stringify(b.calls[1].messages), /QUEUED_BEHIND_EXTENSION/);

    // Trigger ctx.sendUserMessage inside agent_settled (deferred settled action path).
    triggerDeferred = true;
    b.setToolCalls([null, call('Agent')]);
    await command(b, 'TRIGGER_DEFERRED_EXTENSION');
    await until(() => b.calls.length === 5 && b.settled, 'deferred extension turn ran and settled');
    assert.equal(count.executions, 1, 'deferred sendUserMessage from agent_settled is trusted');
    assert.equal(info(b).stopped, false);
    assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await b.close(); await a.close(); }
});
