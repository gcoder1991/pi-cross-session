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

export class TurnState<Peer = unknown> {
  #phase: Phase = "idle";
  #provenance: Provenance = "unknown";
  // Source of an observed idle input whose run has not started yet.
  #source: "user" | "unknown" = "unknown";
  // Role of the logical turn's first prompt message. A handled input leaves provenance
  // "user" behind, so a later notification run must not count as the user's own turn.
  #prompt: "user" | "custom" | undefined;
  // When the pending preflight's input was observed.
  #inputAt: number | undefined;
  #cancelled = false;
  // Trusted in-process extension notification, or idle extension input, drives the current
  // logical turn (tool authority; local input revokes it).
  #notification = false;
  // A notification started or joined this turn: its origin is known even after local input
  // revoked the notification's tool authority.
  #notified = false;
  #success = false;
  #signal: AbortSignal | undefined;
  #unwatch = () => {};
  #submittedKey: string | undefined;
  #peer: Peer | undefined;
  #notificationGoals: string[] = [];
  #epoch = 0;
  // The assistant `message_end` object from the latest low-level run that ended in "error".
  #error: object | undefined;
  // The turn is fenced by a provider error, not an observed cancellation; only a local user turn lifts it.
  #errorFence = false;
  // An aborted compaction was observed in this logical turn.
  #compactAborted = false;

  /** `onAbort` runs when the signal of the current low-level run aborts. */
  constructor(private readonly onAbort: () => void) {}

