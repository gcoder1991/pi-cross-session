// The ownership index must answer exactly like a full journal scan, including after
// journal replacement (session switch/fork) and for appended entries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createJiti } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('jiti');
const { PeerGoals, GOAL_ENTRY } = await createJiti(import.meta.url).import('../lib/peer-goal.ts');

// Reference: the journal scan used before the index.
function scanOwner(entries, kind, id) {
  const own = e => e.type === 'custom' && e.customType === GOAL_ENTRY && typeof e.data?.goalId === 'string' ? e.data : undefined;
  const call = (callId, tool) => entries.map(own).find(d => d?.callId === callId && d.tool === tool);
  for (const entry of entries) {
    const data = own(entry);
    if ((kind === 'mesh' ? data?.runs : data?.agents)?.includes(id)) return data.goalId;
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.isError) continue;
    const m = entry.message;
    if (kind === 'mesh' ? m.toolName === 'mesh' && m.details?.run?.id === id : m.toolName === 'Agent' && m.details?.agentId === id) {
      const c = call(m.toolCallId, m.toolName); if (c) return c.goalId;
    }
  }
}

let seed = 7; const rand = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const goalsIds = ['goal-a', 'goal-b', 'goal-c'], tasks = ['task-1', 'task-2', 'task-3', 'task-4'], calls = ['call-1', 'call-2', 'call-3'];
function entry() {
  const goalId = goalsIds[rand(3)], tool = ['mesh', 'Agent'][rand(2)];
  switch (rand(4)) {
    case 0: return { type: 'custom', customType: GOAL_ENTRY, data: { goalId, tool, callId: calls[rand(3)] } };
    case 1: return { type: 'custom', customType: GOAL_ENTRY, data: { goalId, runs: rand(2) ? [tasks[rand(4)]] : [], agents: rand(2) ? [tasks[rand(4)]] : [] } };
    case 2: return { type: 'message', message: { role: 'toolResult', toolName: tool, toolCallId: calls[rand(3)], isError: rand(5) === 0, details: tool === 'mesh' ? { run: { id: tasks[rand(4)] } } : { agentId: tasks[rand(4)] } } };
    default: return { type: 'message', message: { role: 'user', content: 'noise' } };
  }
}

test('peer-goal ownership index matches a full journal scan', () => {
  for (let round = 0; round < 300; round++) {
    let journal = [];
    const goals = new PeerGoals(() => journal, () => {});
    for (let step = 0; step < 40; step++) {
      if (rand(10) === 0) journal = journal.slice(0, rand(journal.length + 1)); // replaced journal (fork/switch)
      else if (rand(15) === 0) journal = journal.map(e => ({ ...e })); // same length, new objects
      else journal = [...journal, entry()];
      for (const kind of ['mesh', 'agent']) for (const id of tasks) {
        assert.equal(goals.owner(kind, id), scanOwner(journal, kind, id), `round ${round} step ${step} ${kind}:${id}`);
      }
    }
  }
});

test('peer-goal ownership index sees in-place appends to the same journal array', () => {
  const journal = [];
  const goals = new PeerGoals(() => journal, data => journal.push({ type: 'custom', customType: GOAL_ENTRY, data }));
  assert.equal(goals.owner('mesh', 'run-1'), undefined);
  goals.bindTasks('goal-a', ['run-1']);
  assert.equal(goals.owner('mesh', 'run-1'), 'goal-a');
  assert.throws(() => goals.bindTasks('goal-b', ['run-1']), /different goal/);
  journal.length = 0;
  assert.equal(goals.owner('mesh', 'run-1'), undefined, 'a truncated journal drops derived ownership');
});
