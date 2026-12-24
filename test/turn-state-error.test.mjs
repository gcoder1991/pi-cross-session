// Pure unit tests for the provider-error fail-without-latch state: no SDK, sockets or timers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createJiti } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('jiti');
const { TurnState } = await createJiti(import.meta.url).import('../lib/turn-state.ts');

function fixture() { const aborts = []; const turn = new TurnState(() => aborts.push(turn.snapshot())); return { turn, aborts }; }
const noGoals = () => [];
const fresh = () => new AbortController().signal;

// A local user turn whose assistant ends in a definite provider error with the `message_end` object.
function definiteError(turn, signal = fresh(), m = {}) {
  turn.input(true, true, 0); turn.agentStart(signal); turn.message('user', noGoals); turn.assistantEnd('error', m);
  return m;
}
// The same turn failed through fail() and settled: cancelled and fenced until a local user turn starts.
function fenced(turn) { definiteError(turn); turn.fail(); turn.settle(); }
// A notification run in the fenced state, as the extension sees before_agent_start.
function notification(turn) { turn.beforeAgentStart('custom'); turn.agentStart(fresh()); }

test('turn-state-error: a definite provider error is never safe and is reported as provider evidence', () => {
  const { turn, aborts } = fixture(), m = definiteError(turn);
  assert.equal(turn.assistantEnd('error', m), false, 'an error is not an observed abort');
  assert.deepEqual(turn.outcome(), { safe: false, userTurn: false });
  assert.equal(turn.providerError(), m);
  assert.equal(turn.providerError(true), undefined, 'an aborted settle voids the evidence');
  assert.equal(turn.errorFenced(), false, 'the error turn itself is not a clean fenced run');
  assert.equal(aborts.length, 0);
});

const voiding = [
  ['an aborted signal', ({ turn, aborts }, c) => { c.abort(); assert.equal(aborts.length, 1); }],
  ['an aborted compaction', ({ turn }) => turn.compactionAborted()],
  ['a mid-turn cancel', ({ turn }) => turn.cancel()],
  ['a missing message', ({ turn }) => turn.assistantEnd('error')],
  ['a null message', ({ turn }) => turn.assistantEnd('error', null)],
  ['a retry run with no assistant end', ({ turn }, c) => turn.agentStart(c.signal)],
  ['a retry that ends in stop', ({ turn }) => turn.assistantEnd('stop')],
  ...['aborted', 'toolUse', 'length'].map(reason => [`stop reason ${reason}`, ({ turn }) => turn.assistantEnd(reason, {})]),
];
for (const [name, voids] of voiding) test(`turn-state-error: ${name} voids the provider-error exemption`, () => {
  const { turn, aborts } = fixture(), c = new AbortController();
  const m = definiteError(turn, c.signal);
  assert.equal(turn.providerError(), m, 'positive control: the error is evidence before it is voided');
  voids({ turn, aborts }, c);
  assert.equal(turn.providerError(), undefined);
});

test('turn-state-error: unknown provenance voids the provider-error exemption', () => {
  const { turn } = fixture(), m = {};
  turn.input(false, true, 0); turn.agentStart(fresh()); turn.message('user', noGoals); turn.assistantEnd('error', m);
  assert.equal(turn.providerError(), undefined);
  assert.equal(turn.errorFenced(), false);
});

test('turn-state-error: fail() fences notifications until a local user turn starts', () => {
  const { turn } = fixture(); definiteError(turn);
  turn.fail(); turn.settle();
  assert.equal(turn.cancelled, true);
  notification(turn); turn.message('custom', () => ['goal-1']);
  assert.equal(turn.queueable, false, 'a fenced run can never flush, so peers get busy');
  assert.equal(turn.continuable, false);
  assert.equal(turn.notification, false, 'a fenced notification keeps known origin without tool authority');
  turn.assistantEnd('stop');
  assert.equal(turn.outcome().safe, false);
  assert.equal(turn.errorFenced(), true, 'clean except for the inherited fence');
  assert.equal(turn.errorFenced(true), false);
  assert.equal(turn.providerError(), undefined, 'a stop is not provider evidence');
  turn.settle();
  assert.equal(turn.cancelled, true, 'an ordinary notification run never lifts the fence');
});

test('turn-state-error: the fence survives a peer turn', () => {
  const { turn } = fixture();
  fenced(turn);
  turn.submit('k', {});
  assert.equal(turn.cancelled, false, 'a peer run is not itself cancelled');
  turn.agentStart(fresh()); turn.message('custom', () => ['goal-1']);
  assert.equal(turn.notification, false, 'peer text never grants notification authority');
  assert.equal(turn.queueable, true);
  turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });
  turn.settle();
  assert.equal(turn.cancelled, true, 'the fence is restored when the peer run settles');
  notification(turn); turn.message('custom', noGoals);
  assert.equal(turn.queueable, false);
  turn.assistantEnd('stop');
  assert.equal(turn.errorFenced(), true, 'a notification after a settled peer turn is still fenced');
  turn.settle();
  assert.equal(turn.cancelled, true);
});

