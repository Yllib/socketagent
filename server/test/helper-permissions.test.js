const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  HelperPermissionCards, isBubbledPermissionQuestion, routeHelperPermission, runsEveryToolCall, supervisorHoldsPermission,
} = require("#server/helper-permissions");
const { waitForInteractiveAnswer } = require("#server/interactive-answer");
const { isRequestedSubscription } = require("#server/session-subscriptions");
const { TranscriptAccessGrants } = require("#server/transcript-access");

/** @typedef {import("#server/delegated-agent-types").DelegatedAgentRecord} DelegatedAgentRecord */
/** @typedef {import("#server/interactive-answer").PermissionRequest} PermissionRequest */
/** @typedef {import("#server/interactive-answer").PendingInteractiveAnswer} PendingInteractiveAnswer */
/** @typedef {import("#server/protocol").QuestionServerMessage} QuestionServerMessage */
/** @typedef {import("#server/protocol").ServerMessage} ServerMessage */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "socketagent-helper-permissions-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newGrants = () => new TranscriptAccessGrants(path.join(dir, `grants-${files++}.json`));
/** @returns {Promise<void>} */
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    label: `${child} label`,
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    runs: [],
    ...extra,
  };
}

/** A helper session with one open permission card, the way a backend opens it. */
class Helper {
  /** @param {string} sessionId */
  constructor(sessionId) {
    this.sessionId = sessionId;
    /** @type {Map<string, PendingInteractiveAnswer>} */
    this.pending = new Map();
    /** @type {ServerMessage[]} */
    this.sent = [];
  }

  /**
   * @param {string} questionId
   * @param {PermissionRequest} permission
   * @param {string[]} options
   */
  ask(questionId, permission, options) {
    /** @type {QuestionServerMessage} */
    const question = {
      type: "question", questionId, sessionId: this.sessionId,
      questions: [{ question: `May I? (${questionId})`, header: "Permission", multiSelect: false, options: options.map((label) => ({ label })) }],
    };
    const answer = waitForInteractiveAnswer(this.pending, questionId, question, undefined, () => {
      this.sent.push({ type: "question_answered", questionId, sessionId: this.sessionId, answers: {} });
    }, permission).then((answers) => answers?.[question.questions[0].question] ?? null);
    return { question, answer };
  }

  /** @param {string} questionId */
  pendingCard(questionId) { return this.pending.get(questionId); }

  /** @param {string} questionId */
  pendingQuestion(questionId) {
    const data = this.pending.get(questionId)?.questionData;
    return data?.type === "question" ? data : undefined;
  }

  /**
   * @param {string} questionId
   * @param {Record<string, string>} answers
   */
  resolveQuestion(questionId, answers) {
    const pending = this.pending.get(questionId);
    if (!pending) return false;
    pending.resolve(answers);
    return true;
  }

  /** @param {ServerMessage} message */
  send(message) { this.sent.push(message); }
}

/**
 * The cards with a host that records what it is asked to do.
 * @param {DelegatedAgentRecord[]} records
 * @param {{ holds?: (supervisor: string, permission: PermissionRequest) => boolean, gone?: string[], deaf?: boolean }} [options]
 */
function setup(records, options = {}) {
  /** @type {{ sessionId: string, text: string }[]} */
  const told = [];
  /** @type {QuestionServerMessage[]} */
  const shown = [];
  /** @type {{ questionId: string, answers: Record<string, string> }[]} */
  const closed = [];
  /** @type {string[]} */
  const notified = [];
  let ids = 0;
  /** @type {import("#server/helper-permissions").HelperPermissionHost} */
  const host = {
    helperRecord: (sessionId) => records.find((entry) => entry.childSessionId === sessionId && (entry.relation ?? "helper") === "helper"),
    sessionExists: (sessionId) => !options.gone?.includes(sessionId),
    holds: options.holds ?? (() => false),
    tellSupervisor: async (sessionId, text) => {
      if (options.deaf) throw new Error("busy");
      told.push({ sessionId, text });
    },
    showCard: (card) => { shown.push(card); },
    closeCard: (card, answers) => { closed.push({ questionId: card.questionId, answers }); },
    notify: (question) => { notified.push(question.questionId); },
    newQuestionId: () => `delegated_permission_${ids++}`,
    retryMs: 1,
  };
  return { cards: new HelperPermissionCards(host), host, told, shown, closed, notified };
}

