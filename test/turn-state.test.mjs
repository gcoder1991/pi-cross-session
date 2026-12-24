// Pure unit tests for lib/turn-state.ts: no SDK, sockets or timers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createJiti } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('jiti');
const { TurnState } = await createJiti(import.meta.url).import('../lib/turn-state.ts');

function fixture() { const aborts = []; const turn = new TurnState(() => aborts.push(turn.snapshot())); return { turn, aborts }; }
const noGoals = () => [];

test('turn-state: a local user turn is safe and counts as the user turn', () => {
  const { turn } = fixture(), c = new AbortController();
  assert.equal(turn.submittable, true);
  turn.input(true, true, 0); assert.equal(turn.phase, 'preflight'); assert.equal(turn.submittable, false);
  turn.beforeAgentStart(undefined); assert.equal(turn.provenance, 'user', 'before_agent_start does not reset an observed input');
  turn.agentStart(c.signal); assert.equal(turn.phase, 'busy'); assert.equal(turn.provenance, 'user');
  assert.equal(turn.live, true); assert.equal(turn.queueable, true); assert.equal(turn.continuable, true);
  turn.message('user', noGoals);
  assert.equal(turn.assistantEnd('stop'), false);
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: true });
  const epoch = turn.settle();
  assert.equal(epoch, turn.epoch); assert.equal(turn.phase, 'idle'); assert.equal(turn.provenance, 'unknown'); assert.equal(turn.signal, undefined);
});

test('turn-state: non-extension non-local input and runs without input are untrusted', () => {
  const { turn } = fixture();
  turn.input(false, true, 0); assert.equal(turn.notification, false, 'the extension flag defaults to off');
  turn.agentStart(new AbortController().signal); turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: false, userTurn: false }, 'unknown provenance is never safe');
  turn.settle();
  turn.beforeAgentStart(undefined); assert.equal(turn.phase, 'preflight');
  turn.agentStart(new AbortController().signal); assert.equal(turn.provenance, 'unknown');
});

// Idle extension input (pi sendUserMessage) is the trusted notification class: tool authority and a
// known origin, but provenance stays "unknown", so it is never the user's turn.
function extensionRun(turn) {
  turn.input(false, true, 0, true); turn.beforeAgentStart(undefined); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
}

test('turn-state: idle extension input is a trusted, non-user turn', () => {
  const { turn } = fixture();
  turn.input(false, true, 0, true);
  assert.equal(turn.phase, 'preflight'); assert.equal(turn.provenance, 'unknown');
  assert.equal(turn.notification, false, 'notification authority activates at agentStart, never in preflight');
  turn.beforeAgentStart(undefined); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
  assert.equal(turn.provenance, 'unknown'); assert.equal(turn.notification, true);
  assert.equal(turn.queueable, true); assert.equal(turn.continuable, true);
  turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });
  turn.settle(); assert.equal(turn.notification, false, 'settle clears the trust for the next turn');
});

test('turn-state: a local steer revokes extension authority in busy and preflight, not the outcome', () => {
  const { turn } = fixture();
  extensionRun(turn);
  turn.input(true, false, 0); // steer while busy
  assert.equal(turn.notification, false); assert.equal(turn.queueable, true, 'the origin stays known');
  turn.message('custom', noGoals);
  assert.equal(turn.notification, false, 'a later custom message cannot undo a busy local steer');
  turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });

  // Local steer arriving during preflight (e.g. async before_agent_start while !idle) also revokes it.
  const preflight = fixture().turn;
  preflight.input(false, true, 0, true);
  preflight.input(true, false, 1); // non-idle steer during preflight
  preflight.beforeAgentStart('user');
  preflight.agentStart(new AbortController().signal);
  preflight.message('user', noGoals);
  assert.equal(preflight.notification, false, 'preflight local steer revokes extension tool authority');
  assert.equal(preflight.queueable, true, 'origin stays known despite preflight steer');
  preflight.assistantEnd('stop');
  assert.deepEqual(preflight.outcome(), { safe: true, userTurn: false });
});

