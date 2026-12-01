import { randomUUID } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { validId } from "./contract";

export const GOAL_ENTRY = "cross-session:goal-ownership:v1";
type Scope = { sessionId: string; instanceId: string; cwd: string };
type Ownership = { goalId: string; callId?: string; tool?: string; runs?: string[]; agents?: string[] };
export type PeerGoal = { id: string; objective: string; scope: Scope; active: boolean; peers: Map<string, string> };
type Kind = "mesh" | "agent";

// Derived from the session journal, which stays the only evidence store: the index is rebuilt
// from it whenever the journal is replaced, and nothing is ever evicted.
class OwnershipIndex {
  #first: SessionEntry | undefined;
  #last: SessionEntry | undefined;
  #length = 0;
  // First ownership note per tool call.
  readonly calls = new Map<string, string>();
  // First journal position where an ownership entry lists a task, with its goal.
  readonly tasks = new Map<string, { position: number; goalId: string }>();
  // Successful task-creating tool results, in journal order.
  readonly results = new Map<string, { position: number; call: string }[]>();

  update(entries: SessionEntry[], ownership: (entry: SessionEntry) => Ownership | undefined): void {
    const appended = this.#length > 0 && entries.length >= this.#length && entries[0] === this.#first && entries[this.#length - 1] === this.#last;
    if (!appended && this.#length > 0) this.#reset();
    for (let position = this.#length; position < entries.length; position++) {
      const entry = entries[position];
      const data = ownership(entry);
      if (data?.callId && data.tool) { const key = callKey(data.callId, data.tool); if (!this.calls.has(key)) this.calls.set(key, data.goalId); }
      for (const [kind, ids] of [["mesh", data?.runs], ["agent", data?.agents]] as const) {
        for (const id of ids ?? []) { const key = taskKey(kind, id); if (!this.tasks.has(key)) this.tasks.set(key, { position, goalId: data!.goalId }); }
      }
      if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError) continue;
      const message = entry.message;
      const details = message.details as { run?: { id?: string }; agentId?: string } | undefined;
      const task = message.toolName === "mesh" ? details?.run?.id : message.toolName === "Agent" ? details?.agentId : undefined;
      if (typeof task !== "string") continue;
      const key = taskKey(message.toolName === "mesh" ? "mesh" : "agent", task);
      this.results.set(key, [...this.results.get(key) ?? [], { position, call: callKey(message.toolCallId, message.toolName) }]);
    }
    this.#first = entries[0]; this.#last = entries.at(-1); this.#length = entries.length;
  }

  #reset(): void { this.#length = 0; this.calls.clear(); this.tasks.clear(); this.results.clear(); }
}
const callKey = (callId: string, tool: string) => `${tool}\0${callId}`;
const taskKey = (kind: Kind, id: string) => `${kind}\0${id}`;

export class PeerGoals {
  // ponytail: one active objective per Host; use a goal map if concurrent objectives are needed.
  current?: PeerGoal;
  constructor(private readonly entries: () => SessionEntry[], private readonly append: (data: Ownership) => void) {}
  start(objective: string, scope: Scope): PeerGoal {
    if (this.current) throw new Error("Complete or cancel the current peer goal before starting another");
    return this.current = { id: randomUUID(), objective, scope: { ...scope }, active: true, peers: new Map() };
  }
  valid(goal: PeerGoal | undefined, scope: Scope): goal is PeerGoal {
    return !!goal && goal === this.current && goal.active && goal.scope.sessionId === scope.sessionId && goal.scope.instanceId === scope.instanceId && goal.scope.cwd === scope.cwd;
  }
  match(details: { goalId?: string; from: { id: string; instanceId: string } }, scope: Scope): PeerGoal | undefined {
    const goal = this.current;
    return this.valid(goal, scope) && goal.id === details.goalId && goal.peers.get(details.from.instanceId) === details.from.id ? goal : undefined;
  }
  end(): void { if (this.current) this.current.active = false; this.current = undefined; }
  reset(): void { this.end(); } // Revocation never erases task ownership evidence.
  private ownership(entry: SessionEntry): Ownership | undefined {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY) return;
    const data = entry.data as Ownership | undefined;
    return validId(data?.goalId) ? data : undefined;
  }
  #index = new OwnershipIndex();
  private indexed(): OwnershipIndex {
    this.#index.update(this.entries(), entry => this.ownership(entry));
    return this.#index;
  }
  private call(callId: string, tool: string): string | undefined {
    return this.indexed().calls.get(callKey(callId, tool));
  }
  note(goal: PeerGoal, tool: string, callId: string): void {
    // Persist before execution: even abort/reload before tool_result leaves attribution.
    this.append({ goalId: goal.id, tool, callId });
  }
  owner(kind: Kind, id: unknown): string | undefined {
    if (!validId(id)) return;
    // The first journal entry that attributes the task wins: an ownership entry listing it, or
    // a successful result of a tool call with an ownership note. Never evict revocation evidence.
    const index = this.indexed(), key = taskKey(kind, id);
    const listed = index.tasks.get(key);
    const result = index.results.get(key)?.find(row => index.calls.has(row.call));
    if (result && (!listed || result.position < listed.position)) return index.calls.get(result.call);
    return listed?.goalId;
  }
  bindTasks(goalId: string, runs: string[] = [], agents: string[] = []): void {
    for (const [kind, ids] of [["mesh", runs], ["agent", agents]] as const) {
      for (const id of ids) {
        const previous = this.owner(kind, id);
        if (previous && previous !== goalId) throw new Error("Task is already bound to a different goal");
      }
    }
    if (runs.length || agents.length) this.append({ goalId, runs, agents });
  }
  record(callId: string, tool: string, details: unknown): void {
    const goalId = this.call(callId, tool);
    if (!goalId) return;
    const result = details as { run?: { id?: unknown }; agentId?: unknown } | undefined;
    // Record late successful results against the revoked ID, never restore its grant.
    if (tool === "mesh" && validId(result?.run?.id)) this.bindTasks(goalId, [result.run.id]);
    if (tool === "Agent" && validId(result?.agentId)) this.bindTasks(goalId, [], [result.agentId]);
  }
  notifications(details: unknown): string[] {
    const ids = (details as { ids?: unknown } | undefined)?.ids;
    if (!Array.isArray(ids)) return [];
    return ids.flatMap(id => {
      if (typeof id !== "string") return [];
      const parts = id.split(":");
      const goalId = this.owner(parts[0] === "mesh" ? "mesh" : "agent", parts[0] === "mesh" ? parts[1] : parts[0]);
      return goalId ? [goalId] : [];
    });
  }
  allows(goal: PeerGoal, tool: string, input: Record<string, unknown>): boolean {
    if (!goal.active) return false;
    if (tool === "Agent") return !input.schedule && (!input.resume || this.owner("agent", input.resume) === goal.id);
    if (tool === "steer_subagent" || tool === "send_subagent") return this.owner("agent", input.agent_id) === goal.id;
    if (tool !== "mesh") return false;
    if (input.action === "run") return true;
    return ["continue", "resume", "retry_failed", "steer", "cancel", "pause", "message_send", "message_broadcast", "growth_decide"].includes(String(input.action)) && this.owner("mesh", input.runId) === goal.id;
  }
}