/** @type {PermissionRequest} */
const readOther = { kind: "transcript_read", sessionId: "other", archived: false };
const transcriptOptions = ["Allow once", "Always allow", "Deny"];

test("a supervisor that holds the permission is told and may answer, and the phone stays quiet", async () => {
  const records = [record("boss", "helper")];
  const { cards, told, shown, notified } = setup(records, { holds: (supervisor) => supervisor === "boss" });
  const helper = new Helper("helper");
  const { question, answer } = helper.ask("transcript_access_1", readOther, transcriptOptions);

  assert.equal(cards.opened(helper, "helper", records[0], question), "silent");
  await tick();
  assert.equal(told.length, 1);
  assert.equal(told[0].sessionId, "boss");
  assert.match(told[0].text, /a permission you hold yourself/);
  assert.match(told[0].text, /question_id="transcript_access_1"/);
  assert.equal(shown.length, 0, "no card for the user");

  assert.equal(cards.answerAsSupervisor("boss", "transcript_access_1", ["Always allow"]), true);
  assert.equal(await answer, "Allow once", "an agent cannot write a standing grant for its helper");
  assert.equal(helper.sent.at(-1)?.type, "question_answered");
  assert.equal(notified.length, 0);
  assert.equal(cards.answerAsSupervisor("boss", "transcript_access_1", ["Allow once"]), false, "nothing waits any more");
});

test("a supervisor that does not hold it is refused, and the user gets the card in the supervising session", async () => {
  const records = [record("boss", "helper")];
  const { cards, told, shown, closed } = setup(records);
  const helper = new Helper("helper");
  const { question, answer } = helper.ask("transcript_access_2", readOther, transcriptOptions);

  assert.equal(cards.opened(helper, "helper", records[0], question), "silent", "the helper's own card does not notify");
  await tick();
  assert.equal(told.length, 0, "the supervising agent is not asked");
  assert.equal(shown.length, 1);
  const [card] = shown;
  assert.equal(card.sessionId, "boss");
  assert.ok(isBubbledPermissionQuestion(card.questionId));
  assert.match(card.questions[0].question, /^Asked by the helper "helper label" \(helper\)\.\n\nMay I\?/);
  assert.deepEqual(card.questions[0].options, question.questions[0].options);

  assert.throws(() => cards.answerAsSupervisor("boss", "transcript_access_2", ["Allow once"]), /The user decides this one.*session boss/);
  assert.ok(helper.pendingQuestion("transcript_access_2"), "the refusal released nothing");

  // The user answers in the supervising session. That releases the helper
  // with the user's own choice, and both cards end up answered.
  assert.equal(cards.answerAsUser(card.questionId, { [card.questions[0].question]: "Always allow" }), true);
  assert.equal(await answer, "Always allow", "the user's standing grant goes to the helper that asked");
  assert.deepEqual(closed, [{ questionId: card.questionId, answers: { [card.questions[0].question]: "Always allow" } }]);
  const last = helper.sent.at(-1);
  assert.ok(last && last.type === "question_answered" && last.questionId === "transcript_access_2");
  assert.equal(cards.answerAsUser(card.questionId, { [card.questions[0].question]: "Deny" }), false, "answered once");
});

test("answering or cancelling the helper's own card closes the copy in the supervising session", async () => {
  const records = [record("boss", "helper")];
  const first = setup(records);
  const helper = new Helper("helper");
  const direct = helper.ask("approval_1", { kind: "tool" }, ["Approve", "Decline"]);
  first.cards.opened(helper, "helper", records[0], direct.question);
  helper.resolveQuestion("approval_1", { [direct.question.questions[0].question]: "Approve" });
  assert.equal(await direct.answer, "Approve");
  assert.deepEqual(first.closed, [{ questionId: first.shown[0].questionId, answers: { [first.shown[0].questions[0].question]: "Approve" } }]);

  const second = setup(records);
  const cancelled = helper.ask("approval_2", { kind: "tool" }, ["Approve", "Decline"]);
  second.cards.opened(helper, "helper", records[0], cancelled.question);
  helper.pendingCard("approval_2")?.cancel?.();
  assert.equal(await cancelled.answer, null);
  assert.deepEqual(second.closed, [{ questionId: second.shown[0].questionId, answers: {} }]);
  assert.equal(second.cards.answerAsSupervisor("boss", "approval_2", ["Approve"]), false, "a settled card is no longer routed");
});

