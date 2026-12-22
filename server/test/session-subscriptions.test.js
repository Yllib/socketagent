const assert = require("node:assert/strict");
const test = require("node:test");

const {
  detachedDelegationPatch, isRequestedSubscription, recordsOwedWatchedTurn, sessionNotifiesUser,
  startedDelegationRecord, subscriptionWouldLoop,
} = require("#server/session-subscriptions");

/** @typedef {import("#server/delegated-agent-types").DelegatedAgentRecord} DelegatedAgentRecord */
/** @typedef {import("#server/delegated-agent-types").DelegatedAgentRun} DelegatedAgentRun */

/**
 * @param {string} supervisor
 * @param {string} child
 * @param {Partial<DelegatedAgentRecord>} [extra]
 * @returns {DelegatedAgentRecord}
 */
function record(supervisor, child, extra = {}) {
  return {
    delegationId: `${supervisor}>${child}`,
    supervisorSessionId: supervisor,
    childSessionId: child,
    backend: "claude",
    cwd: "/tmp",
    label: child,
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    runs: [],
    ...extra,
  };
}

/**
 * @param {Partial<DelegatedAgentRun>} extra
 * @returns {DelegatedAgentRun}
 */
function run(extra) {
  return { runId: "r", runNumber: 1, promptPreview: "", startedAt: "2026-01-01T10:00:00.000Z", status: "completed", ...extra };
}

test("a subscription that makes two sessions hear each other is a loop", () => {
  const records = [record("a", "b", { reportsAllTurns: true }), record("b", "c", { reportsAllTurns: true })];
  assert.equal(subscriptionWouldLoop(records, "b", "a"), true);
  assert.equal(subscriptionWouldLoop(records, "c", "a"), true, "through b");
  assert.equal(subscriptionWouldLoop(records, "a", "a"), true, "itself");
  assert.equal(subscriptionWouldLoop(records, "d", "a"), false);
});

test("a helper that subscribes to an agent that hears only prompted turns is not a loop", () => {
  // A record from before agents followed what they start, or one the agent
  // unsubscribed from. Its report to the helper starts nothing that comes back.
  assert.equal(subscriptionWouldLoop([record("parent", "helper")], "helper", "parent"), false);
});

test("a watched turn is owed only to subscribers with no run of their own for it", () => {
  const turnStartedAt = "2026-01-01T12:00:00.000Z";
  const earlier = run({ completedAt: "2026-01-01T10:05:00.000Z" });
  const owed = recordsOwedWatchedTurn([
    record("not-subscribed", "x", { runs: [earlier] }),
    record("subscribed", "x", { reportsAllTurns: true, runs: [earlier] }),
    record("prompted-it", "x", { reportsAllTurns: true, runs: [run({ completedAt: "2026-01-01T12:03:00.000Z" })] }),
    record("still-running", "x", { reportsAllTurns: true, runs: [run({ status: "running" })] }),
  ], turnStartedAt);
  assert.deepEqual(owed.map((r) => r.supervisorSessionId), ["subscribed"]);
});

/**
 * The record AgentSession start saves, once the session has its ID.
 * @param {string} supervisor
 * @param {string} child
 * @param {Partial<import("#server/session-subscriptions").StartedDelegation>} [extra]
 * @returns {DelegatedAgentRecord}
 */
function started(supervisor, child, extra = {}) {
  return {
    ...startedDelegationRecord({
      delegationId: `${supervisor}>${child}`,
      now: "2026-01-01T09:00:00.000Z",
      supervisorSessionId: supervisor,
      backend: "claude",
      cwd: "/tmp",
      label: child,
      args: { lifetime: "permanent" },
      followsStartedSessions: true,
      ...extra,
    }),
    childSessionId: child,
  };
}

test("an agent follows every session it starts on this computer, and only those", () => {
  const helper = started("boss", "helper");
  assert.equal(helper.reportsAllTurns, true);
  assert.equal(helper.relation, undefined, "still a helper");

  const standalone = started("boss", "chat", { args: { standalone: true, lifetime: "fleeting" } });
  assert.equal(standalone.reportsAllTurns, true);
  assert.equal(standalone.relation, "session");
  assert.equal(standalone.lifetime, undefined, "a chat for the user is permanent");

  const fromLink = started("remote:key:s", "helper", {
    remoteSupervisor: { publicKey: "key", name: "Desk", sourceSessionId: "s" },
  });
  assert.equal(fromLink.reportsAllTurns, undefined, "a linked computer hears only the turns it prompts");
  assert.equal(started("client-log", "helper", { followsStartedSessions: false }).reportsAllTurns, undefined,
    "so does an AI client");
});

