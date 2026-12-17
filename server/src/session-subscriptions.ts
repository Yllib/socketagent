import type { DelegatedAgentRecord } from "./delegated-agent-types";

/** The supervisor started this session as its helper, not as a chat of the user's and not as a subscription. */
export function isHelperDelegation(record: DelegatedAgentRecord): boolean {
  return (record.relation ?? "helper") === "helper";
}

/**
 * The records owed a report for a turn of their session that began at
 * `turnStartedAt`: the subscribed ones with no run of their own covering it.
 * A turn the supervisor prompted, or one a child started by itself, already
 * has a run that is still open or finished during the turn.
 */
export function recordsOwedWatchedTurn(
  records: DelegatedAgentRecord[],
  turnStartedAt: string,
): DelegatedAgentRecord[] {
  const startedMs = Date.parse(turnStartedAt);
  return records.filter((record) => record.reportsAllTurns && !record.runs.some((run) =>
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