test('turn-state: extension input gains nothing while busy or during our submission', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal);
  turn.input(false, false, 0, true);
  assert.equal(turn.notification, false); assert.equal(turn.provenance, 'user');
  turn.settle();
  turn.submit('k', {}); turn.input(false, true, 0, true);
  assert.equal(turn.notification, false); assert.equal(turn.provenance, 'peer');
  const fresh = fixture().turn;
  fresh.input(true, true, 0, true);
  assert.equal(fresh.provenance, 'user'); assert.equal(fresh.notification, false, 'local input wins');
});

test('turn-state: fail-closed for other non-local sources', () => {
  const { turn } = fixture();
  turn.input(false, true, 0, false);
  turn.agentStart(new AbortController().signal); turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.equal(turn.notification, false); assert.equal(turn.outcome().safe, false);
});

test('turn-state: extension input and handled local input never clear an observed cancellation', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.cancel(); turn.settle();
  turn.input(false, true, 0, true);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false);
  turn.agentStart(new AbortController().signal); turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.equal(turn.notification, false); assert.equal(turn.outcome().safe, false);
  turn.settle();
  turn.input(true, true, 0);
  assert.equal(turn.cancelled, true, 'a handled local input alone never lifts the cancellation fence');
  // A custom notification or extension input after a handled local input stays fenced.
  turn.beforeAgentStart('custom'); turn.agentStart(new AbortController().signal); turn.message('custom', noGoals);
  assert.equal(turn.cancelled, true); assert.equal(turn.notification, false);
  turn.assistantEnd('stop'); assert.equal(turn.outcome().safe, false); turn.settle();
  // Only a started genuine local user turn lifts the fence.
  turn.input(true, true, 0); turn.beforeAgentStart('user'); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
  assert.equal(turn.cancelled, false, 'a started local user turn lifts the fence');
});

test('turn-state: handled local input replaced by extension input loses the user source', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.input(false, true, 0, true);
  assert.equal(turn.provenance, 'unknown'); assert.equal(turn.notification, false, 'preflight stays unprivileged');
  turn.agentStart(new AbortController().signal); turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.equal(turn.notification, true);
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });
});

test('turn-state: an abandoned extension preflight leaves no authority', () => {
  const grace = 60_000;
  const { turn } = fixture();
  turn.input(false, true, 1000, true);
  assert.equal(turn.notification, false, 'preflight does not grant tool authority');
  assert.equal(turn.abandon(true, 1000 + grace, grace), true); assert.equal(turn.notification, false);
  turn.beforeAgentStart(undefined); turn.agentStart(new AbortController().signal); turn.assistantEnd('stop');
  assert.equal(turn.notification, false);
  assert.equal(turn.outcome().safe, false, 'the stale trust must not survive the expired preflight');
  const expired = fixture().turn;
  expired.input(false, true, 0, true); expired.abandon(true, grace, grace); expired.submit('k', {});
  expired.agentStart(new AbortController().signal); expired.message('custom', noGoals);
  assert.equal(expired.notification, false, 'a peer-submitted turn never carries notification authority');
  // submit()'s own reset, pinned without the preceding abandon.
  const direct = fixture().turn;
  direct.input(false, true, 0, true); direct.submit('k', {});
  direct.agentStart(new AbortController().signal); direct.message('user', noGoals);
  assert.equal(direct.notification, false); assert.equal(direct.provenance, 'peer');
});

test('turn-state: defense-in-depth resets leave no trust for a later run', () => {
  // beforeAgentStart("custom") drops a pending extension source: the custom run is not
  // that input's run, and takes authority only from its own message_start.
  const custom = fixture().turn;
  custom.input(false, true, 0, true);
  custom.beforeAgentStart('custom');
  custom.agentStart(new AbortController().signal); custom.assistantEnd('stop');
  assert.equal(custom.notification, false);
  assert.equal(custom.outcome().safe, false, 'the cleared source cannot make the run safe');
  // restart() is self-contained even when a caller skips fence(): no source/trust outlives the incarnation.
  const fresh = fixture().turn;
  fresh.input(false, true, 0, true);
  fresh.restart(true);
  fresh.agentStart(new AbortController().signal); fresh.assistantEnd('stop');
  assert.equal(fresh.notification, false); assert.equal(fresh.outcome().safe, false);
});

