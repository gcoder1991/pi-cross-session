// Logical turn state for one cross-session incarnation, as one explicit state machine.
//
// The SDK reports low-level events: input, before_agent_start, agent_start (once per
// low-level run, so retries and continuations repeat it), message_start/end, and one
// agent_settled per logical turn. TurnState folds them into a single logical turn and
// answers what the extension needs to know: who drives the turn, whether a peer message
// may be submitted or queued now, and whether the turn ended cleanly. It does no I/O;
// the extension owns every side effect (latch, footer, registration, SDK submission).
//
//   idle ── input / before_agent_start / submit ──▶ preflight ── agent_start ──▶ busy
//    ▲                                                                            │
//    └───────────────────────── agent_settled / resume ◀──────────────────────────┘
//
// Every transition bumps `epoch`, so deferred work can detect that the turn moved on.
export type Phase = "idle" | "preflight" | "busy";
export type Provenance = "user" | "peer" | "mesh" | "unknown";
export type TurnOutcome = { safe: boolean; userTurn: boolean };
type Fence = "none" | "cancelled" | "error";
type InputOrigin = "user" | "extension" | "unknown";

export class TurnState<Peer = unknown> {
  #phase: Phase = "idle";
  #provenance: Provenance = "unknown";
  // Source of an observed idle input whose run has not started yet.
  #source: InputOrigin = "unknown";
  // Role of the logical turn's first prompt message. A handled input leaves provenance
  // "user" behind, so a later notification run must not count as the user's own turn.
  #prompt: "user" | "custom" | undefined;
  // When the pending preflight's input was observed.
  #inputAt: number | undefined;
  // Cross-turn fence: "cancelled" from an observed abort/ambiguous ending, "error" from a
  // confirmed non-cancelled provider error. Only a started local user turn lifts "error";
  // a started local user turn or post-resume peer submission lifts "cancelled".
  #fence: Fence = "none";
  // One-shot copy of `#fence` saved when a local user run starts, so a hookless custom-message
  // run (before_agent_start skipped) can roll back the fence lift on its first message.
  #priorFence: Fence = "none";
  // Effective cancellation state for the current turn (or idle state between turns).
  #turnCancelled = false;
  // Live tool authority for a trusted in-process notification or idle extension turn;
  // local input revokes it for the remainder of the logical turn.
  #notification = false;
  // Origin is known (custom notification or idle extension input), even while fenced or
  // after local input revoked notification tool authority.
  #notified = false;
  // Local input arrived during preflight or while busy and revoked notification authority
  // for this logical turn (later custom messages in the same turn cannot re-grant it).
  #notificationRevoked = false;
  #success = false;
  #signal: AbortSignal | undefined;
  #unwatch = () => {};
  #submittedKey: string | undefined;
  #peer: Peer | undefined;
  #notificationGoals: string[] = [];
  #epoch = 0;
  // The assistant `message_end` object from the latest low-level run that ended in "error".
  #error: object | undefined;
  // An aborted automatic compaction was observed in this logical turn.
  #compactAborted = false;

  /** `onAbort` runs when the signal of the current low-level run aborts. */
  constructor(private readonly onAbort: () => void) {}