test('turn-state-error: only a local user turn lifts the fence', () => {
  const { turn } = fixture();
  fenced(turn);
  turn.input(true, true, 0); turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  turn.assistantEnd('stop'); turn.settle();
  assert.equal(turn.cancelled, false);
  turn.submit('k', {}); turn.agentStart(fresh()); turn.assistantEnd('stop'); turn.settle();
  assert.equal(turn.cancelled, false, 'no restore once the local user turn lifted the fence');
});

test('turn-state-error: fence() clears the fence at an incarnation boundary', () => {
  const { turn } = fixture();
  fenced(turn); turn.fence(); turn.restart(true);
  turn.submit('k', {}); turn.agentStart(fresh()); turn.assistantEnd('stop'); turn.settle();
  assert.equal(turn.cancelled, false);
});

test('turn-state-error: a real cancel() takes over from the provider-error fence', () => {
  const { turn } = fixture();
  fenced(turn); turn.cancel();
  turn.submit('k', {}); turn.agentStart(fresh()); turn.assistantEnd('stop'); turn.settle();
  assert.equal(turn.cancelled, false, 'a peer submission can only happen after a local reopen');
});

test('turn-state-error: a handled local input never lifts the provider-error fence', () => {
  const { turn } = fixture();
  fenced(turn);
  turn.input(true, true, 0); // handled: no run follows
  assert.equal(turn.cancelled, true, 'handled local input leaves the fence intact');
  // A following custom notification stays fenced and settles errorFenced without lifting it.
  turn.beforeAgentStart('custom'); turn.agentStart(fresh()); turn.message('custom', noGoals);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false); assert.equal(turn.queueable, false);
  turn.assistantEnd('stop'); assert.equal(turn.outcome().safe, false); assert.equal(turn.errorFenced(), true);
  turn.settle(); assert.equal(turn.cancelled, true);
  // Handled local input followed by abandon() or idle extension input also stays fenced.
  turn.input(true, true, 100);
  assert.equal(turn.abandon(true, 60_100, 60_000), true);
  assert.equal(turn.cancelled, true);
  turn.input(true, true, 200);
  turn.input(false, true, 201, true);
  turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false); assert.equal(turn.queueable, false);
  turn.assistantEnd('stop'); assert.equal(turn.outcome().safe, false); assert.equal(turn.errorFenced(), true);
  turn.settle(); assert.equal(turn.cancelled, true);
  // A following peer turn only suspends the fence and restores it on settle.
  turn.submit('k', {}); turn.agentStart(fresh()); turn.assistantEnd('stop'); turn.settle();
  assert.equal(turn.cancelled, true, 'the provider-error fence outlives handled input and peer runs');
});

test('turn-state-error: idle extension input under provider-error fence has known origin without tool authority', () => {
  const { turn } = fixture(), m2 = {};
  fenced(turn);
  turn.input(false, true, 0, true);
  turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false);
  assert.equal(turn.queueable, false); assert.equal(turn.continuable, false);
  turn.assistantEnd('stop');
  assert.equal(turn.outcome().safe, false);
  assert.equal(turn.errorFenced(), true, 'clean fenced extension run does not pause the inbox');
  assert.equal(turn.errorFenced(true), false);
  turn.settle(); assert.equal(turn.cancelled, true);

  // A second definite provider error in a fenced extension run stays provider evidence.
  turn.input(false, true, 0, true);
  turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  turn.assistantEnd('error', m2);
  assert.equal(turn.providerError(), m2);
  turn.fail(); turn.settle(); assert.equal(turn.cancelled, true);
});

test('turn-state-error: idle extension input after a real cancel() is never exempt', () => {
  const { turn } = fixture(), m2 = {};
  turn.input(true, true, 0); turn.agentStart(fresh()); turn.message('user', noGoals); turn.cancel(); turn.settle();
  turn.input(false, true, 0, true); turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false); assert.equal(turn.queueable, false);
  turn.assistantEnd('stop');
  assert.equal(turn.outcome().safe, false);
  assert.equal(turn.errorFenced(), false, 'a real cancellation is never exempted as a provider error');
  turn.assistantEnd('error', m2);
  assert.equal(turn.providerError(), undefined, 'a real cancellation voids the provider-error exemption');
});

test('turn-state-error: unfenced idle extension input hitting a provider error is eligible evidence', () => {
  const { turn } = fixture(), m = {};
  turn.input(false, true, 0, true); turn.beforeAgentStart('user'); turn.agentStart(fresh()); turn.message('user', noGoals);
  assert.equal(turn.notification, true);
  turn.assistantEnd('error', m);
  assert.equal(turn.providerError(), m);
});

