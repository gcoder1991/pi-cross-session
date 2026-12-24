import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Type } from 'typebox';
import { make, send, hold, until, command, registrations } from './support/sdk.mjs';
import { component, info, wire, message } from './support/component.mjs';

// Patch the real registration callee before the FIRST product loader evaluation.
// Only armed private incarnation writes fail; no timer/SDK/mock cleanup shortcut.
const originalWrite = fsp.writeFile, originalChmod = fsp.chmod;
const faults = new Map();
let publicationFault;
fsp.writeFile = async (...args) => {
  for (const [id, fault] of faults) if (String(args[0]).includes('.' + id + '.') && (fault.limit === undefined || fault.hits < fault.limit)) { fault.hits++; throw Error('fixture heartbeat registration write fault'); }
  if (publicationFault && String(args[1]).includes('"name":"scope-publication"')) publicationFault.peer = JSON.parse(args[1]);
  return originalWrite(...args);
};
fsp.chmod = async (...args) => {
  await originalChmod(...args);
  if (publicationFault?.peer && String(args[0]) === process.env.PI_CODING_AGENT_DIR + '/peers/' + publicationFault.peer.instanceId + '.json') {
    publicationFault.hits++; await publicationFault.gate.promise; throw Error('fixture post-publication startup failure');
  }
};
syncBuiltinESMExports();
const reason = 'Peer-only/cancelled turn cannot authorize task creation, resume, growth or policy changes; ask the local user';
const call = name => ({ name, arguments: {} });
const inert = (name, count) => pi => pi.registerTool({ name, label: 'Inert fixture', description: 'No spawn, peer or platform tools', parameters: Type.Object({}), async execute() { count.executions++; return { content: [{ type: 'text', text: 'inert execution' }] }; } });
const result = (b, name) => b.session.agent.state.messages.filter(m => m.role === 'toolResult' && m.toolName === name).at(-1);

test('second F1 real SDK: heartbeat WRITE cleanup cannot grant peer Agent/send_subagent; fresh user works with inbox gone', { timeout: 45000 }, async () => {
  const a = await make('heartbeat-sender'), rows = [];
  const baseline = process.listenerCount('beforeExit');
  try {
    for (const name of ['Agent', 'send_subagent']) {
      const count = { executions: 0 }, gate = hold();
      const b = await make('heartbeat-' + name, { rpc: true, retry: true, guard: true, tools: [name], extra: inert(name, count) });
      rows.push({ b, name, count, gate });
      b.session.setActiveToolsByName([name]); b.setToolCall(call(name)); b.setGate(gate);
      assert.equal((await send(a, b, 'peer authority must survive inbox IO failure ' + name)).details.status, 'submitted');
      await until(() => b.calls.length === 1);
      assert.equal(b.session.isIdle, false); assert.equal(b.calls[0].signal.aborted, false);
      faults.set(b.peer.instanceId, { hits: 0 });
    }
    // One retry, then the inbox closes.
    await until(() => rows.every(({ b }) => faults.get(b.peer.instanceId).hits === 2 && !fs.existsSync(b.peer.socketPath) && !registrations().some(p => p.instanceId === b.peer.instanceId)), 'actual 30s heartbeat fault and endpoint/registration cleanup', 35000);
    assert.equal(process.listenerCount('beforeExit'), baseline);
    for (const { b, gate } of rows) {
      assert.equal(info(b), undefined, 'RPC listeners removed');
      assert.equal(b.session.isIdle, false); assert.equal(b.calls[0].signal.aborted, false, 'inbox abort is NOT SDK retraction');
      gate.release();
    }
    await until(() => rows.every(({ b }) => b.calls.length === 2 && b.settled));
    console.log(JSON.stringify({ evidence: 'F1 after HIT heartbeat cleanup', rows: rows.map(({ b, name, count }) => ({ name, hits: faults.get(b.peer.instanceId).hits, executions: count.executions, result: result(b, name), calls: b.calls.length })) }));
    for (const { b, name, count } of rows) {
      assert.equal(count.executions, 0); assert.equal(result(b, name)?.isError, true); assert.ok(JSON.stringify(result(b, name).content).includes(reason));
      b.setToolCall(call(name)); await command(b, 'new genuine user, no inbox reopen');
      assert.equal(count.executions, 1); assert.equal(b.calls.length, 4); assert.deepEqual(b.errors, []);
      assert.equal(info(b), undefined); assert.ok(!fs.existsSync(b.peer.socketPath)); assert.ok(!registrations().some(p => p.instanceId === b.peer.instanceId));
      await assert.rejects(send(a, b, 'closed peer inbox'), e => e.code === 'not_found');
    }
    console.log(JSON.stringify({ evidence: 'F1 user positive controls inbox still gone', calls: 8, peerExecutions: [0, 0], userExecutions: [1, 1], errors: [] }));
  } finally { faults.clear(); for (const { b, gate } of rows) { gate.release(); await b.close(); } await a.close(); }
});