test('turn-state: hookless custom run rolls back a fence lifted by a handled local input (one-shot)', () => {
  for (const kind of ['cancel', 'fail']) {
    const { turn } = fixture();
    turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
    if (kind === 'cancel') turn.cancel(); else turn.fail();
    turn.settle();
    turn.input(true, true, 0); // handled local input
    turn.agentStart(new AbortController().signal); // before_agent_start skipped
    turn.message('custom', noGoals);
    assert.equal(turn.provenance, 'unknown');
    assert.equal(turn.cancelled, true, `${kind}: hookless custom run restores the prior fence`);
    assert.equal(turn.notification, false);
    assert.equal(turn.queueable, false);
    turn.assistantEnd('stop');
    assert.equal(turn.outcome().safe, false);
    assert.equal(turn.errorFenced(), kind === 'fail');
    turn.settle();
    assert.equal(turn.cancelled, true, `${kind}: restored fence survives settle`);
  }
  // Positive control: once the first prompt message is 'user', priorFence is consumed and a later
  // custom message in the same turn never restores the old fence.
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.fail(); turn.settle();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
  turn.message('custom', noGoals);
  assert.equal(turn.provenance, 'user'); assert.equal(turn.cancelled, false);
  turn.assistantEnd('stop'); assert.deepEqual(turn.outcome(), { safe: true, userTurn: true });
  turn.settle(); assert.equal(turn.cancelled, false);
});

test('turn-state: a notification run after a handled user input is safe but not a user turn', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); // handled: no run follows
  turn.agentStart(new AbortController().signal);
  turn.message('custom', () => ['goal-1']);
  assert.equal(turn.provenance, 'unknown', 'the custom run does not inherit the stale user source');
  assert.equal(turn.notification, true); assert.deepEqual(turn.notificationGoals, ['goal-1']);
  turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });
  turn.settle(); assert.deepEqual(turn.notificationGoals, []); assert.equal(turn.notification, false);
  // before_agent_start says so before the run starts.
  turn.input(true, true, 0); turn.beforeAgentStart('custom');
  assert.equal(turn.provenance, 'unknown'); turn.agentStart(new AbortController().signal); assert.equal(turn.provenance, 'unknown');
});

test('turn-state: a handled input preflight expires lazily, never while a run may still start', () => {
  const { turn } = fixture(), grace = 60_000;
  turn.input(true, true, 1000);
  assert.equal(turn.abandon(true, 1000 + grace - 1, grace), false, 'within the grace period');
  assert.equal(turn.abandon(false, 1000 + grace, grace), false, 'the SDK is busy starting the run');
  turn.beforeAgentStart('user');
  turn.agentStart(new AbortController().signal);
  assert.equal(turn.abandon(true, 1000 + grace, grace), false, 'a started run is never abandoned');
  assert.equal(turn.provenance, 'user');
  turn.assistantEnd('stop'); turn.settle();
  turn.input(true, true, 0);
  const epoch = turn.epoch;
  assert.equal(turn.abandon(true, grace, grace), true);
  assert.equal(turn.phase, 'idle'); assert.equal(turn.provenance, 'unknown'); assert.equal(turn.submittable, true); assert.equal(turn.epoch, epoch + 1);
  assert.equal(turn.abandon(true, grace * 2, grace), false, 'only once');
  turn.submit('k', {}); assert.equal(turn.abandon(true, grace * 3, grace), false, 'peer submissions have their own timer');
});

test('turn-state: a local steer into a notification run fences its authority for the whole turn, not its outcome', () => {
  const { turn } = fixture();
  turn.beforeAgentStart('custom'); turn.agentStart(new AbortController().signal);
  turn.message('custom', noGoals); assert.equal(turn.notification, true); assert.equal(turn.queueable, true);
  turn.input(true, false, 0); // steer while busy
  assert.equal(turn.notification, false, 'the notification loses tool authority');
  assert.equal(turn.queueable, true, 'peers may still wait for this turn');
  turn.message('custom', noGoals);
  assert.equal(turn.notification, false, 'a subsequent custom message cannot re-grant revoked notification authority');
  turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: false }, 'a clean settle, but not a user turn');
  turn.settle();
  turn.beforeAgentStart(undefined); turn.agentStart(new AbortController().signal); turn.assistantEnd('stop');
  assert.equal(turn.outcome().safe, false, 'a run of unknown origin is still unsafe');
});