test("an answer that does not fit the card denies the request and leaves nothing open", async () => {
  const records = [record("boss", "helper")];
  const { cards, shown, closed } = setup(records);
  const helper = new Helper("helper");
  const { question, answer } = helper.ask("approval_3", { kind: "tool" }, ["Approve", "Decline"]);
  cards.opened(helper, "helper", records[0], question);
  assert.equal(cards.answerAsUser(shown[0].questionId, { "some other question": "Approve" }), true);
  assert.equal(await answer, null);
  assert.equal(helper.pendingQuestion("approval_3"), undefined);
  assert.deepEqual(closed, [{ questionId: shown[0].questionId, answers: {} }]);
});

test("in a chain the first supervisor that holds the permission decides; when none does the card lands on the top session", async () => {
  const records = [record("top", "middle"), record("middle", "leaf")];
  const leafRecord = records[1];

  const held = setup(records, { holds: (supervisor) => supervisor === "top" });
  const helper = new Helper("leaf");
  const first = helper.ask("approval_4", { kind: "tool" }, ["Approve", "Decline"]);
  assert.equal(held.cards.opened(helper, "leaf", leafRecord, first.question), "silent");
  await tick();
  assert.deepEqual(held.told.map((entry) => entry.sessionId), ["top"]);
  assert.match(held.told[0].text, /a helper of an agent you delegated to/);
  assert.throws(() => held.cards.answerAsSupervisor("middle", "approval_4", ["Approve"]), /Session top holds this permission/);
  assert.equal(held.cards.answerAsSupervisor("top", "approval_4", ["Approve"]), true);
  assert.equal(await first.answer, "Approve");

  const nearest = routeHelperPermission(
    { helperRecord: held.host.helperRecord, sessionExists: () => true, holds: () => true }, "leaf", { kind: "tool" });
  assert.deepEqual(nearest, { to: "supervisor", sessionId: "middle" }, "the nearest holder decides");

  const none = setup(records);
  const second = helper.ask("approval_5", { kind: "tool" }, ["Approve", "Decline"]);
  assert.equal(none.cards.opened(helper, "leaf", leafRecord, second.question), "silent");
  assert.equal(none.shown.length, 1);
  assert.equal(none.shown[0].sessionId, "top");
  assert.throws(() => none.cards.answerAsSupervisor("middle", "approval_5", ["Approve"]), /The user decides/);
  assert.throws(() => none.cards.answerAsSupervisor("top", "approval_5", ["Approve"]), /The user decides/);
  none.cards.answerAsUser(none.shown[0].questionId, { [none.shown[0].questions[0].question]: "Decline" });
  assert.equal(await second.answer, "Decline");
});

test("anything that cannot be checked goes to the user, never to an agent", () => {
  /** @param {DelegatedAgentRecord[]} records */
  const lookup = (records) => (/** @type {string} */ sessionId) => records.find((entry) => entry.childSessionId === sessionId);
  const yes = () => true;
  /** @type {PermissionRequest} */
  const tool = { kind: "tool" };

  assert.deepEqual(routeHelperPermission({ helperRecord: lookup([]), sessionExists: yes, holds: yes }, "chat", tool),
    { to: "self" }, "not a helper");
  assert.deepEqual(routeHelperPermission({ helperRecord: lookup([record("boss", "helper")]), sessionExists: () => false, holds: yes }, "helper", tool),
    { to: "self" }, "the supervisor is gone");
  assert.deepEqual(routeHelperPermission({ helperRecord: lookup([record(" ", "helper")]), sessionExists: yes, holds: yes }, "helper", tool),
    { to: "self" }, "the supervisor has no ID");
  const remote = record("boss", "helper", { remoteSupervisor: { publicKey: "k", name: "Desktop", sourceSessionId: "s" } });
  assert.deepEqual(routeHelperPermission({ helperRecord: lookup([remote]), sessionExists: yes, holds: yes }, "helper", tool),
    { to: "self" }, "a supervisor on a linked computer leaves the card with the child");

  const chain = [record("top", "middle"), record("middle", "leaf")];
  assert.deepEqual(routeHelperPermission({
    helperRecord: lookup(chain), sessionExists: yes,
    holds: (supervisor) => { if (supervisor === "middle") throw new Error("broken"); return true; },
  }, "leaf", tool), { to: "user", sessionId: "top" }, "a check that throws stops every agent above it from deciding");
  assert.deepEqual(routeHelperPermission({ helperRecord: lookup(chain), sessionExists: (id) => id !== "top", holds: () => false }, "leaf", tool),
    { to: "user", sessionId: "middle" }, "the highest session that still exists shows the card");
  const loop = [record("b", "a"), record("a", "b")];
  assert.deepEqual(routeHelperPermission({ helperRecord: lookup(loop), sessionExists: yes, holds: () => false }, "a", tool),
    { to: "user", sessionId: "b" }, "a loop of records ends");
});