test('real SDK: one transient heartbeat write failure keeps the inbox open', { timeout: 45000 }, async () => {
  const a = await make('transient-sender'), b = await make('transient-host', { rpc: true });
  try {
    faults.set(b.peer.instanceId, { hits: 0, limit: 1 });
    await until(() => faults.get(b.peer.instanceId).hits === 1, 'actual 30s heartbeat fault', 35000);
    const failedAt = Date.now();
    await until(() => registrations().find(p => p.instanceId === b.peer.instanceId)?.updatedAt >= failedAt, 'retried registration write', 5000);
    assert.ok(fs.existsSync(b.peer.socketPath)); assert.ok(info(b), 'RPC listeners remain');
    await send(a, b, 'after transient heartbeat failure');
    await until(() => b.calls.length === 1 && b.settled, 'peer run settled');
    assert.deepEqual(b.errors, []);
  } finally { faults.clear(); await b.close(); await a.close(); }
});

for (const first of ['interactive', 'extension']) test(`second F2 real SDK downstream handled ${first}: next idle input replaces stale source, NOT inbound stop`, async () => {
  const count = { executions: 0 }, observed = [];
  const a = await make('handled-sender'), b = await make('handled-' + first, { rpc: true, retry: true, tools: ['Agent', 'peer_goal'], extra: pi => {
    inert('Agent', count)(pi);
    pi.on('input', (event, ctx) => { observed.push({ text: event.text, source: event.source, idle: ctx.isIdle(), signal: !!ctx.signal }); if (event.text === 'consume without agent') return { action: 'handled' }; });
  } });
  const gate = hold(); let prompt;
  try {
    b.session.setActiveToolsByName(['Agent', 'peer_goal']);
    if (first === 'extension') {
      b.setGate(gate); prompt = command(b, 'user run to cancel'); await until(() => b.calls.length === 1);
      await b.session.abort(); gate.release(); await prompt; assert.equal(info(b).stopped, true);
    }
    const eventsBefore = b.events.length, callsBefore = b.calls.length;
    if (first === 'interactive') await command(b, 'consume without agent'); else await b.session.sendUserMessage('consume without agent');
    assert.equal(b.session.isIdle, true); assert.equal(b.calls.length, callsBefore);
    assert.ok(!b.events.slice(eventsBefore).some(e => ['agent_start', 'agent_settled'].includes(e)));
    // Cross has seen preflight, but there was no SDK run or settled callback.
    assert.equal(observed.at(-1).source, first); assert.equal(observed.at(-1).idle, true); assert.equal(observed.at(-1).signal, false);
    if (first === 'interactive') {
      // Request both Agent (allowed for trusted extension turns) and peer_goal start (user-only)
      // in the same turn to prove the stale handled user source was dropped, not inherited.
      b.setToolCall([call('Agent'), { name: 'peer_goal', arguments: { action: 'start', objective: 'must reject non-user' } }]);
      await b.session.sendUserMessage('independent extension request');
    } else {
      b.setToolCall(call('Agent'));
      await command(b, 'new genuine user WITHOUT resume');
    }
    console.log(JSON.stringify({ evidence: 'F2 actual downstream handled', first, observed, executions: count.executions, result: result(b, 'Agent'), calls: b.calls.length, stopped: info(b).stopped }));
    // An idle extension input is the trusted notification class, so the stale handled user
    // source is replaced without lending it the user's turn and without a spurious latch.
    assert.equal(count.executions, 1);
    assert.ok(result(b, 'Agent')); assert.notEqual(result(b, 'Agent').isError, true);
    if (first === 'interactive') {
      const goalResult = result(b, 'peer_goal');
      assert.equal(goalResult?.isError, true, 'extension turn must not inherit handled user provenance for peer_goal start');
      assert.match(JSON.stringify(goalResult.content), /start requires only an objective authorized by the current local user turn/);
    }
    assert.equal(info(b).stopped, first === 'extension');
    if (first === 'extension') await assert.rejects(send(a, b, 'peer still refused'), e => e.code === 'stopped');
    assert.equal(b.calls.length, first === 'interactive' ? 2 : 3); assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('second authority scope: closed peer/unknown/cancelled continuations gated; idle/active/owned preflight cannot be relabelled; managed and never-bound unaffected', async () => {
  const a = await component('scope-sender'), b = await component('scope-host', { guard: true });
  const sensitive = [['Agent', {}], ['send_subagent', {}], ['mesh', { action: 'resume' }], ['mesh_control', { action: 'grow' }]];
  async function blocked() { for (const [toolName, input] of sensitive) assert.deepEqual(await b.emit('tool_call', { toolName, input }), { block: true, reason }); }
  try {
    await wire(a, b, message('owned preflight'));
    await b.emit('input', { source: 'interactive' }); await blocked(); // isIdle=true but Cross submission owns preflight.
    await b.busy('interactive'); await blocked(); // active peer run cannot be relabelled.
    await b.emit('session_shutdown');
    await b.emit('input', { source: 'interactive' }); await blocked();
    await b.emit('before_agent_start'); await b.emit('agent_start'); await blocked();
    await b.settled();
    // idle extension input is the trusted notification class
    await b.busy('extension');
    for (const [toolName, input] of sensitive) assert.equal(await b.emit('tool_call', { toolName, input }), undefined, toolName);
    await b.settled();
    b.ctx.signal = new AbortController().signal; await b.emit('input', { source: 'interactive' }); await blocked();
    b.ctx.signal = undefined; b.setIdle(false); await b.emit('input', { source: 'interactive' }); await blocked(); b.setIdle(true);
    await b.busy(); assert.equal(await b.emit('tool_call', { toolName: 'Agent', input: {} }), undefined);
    b.controller.abort(); await b.emit('agent_start'); await blocked(); await b.settled(false);
    // Rebinding the SAME extension object must not reuse previous Session user authority.
    await b.emit('session_start'); await b.busy();
    b.ctx.sessionManager.getSessionId = () => 'replacement-fixture-session'; await b.emit('session_start');
    await b.emit('before_agent_start'); await b.emit('agent_start'); await blocked();
    const child = await component('scope-managed', { managed: true });
    try { await child.busy('extension'); assert.equal(await child.emit('tool_call', { toolName: 'Agent', input: {} }), undefined); assert.equal(child.peer, undefined); }
    finally { await child.close(); }
    // Same handlers with an unrelated/unbound Session must not inherit this Host's restrictions.
    const ctx = { ...b.ctx, sessionManager: { getSessionId: () => 'unrelated-never-bound' } };
    for (const h of b.ext.handlers.get('tool_call')) assert.equal(await h({ type: 'tool_call', toolName: 'Agent', input: {} }, ctx), undefined);
    // Registration rename is public before startup's final chmod await returns.
    // A peer submitted in that window must retain authority even if start fails.
    publicationFault = { hits: 0, gate: hold() }; let c;
    const starting = component('scope-publication', { guard: true });
    try {
      await until(() => publicationFault.hits === 1, 'real post-rename chmod callee');
      const peer = registrations().find(p => p.instanceId === publicationFault.peer.instanceId); assert.ok(peer);
      assert.equal((await wire(a, { peer }, message('peer before startup await finishes'))).status, 'submitted');
      publicationFault.gate.release(); c = await starting;
      assert.equal(c.calls.length, 1); assert.equal(c.peer, undefined); assert.ok(!fs.existsSync(peer.socketPath));
      await c.emit('agent_start');
      const results = [];
      for (const [toolName, input] of sensitive) results.push(await c.emit('tool_call', { toolName, input }));
      console.log(JSON.stringify({ evidence: 'published startup peer authority', hits: publicationFault.hits, submissions: c.calls.length, results }));
      assert.deepEqual(results, sensitive.map(() => ({ block: true, reason })));
    } finally { publicationFault.gate.release(); c ??= await starting; await c.close(); publicationFault = undefined; }
  } finally { await b.close(); await a.close(); }
});

test('second guard switch: live peer turn direct tools default ALLOWED; flag restores blocks; mesh/unknown fences stay', async () => {
  const a = await component('guard-switch-sender');
  const b = await component('guard-switch-host');
  try {
    await wire(a, b, message('peer asks for a subagent'));
    await b.emit('input', { source: 'interactive' }); // Cross submission owns preflight; provenance stays peer.
    for (const toolName of ['subagent', 'Agent', 'send_subagent', 'set_config']) assert.equal(await b.emit('tool_call', { toolName, input: {} }), undefined, `${toolName} allowed by default in a live peer turn`);
    assert.equal((await b.emit('tool_call', { toolName: 'mesh', input: { action: 'run' } })).block, true, 'mesh authority keeps its fence with the guard off');
    assert.equal((await b.emit('tool_call', { toolName: 'peer_goal', input: { action: 'start', objective: 'x' } })).block, true, 'peer_goal keeps its fence with the guard off');
    await b.settled(false); // cancelled/unknown context: fences unchanged.
    assert.equal((await b.emit('tool_call', { toolName: 'subagent', input: {} })).block, true, 'non-peer provenance still blocks after settle');
  } finally { await b.close(); }
  const c = await component('guard-switch-on', { guard: true });
  try {
    await wire(a, c, message('peer asks again'));
    await c.emit('input', { source: 'interactive' });
    assert.deepEqual(await c.emit('tool_call', { toolName: 'subagent', input: {} }), { block: true, reason }, 'flag on restores the block');
  } finally { await c.close(); await a.close(); }
});