test('turn-state-error: restart() is self-contained and resume() preserves active fences while clearing stale turn state', () => {
  const m = {};
  const restarted = fixture().turn;
  fenced(restarted); restarted.compactionAborted();
  restarted.restart(true); // without fence()
  assert.equal(restarted.cancelled, false);
  definiteError(restarted, fresh(), m);
  assert.equal(restarted.providerError(), m, 'restart() cleared stale compaction and fence state');
  restarted.settle();
  restarted.submit('k', {}); restarted.agentStart(fresh()); restarted.assistantEnd('stop'); restarted.settle();
  assert.equal(restarted.cancelled, false, 'old error fence does not survive restart()');

  const resumed = fixture().turn;
  fenced(resumed); resumed.compactionAborted();
  resumed.resume();
  assert.equal(resumed.phase, 'idle'); assert.equal(resumed.submittable, true);
  assert.equal(resumed.cancelled, true, 'resume() preserves the provider-error fence');
  notification(resumed); resumed.message('custom', noGoals); resumed.assistantEnd('stop');
  assert.equal(resumed.errorFenced(), true, 'stale compaction flag was cleared while fence remained');
  resumed.settle();
});

test('turn-state-error: compaction flag clears across idle turn starts but persists across pre-prompt compaction', () => {
  const m = {};
  // Idle compaction abort cleared when a new local input or peer submission starts.
  const idle = fixture().turn;
  idle.compactionAborted();
  definiteError(idle, fresh(), m);
  assert.equal(idle.providerError(), m, 'input() clears a stale idle compaction flag');
  idle.settle();

  const peer = fixture().turn;
  peer.compactionAborted();
  peer.submit('k', {}); peer.agentStart(fresh()); peer.message('custom', noGoals); peer.assistantEnd('error', m);
  assert.equal(peer.providerError(), m, 'submit() clears a stale idle compaction flag');

  // Pre-prompt automatic compaction happens between input() and beforeAgentStart()/agentStart().
  const prePromptUser = fixture().turn;
  prePromptUser.input(true, true, 0);
  prePromptUser.compactionAborted();
  prePromptUser.beforeAgentStart('user'); prePromptUser.agentStart(fresh()); prePromptUser.message('user', noGoals);
  prePromptUser.assistantEnd('error', m);
  assert.equal(prePromptUser.providerError(), undefined, 'pre-prompt automatic compaction abort voids exemption');

  // Notification runs have no input event: pre-prompt automatic compaction arrives before beforeAgentStart("custom").
  const prePromptNotification = fixture().turn;
  prePromptNotification.compactionAborted();
  prePromptNotification.beforeAgentStart('custom'); prePromptNotification.agentStart(fresh()); prePromptNotification.message('custom', noGoals);
  prePromptNotification.assistantEnd('error', m);
  assert.equal(prePromptNotification.providerError(), undefined, 'pre-prompt compaction abort on a notification run voids exemption');
});

test('turn-state-error: fenced runs that are not clean are not exempt', () => {
  const { turn } = fixture(), m2 = {};
  fenced(turn);
  notification(turn); turn.message('custom', noGoals); turn.assistantEnd('error', m2);
  assert.equal(turn.providerError(), m2, 'a persisted error in a fenced run is still provider evidence');

  fenced(turn);
  notification(turn); turn.message('custom', noGoals); turn.cancel(); turn.assistantEnd('stop');
  assert.equal(turn.errorFenced(), false, 'a real cancellation in the run replaces the fence');
  assert.equal(turn.providerError(), undefined);

  fenced(turn);
  turn.beforeAgentStart(undefined); turn.agentStart(fresh()); turn.assistantEnd('stop');
  assert.equal(turn.errorFenced(), false, 'a run of unknown origin is never exempt');

  fenced(turn);
  notification(turn); turn.message('custom', noGoals); turn.compactionAborted(); turn.assistantEnd('stop');
  assert.equal(turn.errorFenced(), false, 'an aborted compaction voids the exemption');
});

test('turn-state-error: queueable closes on cancel()', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(fresh()); turn.message('user', noGoals);
  assert.equal(turn.queueable, true);
  turn.cancel();
  assert.equal(turn.queueable, false);
  assert.equal(turn.live, true, 'the run itself is still live');
});

test('turn-state-error: the compaction flag lasts only for its logical turn', () => {
  const { turn } = fixture(), m = {};
  turn.input(true, true, 0); turn.agentStart(fresh()); turn.compactionAborted(); turn.settle();
  definiteError(turn, fresh(), m);
  assert.equal(turn.providerError(), m, 'settle() clears a stale compaction flag');

  const other = fixture().turn;
  other.input(true, true, 0); other.agentStart(fresh()); other.compactionAborted(); other.fence(); other.restart(true);
  definiteError(other, fresh(), m);
  assert.equal(other.providerError(), m, 'fence() clears a stale compaction flag');
});