test("a card that cannot be routed stays with the helper and notifies", () => {
  const gone = setup([record("boss", "helper")], { gone: ["boss"], holds: () => true });
  const helper = new Helper("helper");
  const { question } = helper.ask("approval_6", { kind: "tool" }, ["Approve", "Decline"]);
  assert.equal(gone.cards.opened(helper, "helper", record("boss", "helper"), question), "notify");
  assert.equal(gone.cards.answerAsSupervisor("boss", "approval_6", ["Approve"]), false, "not routed to any agent");
  assert.ok(helper.pendingQuestion("approval_6"));

  const plain = setup([record("boss", "helper")], { holds: () => true });
  const noPermission = waitForInteractiveAnswer(helper.pending, "q_1", question, undefined, () => {});
  assert.equal(plain.cards.opened(helper, "helper", record("boss", "helper"), { ...question, questionId: "q_1" }), "notify", "a plain question is not routed here");
  helper.pendingCard("q_1")?.cancel?.();
  return noPermission;
});

test("a supervisor that lost the permission, or cannot be told, loses the decision to the user", async () => {
  const records = [record("boss", "helper")];
  let holds = true;
  const lost = setup(records, { holds: () => holds });
  const helper = new Helper("helper");
  const first = helper.ask("approval_7", { kind: "tool" }, ["Approve", "Decline"]);
  lost.cards.opened(helper, "helper", records[0], first.question);
  holds = false;
  assert.throws(() => lost.cards.answerAsSupervisor("boss", "approval_7", ["Approve"]), /The user decides/);
  assert.equal(lost.shown.length, 1, "the card moved to the user");
  assert.ok(helper.pendingQuestion("approval_7"));
  lost.cards.answerAsUser(lost.shown[0].questionId, { [lost.shown[0].questions[0].question]: "Decline" });
  assert.equal(await first.answer, "Decline");

  const deaf = setup(records, { holds: () => true, deaf: true });
  const second = helper.ask("approval_8", { kind: "tool" }, ["Approve", "Decline"]);
  deaf.cards.opened(helper, "helper", records[0], second.question);
  for (let waited = 0; waited < 200 && deaf.shown.length === 0; waited++) await sleep(2);
  assert.equal(deaf.shown.length, 1, "after a few tries the user gets the card");
  assert.throws(() => deaf.cards.answerAsSupervisor("boss", "approval_8", ["Approve"]), /The user decides/);
  helper.pendingCard("approval_8")?.cancel?.();
  await second.answer;
});