  get phase(): Phase { return this.#phase; }
  get provenance(): Provenance { return this.#provenance; }
  /** Observed cancellation, unknown terminal outcome or provider-error fence; peer turns never lift a provider-error fence (see settle). */
  get cancelled(): boolean { return this.#turnCancelled; }
  get notification(): boolean { return this.#notification; }
  get signal(): AbortSignal | undefined { return this.#signal; }
  /** Our own SDK submission that owns the pending or current run. */
  get submittedKey(): string | undefined { return this.#submittedKey; }
  /** Peer message that started the current logical turn. */
  get peer(): Peer | undefined { return this.#peer; }
  /** Goals owning the notifications delivered in this turn. */
  get notificationGoals(): readonly string[] { return this.#notificationGoals; }
  get epoch(): number { return this.#epoch; }

  /** A low-level run is active and has not been aborted. */
  get live(): boolean { return this.#phase === "busy" && !!this.#signal && !this.#signal.aborted; }
  /** No turn is pending; the caller must also check that the SDK is idle. */
  get submittable(): boolean { return this.#phase === "idle" && !this.#signal; }
  /** A peer message may wait for this turn's clean settle; never in a fenced (cancelled) run. */
  get queueable(): boolean { return this.live && this.#known && !this.#turnCancelled; }
  /** Mesh completions may claim continuation permits in this turn. */
  get continuable(): boolean { return this.live && this.#provenance !== "peer" && !this.#turnCancelled; }
  /** Whether `key` was submitted and its run has not started yet. */
  awaiting(key: string): boolean { return this.#phase === "preflight" && this.#submittedKey === key; }

  /** Invalidate deferred work for an event outside the turn (lifecycle). */
  bump(): number { return ++this.#epoch; }

  /** Session (re)binding starts: forget the old incarnation's turn authority at once. */
  fence(): void {
    this.#clearSignal();
    this.#peer = undefined; this.#notificationGoals = [];
    this.#submittedKey = undefined; this.#provenance = "unknown"; this.#source = "unknown"; this.#prompt = undefined;
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#inputAt = undefined; this.#error = undefined; this.#compactAborted = false;
    this.#fence = "none"; this.#priorFence = "none"; this.#turnCancelled = false;
  }

  /** A new incarnation is ready. Self-contained even when called without `fence()`. */
  restart(idle: boolean): void {
    this.#clearSignal();
    this.#fence = "none"; this.#priorFence = "none"; this.#turnCancelled = false; this.#success = false;
    this.#phase = idle ? "idle" : "preflight";
    this.#provenance = "unknown"; this.#source = "unknown"; this.#prompt = undefined; this.#inputAt = undefined;
    this.#submittedKey = undefined; this.#peer = undefined; this.#notificationGoals = [];
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#error = undefined; this.#compactAborted = false;
  }

  /** Inbound latch: the current turn is cancelled and loses notification trust. */
  cancel(): void {
    this.#fence = "cancelled"; this.#priorFence = "none"; this.#turnCancelled = true;
    this.#notification = false; this.#notified = false;
  }

  /**
   * The local user explicitly reopens peer admission (/cross-session-resume).
   * Preserves any active fence so stale notifications/extension turns stay tool-fenced until
   * a genuine local user turn starts.
   */
  resume(): void {
    this.#phase = "idle"; this.#provenance = "unknown"; this.#source = "unknown"; this.#inputAt = undefined;
    this.#submittedKey = undefined; this.#peer = undefined; this.#notificationGoals = []; this.#prompt = undefined;
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#error = undefined; this.#compactAborted = false; this.#priorFence = "none";
    this.#turnCancelled = this.#fence !== "none";
    this.#epoch++;
  }

  /** Our peer message was handed to the SDK and owns the next run. */
  submit(key: string, peer: Peer): void {
    this.#peer = peer; this.#submittedKey = key;
    // Post-resume peer submission clears an old cancel fence, while only suspending a provider-error fence.
    if (this.#fence === "cancelled") this.#fence = "none";
    this.#phase = "preflight"; this.#provenance = "peer"; this.#source = "unknown";
    this.#turnCancelled = false; this.#priorFence = "none"; this.#success = false; this.#inputAt = undefined;
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#error = undefined; this.#compactAborted = false;
    this.#epoch++;
  }

  /**
   * `input` event at `now`. `local` is interactive or rpc input; `idle` is SDK idle with no signal.
   * `extension` marks input submitted by a trusted in-process extension (`sendUserMessage`): it joins
   * the notification class only when its run actually starts in `agentStart()`, and is never the user's turn.
   */
  input(local: boolean, idle: boolean, now: number, extension = false): void {
    // New local input revokes notification authority for the active/starting logical turn,
    // including steers arriving during preflight or while busy. Origin stays known.
    if (local) { this.#notification = false; this.#notificationRevoked = true; }
    // A downstream input handler may consume preflight without any SDK run.
    // Only a new observable idle input can replace that pending source; never
    // overwrite a busy retry/continuation or our own submitted peer preflight.
    if (this.#phase === "busy" || !idle || this.#signal || this.#submittedKey) return;
    // Neither handled local input nor extension input lifts `#fence` or `#turnCancelled` before a
    // run starts, and `#notification` stays false during preflight until `agentStart()` promotes it.
    this.#source = local ? "user" : extension ? "extension" : "unknown";
    this.#provenance = local ? "user" : "unknown";
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#compactAborted = false; this.#priorFence = "none"; this.#inputAt = now;
    this.#phase = "preflight"; this.#epoch++;
  }

  /**
   * `before_agent_start`: a run with no observed input starts with unknown provenance. A
   * custom-message run (`messageType: "custom"`) is never the pending user/extension input's run.
   */
  beforeAgentStart(messageType: unknown): void {
    if (this.#phase === "idle") { this.#phase = "preflight"; this.#provenance = "unknown"; this.#source = "unknown"; this.#epoch++; }
    // A custom-message run that follows a handled input is not that input's run: drop the pending
    // source (while preserving a peer submission's provenance) and derive notification authority
    // only from its own message_start.
    if (this.#phase === "preflight" && messageType === "custom") {
      if (this.#provenance === "user") this.#provenance = "unknown";
      this.#source = "unknown";
      this.#notification = false; this.#notified = false;
    }
  }

  /**
   * Expire an input preflight that never started a run: a later input handler returned
   * "handled" or the prompt failed validation. Expires only `graceMs` after the input and while
   * the SDK is idle: the SDK marks a run busy before its hooks and compaction, so an idle SDK
   * is not starting one. Callers check lazily, only when a peer message needs the answer.
   */
  abandon(sdkIdle: boolean, now: number, graceMs: number): boolean {
    if (this.#phase !== "preflight" || this.#inputAt === undefined || this.#submittedKey || this.#signal) return false;
    if (!sdkIdle || now - this.#inputAt < graceMs) return false;
    this.#phase = "idle"; this.#provenance = "unknown"; this.#source = "unknown"; this.#inputAt = undefined;
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#priorFence = "none"; this.#compactAborted = false;
    this.#turnCancelled = this.#fence !== "none";
    this.#epoch++;
    return true;
  }

  /** `agent_start` of a low-level run. Internal retries/continuations inherit the logical turn. */
  agentStart(signal: AbortSignal | undefined): void {
    if (this.#phase !== "busy") {
      this.#prompt = undefined;
      this.#priorFence = "none";
      if (this.#provenance === "peer") {
        // Peer submission owns this logical turn; keep its provenance and suspended error fence.
      } else if (this.#source === "user") {
        // Only a started local user turn lifts an active fence (saved one-shot for hookless custom rollback).
        this.#provenance = "user";
        this.#priorFence = this.#fence;
        this.#fence = "none";
        this.#turnCancelled = false;
      } else if (this.#source === "extension") {
        // Idle extension input has known origin even when fenced; tool authority requires unfenced & unsteered.
        this.#provenance = "unknown";
        this.#notified = true;
        this.#turnCancelled = this.#fence !== "none";
        this.#notification = !this.#turnCancelled && !this.#notificationRevoked;
      } else {
        this.#provenance = "unknown";
        this.#turnCancelled = this.#fence !== "none";
      }
    }
    this.#success = false; this.#source = "unknown"; this.#inputAt = undefined; this.#error = undefined;
    this.#phase = "busy"; this.#epoch++;
    this.#clearSignal(); this.#signal = signal;
    if (!signal) return;
    const abort = () => this.onAbort();
    signal.addEventListener("abort", abort, { once: true });
    this.#unwatch = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) this.onAbort();
  }

  /**
   * `message_start` of a user or custom message. A custom message this process delivered
   * (peer submissions arrive with peer provenance) marks the turn as notification-driven.
   */
  message(role: "user" | "custom", goals: () => string[]): void {
    if (this.#phase === "busy" && !this.#prompt) {
      this.#prompt = role;
      // A run that starts from a custom message is not the pending user input's run, also when
      // before_agent_start was skipped: a handled input must not lend it user authority or lift a fence.
      if (role === "custom" && this.#provenance === "user") {
        this.#provenance = "unknown";
        if (this.#priorFence !== "none") {
          this.#fence = this.#priorFence;
          this.#turnCancelled = true;
        }
      }
      this.#priorFence = "none";
    }
    if (role !== "custom" || this.#provenance === "peer") return;
    this.#notified = true;
    this.#notification = !this.#turnCancelled && !this.#notificationRevoked;
    this.#notificationGoals.push(...goals());
  }

  /** A Mesh continuation permit was claimed for this turn. */
  mesh(): void { this.#provenance = "mesh"; }

  /**
   * Assistant `message_end`. Returns true when the SDK reports an aborted response. The message is
   * kept by reference, and only for `"error"`, for the persisted-evidence check.
   */
  assistantEnd(stopReason: unknown, message?: object): boolean {
    this.#success = stopReason === "stop"; // Errors revoke old-signal safe completion.
    this.#error = stopReason === "error" && typeof message === "object" && message !== null ? message : undefined;
    return stopReason === "aborted";
  }

  /**
   * Outcome of the logical turn at `agent_settled`, before `settle()` resets it. A safe turn
   * ended with an assistant stop under a live signal, from known provenance, uncancelled.
   * `aborted` is agent_settled.aborted: an abort can arrive after the run's signal is gone,
   * for example in an agent_before_settle hook.
   */
  outcome(aborted = false): TurnOutcome {
    const safe = !aborted && this.#success && !!this.#signal && !this.#signal.aborted && this.#known && !this.#turnCancelled;
    // Only interactive or rpc input sets provenance "user", and the run must start from the
    // user's own prompt message.
    return { safe, userTurn: safe && this.#provenance === "user" && this.#prompt === "user" };
  }

  /** `agent_settled`: back to idle. Active fences persist until a genuine local user turn starts. */
  settle(): number {
    this.#clearSignal();
    this.#phase = "idle"; this.#provenance = "unknown"; this.#source = "unknown"; this.#submittedKey = undefined;
    this.#notification = false; this.#notified = false; this.#notificationRevoked = false;
    this.#prompt = undefined; this.#peer = undefined; this.#notificationGoals = [];
    this.#inputAt = undefined; this.#error = undefined; this.#compactAborted = false; this.#priorFence = "none";
    this.#turnCancelled = this.#fence !== "none";
    return ++this.#epoch;
  }

  /** A definite provider error failed this turn: fenced until a local user turn starts, without latching `stopped`. */
  fail(): void {
    this.#fence = "error"; this.#priorFence = "none"; this.#turnCancelled = true;
    this.#notification = false; this.#notified = false;
  }

  /** `session_compact_failed` with `aborted: true` (non-manual): the turn's error is not a definite provider error. */
  compactionAborted(): void { this.#compactAborted = true; }

  /**
   * The assistant `error` message of a turn that may be a definite provider error, or undefined when
   * any cancellation signal voids it. The caller still has to confirm the SDK's persisted, unomitted copy.
   */
  providerError(aborted = false): object | undefined {
    if (aborted || this.#compactAborted || !this.#error || !this.live || !this.#known) return undefined;
    if (this.#turnCancelled && this.#fence !== "error") return undefined;
    return this.#error;
  }

  /** True when the turn ended cleanly and is unsafe only because it inherited a provider-error fence. */
  errorFenced(aborted = false): boolean {
    return !aborted && !this.#compactAborted && this.#success && !!this.#signal && !this.#signal.aborted && this.#known && this.#turnCancelled && this.#fence === "error";
  }

  /** Diagnostics only. */
  snapshot() {
    return { phase: this.#phase, provenance: this.#provenance, cancelled: this.#turnCancelled, notification: this.#notification };
  }

  // The turn's origin is known: user, peer or mesh provenance, or a delivered notification / idle extension input.
  get #known(): boolean { return this.#provenance !== "unknown" || this.#notified; }

  #clearSignal(): void { this.#unwatch(); this.#unwatch = () => {}; this.#signal = undefined; }
}