test('turn-state: agent_settled.aborted makes the outcome unsafe', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.message('user', noGoals); turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(true), { safe: false, userTurn: false });
  assert.deepEqual(turn.outcome(false), { safe: true, userTurn: true });
});

test('turn-state: retries and continuations inherit the logical turn', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.message('user', noGoals);
  turn.assistantEnd('error');
  assert.equal(turn.outcome().safe, false, 'an error revokes completion');
  turn.agentStart(new AbortController().signal); // SDK retry
  assert.equal(turn.provenance, 'user'); turn.message('custom', noGoals);
  turn.assistantEnd('stop');
  assert.deepEqual(turn.outcome(), { safe: true, userTurn: true }, 'the first prompt message decides the turn');
});

test('turn-state: input during a busy turn or a pending submission never replaces it', () => {
  const { turn } = fixture();
  turn.submit('peer:1', { goalId: undefined }); assert.equal(turn.awaiting('peer:1'), true);
  turn.input(true, true, 0); assert.equal(turn.provenance, 'peer', 'our own submitted preflight is kept');
  turn.agentStart(new AbortController().signal); assert.equal(turn.awaiting('peer:1'), false);
  turn.input(true, false, 0); assert.equal(turn.provenance, 'peer');
  turn.message('custom', () => ['ignored']);
  assert.equal(turn.notification, false, 'a peer custom message is not a notification');
  assert.equal(turn.continuable, false, 'peer turns cannot claim continuations');
  turn.assistantEnd('stop'); assert.deepEqual(turn.outcome(), { safe: true, userTurn: false });
  turn.settle(); assert.equal(turn.submittedKey, undefined); assert.equal(turn.peer, undefined);
});

test('turn-state: abort signals call back once and are released on settle', () => {
  const { turn, aborts } = fixture();
  const first = new AbortController(); turn.input(true, true, 0); turn.agentStart(first.signal);
  const retry = new AbortController(); turn.agentStart(retry.signal);
  first.abort(); assert.equal(aborts.length, 0, 'the replaced signal is unwatched');
  retry.abort(); retry.abort(); assert.equal(aborts.length, 1);
  assert.equal(turn.live, false); assert.equal(turn.queueable, false);
  turn.settle();
  const late = new AbortController(); turn.agentStart(late.signal); turn.settle(); late.abort();
  assert.equal(aborts.length, 1, 'a settled turn is unwatched');
  const done = new AbortController(); done.abort(); turn.agentStart(done.signal);
  assert.equal(aborts.length, 2, 'an already aborted signal calls back immediately');
});

test('turn-state: cancellation persists until a new local user turn starts or a submission', () => {
  const { turn } = fixture();
  turn.input(true, true, 0); turn.agentStart(new AbortController().signal); turn.message('custom', noGoals);
  turn.cancel(); assert.equal(turn.notification, false); assert.equal(turn.continuable, false);
  turn.assistantEnd('stop'); assert.equal(turn.outcome().safe, false);
  turn.settle(); assert.equal(turn.cancelled, true);
  turn.input(true, true, 0); assert.equal(turn.cancelled, true, 'handled local input does not lift cancellation before agentStart');
  turn.agentStart(new AbortController().signal); assert.equal(turn.cancelled, false, 'started local user turn lifts cancellation');
  turn.settle(); turn.cancel(); turn.submit('k', {}); assert.equal(turn.cancelled, false);
});

test('turn-state: lifecycle fence, restart and resume', () => {
  const { turn } = fixture();
  turn.submit('k', { goalId: 'g' }); turn.agentStart(new AbortController().signal);
  const before = turn.epoch; assert.equal(turn.bump(), before + 1);
  turn.fence();
  assert.equal(turn.signal, undefined); assert.equal(turn.peer, undefined); assert.equal(turn.submittedKey, undefined); assert.equal(turn.provenance, 'unknown');
  turn.restart(false); assert.equal(turn.phase, 'preflight', 'a busy SDK starts the incarnation in preflight');
  turn.restart(true); assert.equal(turn.phase, 'idle');
  turn.input(false, true, 0); assert.equal(turn.phase, 'preflight');
  const epoch = turn.epoch; turn.resume();
  assert.equal(turn.phase, 'idle'); assert.equal(turn.epoch, epoch + 1); assert.equal(turn.submittable, true);
});