  get phase(): Phase { return this.#phase; }
  get provenance(): Provenance { return this.#provenance; }
  /** Observed cancellation, unknown terminal outcome or provider-error fence; peer turns never lift a provider-error fence (see settle). */
  get cancelled(): boolean { return this.#cancelled; }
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
  get queueable(): boolean { return this.live && this.#known && !this.#cancelled; }
  /** Mesh completions may claim continuation permits in this turn. */
  get continuable(): boolean { return this.live && this.#provenance !== "peer" && !this.#cancelled; }
  /** Whether `key` was submitted and its run has not started yet. */
  awaiting(key: string): boolean { return this.#phase === "preflight" && this.#submittedKey === key; }

  /** Invalidate deferred work for an event outside the turn (lifecycle). */
  bump(): number { return ++this.#epoch; }

  /** Session (re)binding starts: forget the old incarnation's turn authority at once. */
  fence(): void {
    this.#clearSignal();
    this.#peer = undefined; this.#notificationGoals = [];
    this.#submittedKey = undefined; this.#provenance = "unknown"; this.#source = "unknown"; this.#notification = false; this.#notified = false;
    this.#inputAt = undefined; this.#error = undefined; this.#compactAborted = false; this.#errorFence = false;
  }

  /** A new incarnation is ready. */
  restart(idle: boolean): void {
    this.#cancelled = false; this.#success = false;
    this.#phase = idle ? "idle" : "preflight";
    this.#provenance = "unknown"; this.#source = "unknown"; this.#prompt = undefined; this.#inputAt = undefined;
    // Self-contained even when a caller restarts without fence(): no trust outlives the incarnation.
    this.#notification = false; this.#notified = false;
  }

  /** Inbound latch: the current turn is cancelled and loses notification trust. */
  cancel(): void { this.#cancelled = true; this.#errorFence = false; this.#notification = false; this.#notified = false; }

  /** The local user explicitly reopens peer admission (/cross-session-resume). */
  resume(): void {
    this.#phase = "idle"; this.#provenance = "unknown"; this.#source = "unknown"; this.#inputAt = undefined;
    this.#submittedKey = undefined; this.#notification = false; this.#notified = false; this.#epoch++;
  }

  /** Our peer message was handed to the SDK and owns the next run. */
  submit(key: string, peer: Peer): void {
    this.#peer = peer; this.#submittedKey = key;
    // Defense in depth: a peer-submitted turn never carries notification authority, whatever the
    // expired preflight held (message() already refuses to grant it for peer provenance).
    this.#phase = "preflight"; this.#provenance = "peer"; this.#cancelled = false; this.#success = false; this.#inputAt = undefined; this.#epoch++;
    this.#notification = false; this.#notified = false;
  }

  /**
   * `input` event at `now`. `local` is interactive or rpc input; `idle` is SDK idle with no signal.
   * `extension` marks input submitted by a trusted in-process extension (`sendUserMessage`): it joins
   * the notification class only when it starts a new idle turn, and is never the user's turn.
   */
  input(local: boolean, idle: boolean, now: number, extension = false): void {
    // New local input fences notification authority, also when it steers a running turn. That
    // turn's origin stays known, so steering it does not make its settle look unsafe.
    if (local) this.#notification = false;
    // A downstream input handler may consume preflight without any SDK run.
    // Only a new observable idle input can replace that pending source; never
    // overwrite a busy retry/continuation or our own submitted peer preflight.
    if (this.#phase === "busy" || !idle || this.#signal || this.#submittedKey) return;
    this.#source = local ? "user" : "unknown"; this.#provenance = this.#source;
    // Only local input clears an observed cancellation; a notification run never does, and
    // extension input must not either, or it would launder the fence it is about to inherit.
    if (local) this.#cancelled = false;
    // Idle extension input starts a trusted in-process turn, the same class as a custom-message
    // notification (tool authority, known origin), never the user's turn. Any other non-local
    // source stays unknown (fail closed).
    const trusted = extension && !local && !this.#cancelled;
    this.#notification = trusted; this.#notified = trusted; this.#inputAt = now;
    this.#phase = "preflight"; this.#epoch++;
  }

  /**
   * `before_agent_start`: a run with no observed input starts with unknown provenance. A
   * custom-message run (`messageType: "custom"`) is never the pending user input's run.
   */
  beforeAgentStart(messageType: unknown): void {
    if (this.#phase === "idle") { this.#phase = "preflight"; this.#provenance = "unknown"; this.#source = "unknown"; this.#epoch++; }
    // A custom-message run that follows a handled input is not that input's run: it drops the
    // pending source and its trust, and takes notification authority only from its own message.
    if (this.#phase === "preflight" && messageType === "custom") {
      if (this.#provenance === "user") { this.#provenance = "unknown"; this.#source = "unknown"; }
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
    // The expired preflight's trust must not survive into a later run, which may be a peer submission.
    this.#phase = "idle"; this.#provenance = "unknown"; this.#source = "unknown"; this.#inputAt = undefined; this.#notification = false; this.#notified = false;
    this.#epoch++;
    return true;
  }

  /** `agent_start` of a low-level run. Internal retries/continuations inherit the logical turn. */
  agentStart(signal: AbortSignal | undefined): void {
    if (this.#phase !== "busy") {
      if (this.#provenance !== "peer") this.#provenance = this.#source;
      // Only a local user turn lifts a provider-error fence.
      this.#prompt = undefined; if (this.#provenance === "user") this.#errorFence = false;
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
      // before_agent_start was skipped: a handled input must not lend it the user's authority.
      if (role === "custom" && this.#provenance === "user") this.#provenance = "unknown";
    }
    if (role !== "custom" || this.#provenance === "peer") return;
    this.#notification = true; this.#notified = true;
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
    const safe = !aborted && this.#success && !!this.#signal && !this.#signal.aborted && this.#known && !this.#cancelled;
    // Only interactive or rpc input sets provenance "user", and the run must start from the
    // user's own prompt message.
    return { safe, userTurn: safe && this.#provenance === "user" && this.#prompt === "user" };
  }

  /** `agent_settled`: back to idle. Cancellation persists until new local input or a submission. */
  settle(): number {
    this.#clearSignal();
    this.#phase = "idle"; this.#provenance = "unknown"; this.#submittedKey = undefined;
    if (this.#errorFence && this.#peer !== undefined) this.#cancelled = true; // A peer run only suspends a provider-error fence.
    this.#notification = false; this.#notified = false; this.#prompt = undefined; this.#peer = undefined; this.#notificationGoals = [];
    this.#inputAt = undefined; this.#error = undefined; this.#compactAborted = false;
    return ++this.#epoch;
  }

  /** A definite provider error failed this turn: cancelled, and notification tools stay fenced until a local user turn starts. */
  fail(): void { this.cancel(); this.#errorFence = true; }

  /** `session_compact_failed` with `aborted: true`: the turn's error is not a definite provider error. */
  compactionAborted(): void { this.#compactAborted = true; }

  /**
   * The assistant `error` message of a turn that may be a definite provider error, or undefined when
   * any cancellation signal voids it. The caller still has to confirm the SDK's persisted, unomitted copy.
   */
  providerError(aborted = false): object | undefined {
    if (aborted || this.#compactAborted || !this.#error || !this.live || !this.#known || !(!this.#cancelled || this.#errorFence)) return undefined;
    return this.#error;
  }

  /** True when the turn ended cleanly and is unsafe only because it inherited a provider-error fence. */
  errorFenced(aborted = false): boolean {
    return !aborted && !this.#compactAborted && this.#success && !!this.#signal && !this.#signal.aborted && this.#known && this.#cancelled && this.#errorFence;
  }

  /** Diagnostics only. */
  snapshot() {
    return { phase: this.#phase, provenance: this.#provenance, cancelled: this.#cancelled, notification: this.#notification };
  }

  // The turn's origin is known: user, peer or mesh provenance, or a delivered notification.
  get #known(): boolean { return this.#provenance !== "unknown" || this.#notified; }

  #clearSignal(): void { this.#unwatch(); this.#unwatch = () => {}; this.#signal = undefined; }
}