test("what a supervisor holds: its mode for tool calls, its grants and its own sessions for transcripts", () => {
  assert.equal(runsEveryToolCall("claude", "superYolo"), true);
  assert.equal(runsEveryToolCall("codex", "bypassPermissions"), true);
  assert.equal(runsEveryToolCall("gemini", "bypassPermissions"), true);
  assert.equal(runsEveryToolCall("claude", "bypassPermissions"), false, "Claude still asks for its safety checks in bypass");
  for (const mode of ["default", "acceptEdits", "plan", "auto", "", null, undefined]) {
    assert.equal(runsEveryToolCall("codex", mode), false, String(mode));
  }

  const grants = newGrants();
  grants.allowRead("boss", "granted");
  grants.allowSearch("searcher");
  const records = [record("boss", "own-helper"), record("boss", "standalone", { relation: "session" })];
  /** @type {Record<string, { backend: import("#server/protocol").Backend, mode: string }>} */
  const modes = { boss: { backend: "codex", mode: "bypassPermissions" }, careful: { backend: "claude", mode: "bypassPermissions" } };
  /** @type {import("#server/helper-permissions").SupervisorPermissions} */
  const own = {
    grants,
    delegationsForChild: (sessionId) => records.filter((entry) => entry.childSessionId === sessionId),
    subscribed: (supervisor, target) => supervisor === "boss" && target === "followed",
    permissionMode: (sessionId) => modes[sessionId],
  };
  /** @param {string} sessionId @param {boolean} [archived] @returns {PermissionRequest} */
  const read = (sessionId, archived = false) => ({ kind: "transcript_read", sessionId, archived });

  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "tool" }), true);
  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "tool", alwaysAsks: true }), false, "a call every mode asks about");
  assert.equal(supervisorHoldsPermission(own, "careful", { kind: "tool" }), false);
  assert.equal(supervisorHoldsPermission(own, "unknown", { kind: "tool" }), false, "an unknown mode holds nothing");

  assert.equal(supervisorHoldsPermission(own, "boss", read("granted")), true, "its standing grant");
  assert.equal(supervisorHoldsPermission(own, "boss", read("boss")), true, "its own transcript");
  assert.equal(supervisorHoldsPermission(own, "boss", read("own-helper")), true, "a helper it supervises");
  assert.equal(supervisorHoldsPermission(own, "boss", read("standalone")), false, "a chat it started for the user");
  assert.equal(supervisorHoldsPermission(own, "boss", read("stranger")), false);
  assert.equal(supervisorHoldsPermission(own, "boss", read("own-helper", true)), false, "nobody holds an archive");
  assert.equal(supervisorHoldsPermission(own, "boss", read("granted", true)), false, "a read grant does not cover archives");
  assert.equal(supervisorHoldsPermission(own, "searcher", read("granted")), false, "a search grant reads nothing");

  assert.equal(supervisorHoldsPermission(own, "searcher", { kind: "transcript_search" }), true);
  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "transcript_search" }), false, "a read grant searches nothing");

  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "subscribe", sessionId: "followed" }), true, "it follows that session itself");
  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "subscribe", sessionId: "boss" }), false, "its own turns are not a subscription");
  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "subscribe", sessionId: "own-helper" }), false,
    "supervising a helper is not following it");
  assert.equal(supervisorHoldsPermission(own, "boss", { kind: "subscribe", sessionId: "granted" }), false, "a read grant is not a subscription");
});

test("a helper's subscription to its supervisor's other helper goes to the user, not to the supervisor", async () => {
  // The supervisor follows both helpers by default, as it does every session it starts.
  const records = [record("boss", "a", { reportsAllTurns: true }), record("boss", "b", { reportsAllTurns: true })];
  /** @type {import("#server/helper-permissions").SupervisorPermissions} */
  const own = {
    grants: newGrants(),
    delegationsForChild: (sessionId) => records.filter((entry) => entry.childSessionId === sessionId),
    subscribed: (supervisor, target) => isRequestedSubscription(
      records.find((entry) => entry.supervisorSessionId === supervisor && entry.childSessionId === target)),
    permissionMode: () => ({ backend: "codex", mode: "superYolo" }),
  };
  const { cards, told, shown } = setup(records, { holds: (supervisor, permission) => supervisorHoldsPermission(own, supervisor, permission) });
  const helper = new Helper("a");
  const { question, answer } = helper.ask("transcript_access_9", { kind: "subscribe", sessionId: "b" }, ["Allow", "Deny"]);

  assert.equal(cards.opened(helper, "a", records[0], question), "silent");
  await tick();
  assert.equal(told.length, 0, "the supervisor reads b and follows it by default, yet may not approve following it");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].sessionId, "boss");
  assert.throws(() => cards.answerAsSupervisor("boss", "transcript_access_9", ["Allow"]), /The user decides this one/);
  assert.ok(helper.pendingQuestion("transcript_access_9"));
  assert.equal(cards.answerAsUser(shown[0].questionId, { [shown[0].questions[0].question]: "Deny" }), true);
  assert.equal(await answer, "Deny");
});