test("a prompted turn gives the one report its run carries; other turns give one each until unsubscribe", () => {
  const prompted = "2026-01-01T10:00:00.000Z";
  const running = { ...started("boss", "helper"), runs: [run({ status: "running", startedAt: prompted })] };
  assert.deepEqual(recordsOwedWatchedTurn([running], prompted), [], "the run is still open");
  const reported = { ...running, runs: [run({ startedAt: prompted, completedAt: "2026-01-01T10:04:00.000Z" })] };
  assert.deepEqual(recordsOwedWatchedTurn([reported], prompted), [], "the run's own report covers the turn");

  // Later the user types in the helper's chat. Nobody's run covers that turn.
  const later = "2026-01-01T11:00:00.000Z";
  assert.deepEqual(recordsOwedWatchedTurn([reported], later), [reported]);
  const told = { ...reported, runs: [...reported.runs, run({ startedAt: later, completedAt: "2026-01-01T11:02:00.000Z", watched: true })] };
  assert.deepEqual(recordsOwedWatchedTurn([told], later), [], "a turn that ends in two places is told once");

  // Computers action=unsubscribe turns the flag off on a session the caller started.
  const unsubscribed = { ...reported, reportsAllTurns: false };
  assert.deepEqual(recordsOwedWatchedTurn([unsubscribed], later), []);
  // A fleeting helper that expired was deleted, so nothing is left to report.
  assert.deepEqual(recordsOwedWatchedTurn([{ ...reported, childExpiredAt: later }], later), []);
});

test("moving a helper out from under its agent ends the default subscription", () => {
  const helper = started("boss", "helper", { args: { lifetime: "fleeting" } });
  const patch = detachedDelegationPatch(helper);
  assert.deepEqual(patch, { relation: "session", lifetime: "permanent", reportsAllTurns: false });
  assert.deepEqual(recordsOwedWatchedTurn([{ ...helper, ...patch }], "2026-01-01T11:00:00.000Z"), []);

  assert.equal(detachedDelegationPatch(started("boss", "chat", { args: { standalone: true } })), undefined,
    "a chat started for the user was never under the agent");
  assert.equal(detachedDelegationPatch(record("fan", "helper", { relation: "watch", reportsAllTurns: true })), undefined,
    "a subscription the user allowed on a card stays");
});

test("a helper notifies the user only once they turn it on", () => {
  const helper = started("boss", "helper");
  assert.equal(sessionNotifiesUser(undefined, [helper]), false, "it reports to its agent");
  assert.equal(sessionNotifiesUser(true, [helper]), true, "the user turned it on");
  assert.equal(sessionNotifiesUser(undefined, []), true, "a chat the user started");
  assert.equal(sessionNotifiesUser(undefined, [started("boss", "chat", { args: { standalone: true } })]), true,
    "a chat an agent started for the user");
  assert.equal(sessionNotifiesUser(undefined, [{ ...helper, ...detachedDelegationPatch(helper) }]), true,
    "a helper the user moved out");
  assert.equal(sessionNotifiesUser(undefined, [record("fan", "chat", { relation: "watch", reportsAllTurns: true })]), true,
    "a chat an agent only subscribed to");
});

test("a session cannot subscribe to the agent that follows it", () => {
  const records = [started("boss", "a"), started("boss", "b")];
  assert.equal(subscriptionWouldLoop(records, "a", "boss"), true, "each one's report would wake the other");
  assert.equal(subscriptionWouldLoop(records, "a", "b"), false, "a sibling is fine");
  // A new session hears nobody, so starting one can never close a loop.
  assert.equal(subscriptionWouldLoop(records, "boss", "new-helper"), false);
  const quiet = records.map((entry) => ({ ...entry, reportsAllTurns: false }));
  assert.equal(subscriptionWouldLoop(quiet, "a", "boss"), false, "not once the agent unsubscribed");
});

test("only a subscription the user allowed on a card counts as one to pass on", () => {
  assert.equal(isRequestedSubscription(record("fan", "x", { relation: "watch", reportsAllTurns: true })), true);
  assert.equal(isRequestedSubscription(started("boss", "helper")), false, "followed by default, nobody was asked");
  assert.equal(isRequestedSubscription(started("boss", "chat", { args: { standalone: true } })), false);
  assert.equal(isRequestedSubscription(undefined), false);
});
