import type { AgentSessionToolArgs, DelegatedAgentRecord } from "./delegated-agent-types";
import type { Backend } from "./protocol";

/** The supervisor started this session as its helper, not as a chat of the user's and not as a subscription. */
export function isHelperDelegation(record: DelegatedAgentRecord): boolean {
  return (record.relation ?? "helper") === "helper";
}

/**
 * Whether a session sends the user its working card and its finished
 * notification. A helper reports to the agent that started it, so it stays
 * quiet until the user turns its notifications on ([choice]). Every other
 * session notifies, and the app's own mute still applies there. Cards that
 * wait on the user's answer are sent either way.
 */
export function sessionNotifiesUser(
  choice: boolean | undefined,
  records: readonly DelegatedAgentRecord[],
): boolean {
  return choice ?? !records.some(isHelperDelegation);
}

export interface StartedDelegation {
  delegationId: string;
  now: string;
  supervisorSessionId: string;
  parentSessionId?: string;
  backend: Backend;
  cwd: string;
  label: string;
  args: Pick<AgentSessionToolArgs, "permissionMode" | "model" | "effort" | "standalone" | "lifetime">;
  remoteSupervisor?: DelegatedAgentRecord["remoteSupervisor"];
  /**
   * An agent on this computer made the call. It hears every turn of a
   * session it starts, helper or chat for the user, until it unsubscribes.
   * The user decided that for sessions an agent creates, so no card is
   * shown. A supervisor on a linked computer or an AI client gets only the
   * turns it prompts: subscriptions are local.
   */
  followsStartedSessions: boolean;
}

/** The record AgentSession action=start saves for a new session. */
export function startedDelegationRecord(start: StartedDelegation): DelegatedAgentRecord {
  const { args } = start;
  return {
    delegationId: start.delegationId,
    ...(start.parentSessionId ? { parentSessionId: start.parentSessionId } : {}),
    supervisorSessionId: start.supervisorSessionId,
    backend: start.backend,
    cwd: start.cwd,
    label: start.label,
    status: "starting",
    createdAt: start.now,
    updatedAt: start.now,
    ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
    ...((args.model || args.effort) ? {
      agentSettings: {
        ...(args.model ? { model: args.model.trim() } : {}),
        ...(args.effort ? { effort: args.effort } : {}),
      },
    } : {}),
    ...(args.standalone ? { relation: "session" as const } : {}),
    ...(start.followsStartedSessions && !start.remoteSupervisor ? { reportsAllTurns: true } : {}),
    // A caller without the field (an older linked computer) starts permanent,
    // and so does a chat started for the user.
    ...(args.lifetime === "fleeting" && !args.standalone ? { lifetime: "fleeting" as const } : {}),
    ...(start.remoteSupervisor ? { remoteSupervisor: start.remoteSupervisor } : {}),
    runs: [],
  };
}

/**
 * What "Move out from under agent" changes on a record of the session, or
 * undefined when the record is not a helper's. The session becomes a chat of
 * the user's, and the agent stops hearing its every turn: the user took it
 * away. The agent may subscribe again, which asks the user with a card.
 */
export function detachedDelegationPatch(
  record: DelegatedAgentRecord,
): Pick<DelegatedAgentRecord, "relation" | "lifetime" | "reportsAllTurns"> | undefined {
  if (!isHelperDelegation(record)) return undefined;
  return { relation: "session", lifetime: "permanent", reportsAllTurns: false };
}

/**
 * Whether [record] is a subscription its session asked for with Computers
 * action=subscribe, which the user allowed on a card. A session also follows
 * the sessions it starts, but nobody was asked about those, so they do not
 * count as a subscribe permission it could pass on to a helper.
 */
export function isRequestedSubscription(record: DelegatedAgentRecord | undefined): boolean {
  return record?.reportsAllTurns === true && record.relation === "watch";
}

/**
 * The records owed a report for a turn of their session that began at
 * `turnStartedAt`: the subscribed ones with no run of their own covering it.
 * A turn the supervisor prompted, or one a child started by itself, already
 * has a run that is still open or finished during the turn. A fleeting child
 * that expired and was deleted reports nothing.
 */
export function recordsOwedWatchedTurn(
  records: DelegatedAgentRecord[],
  turnStartedAt: string,
): DelegatedAgentRecord[] {
  const startedMs = Date.parse(turnStartedAt);
  return records.filter((record) => record.reportsAllTurns && !record.childExpiredAt && !record.runs.some((run) =>
    run.status === "starting"
    || run.status === "running"
    || (run.completedAt !== undefined && Date.parse(run.completedAt) >= startedMs)
  ));
}

/**
 * Whether `subscriber` subscribing to `target` would close a loop: `target`
 * already hears every turn of `subscriber`, directly or through others. In a
 * loop each session's report starts a turn in the next, without end.
 */
export function subscriptionWouldLoop(
  records: DelegatedAgentRecord[],
  subscriber: string,
  target: string,
): boolean {
  if (subscriber === target) return true;
  // heardBy[x]: the sessions that hear every turn of x.
  const heardBy = new Map<string, string[]>();
  for (const record of records) {
    if (!record.reportsAllTurns || !record.childSessionId) continue;
    heardBy.set(record.childSessionId, [...(heardBy.get(record.childSessionId) ?? []), record.supervisorSessionId]);
  }
  const seen = new Set<string>();
  const queue = [subscriber];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    if (seen.has(current)) continue;
    seen.add(current);
    for (const listener of heardBy.get(current) ?? []) {
      if (listener === target) return true;
      queue.push(listener);
    }
  }
  return false;
}
