const assert = require("node:assert/strict");
const test = require("node:test");

const { recordsOwedWatchedTurn, subscriptionWouldLoop } = require("#server/session-subscriptions");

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

test("a helper that subscribes to the agent that started it is not a loop", () => {
  // The supervisor hears only the turns it prompted, so its report to the
  // helper starts nothing that comes back.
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
