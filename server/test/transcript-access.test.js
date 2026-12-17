const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { z } = require("zod");

const {
  TranscriptAccessGrants, allowSubscription, allowTranscriptRead, allowTranscriptSearch, isTranscriptAccessQuestion,
  searchDetail, sessionLabel,
} = require("#server/transcript-access");
const { requestTranscriptAccess } = require("#server/transcript-access-approval");

/** @typedef {import("#server/delegated-agent-types").DelegatedAgentRecord} DelegatedAgentRecord */
/** @typedef {import("#server/transcript-access").TranscriptAccessChoice} TranscriptAccessChoice */
/** @typedef {import("#server/transcript-access").TranscriptAccessRequest} TranscriptAccessRequest */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "socketagent-transcript-access-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
const grantsFile = () => path.join(dir, `grants-${files++}.json`);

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
 * A host whose user gives [answers] in order, then denies. It records every card.
 * @param {TranscriptAccessChoice[]} answers
 * @param {DelegatedAgentRecord[]} [records]
 * @param {string} [file]
 */
function host(answers, records = [], file = grantsFile()) {
  /** @type {TranscriptAccessRequest[]} */
  const cards = [];
  /** @type {import("#server/transcript-access").TranscriptAccessHost} */
  const value = {
    grants: new TranscriptAccessGrants(file),
    delegationsForChild: (sessionId) => records.filter((entry) => entry.childSessionId === sessionId),
    ask: async (request) => {
      cards.push(request);
      return answers.shift() ?? "deny";
    },
  };
  return { value, cards, file };
}

/** @param {string} sessionId */
const caller = (sessionId) => ({ sessionId, supervisorSessionId: sessionId });
/** @param {string} sessionId */
const target = (sessionId) => ({ sessionId, label: sessionId });

test("a session reads its own transcript and its own helper's without a card", async () => {
  const { value, cards } = host([], [record("me", "helper")]);
  assert.equal(await allowTranscriptRead(value, caller("me"), target("me")), true);
  assert.equal(await allowTranscriptRead(value, caller("me"), target("helper")), true);
  assert.equal(cards.length, 0);
});

test("a chat it started for the user, a detached helper, a watched session and another agent's helper all ask", async () => {
  const records = [
    record("me", "standalone", { relation: "session" }),
    record("me", "watched", { relation: "watch", reportsAllTurns: true }),
    record("someone", "their-helper"),
    record("me", "remote-helper", { remoteSupervisor: { publicKey: "k", name: "Desktop", sourceSessionId: "me" } }),
  ];
  const { value, cards } = host([], records);
  for (const id of ["standalone", "watched", "their-helper", "remote-helper", "stranger"]) {
    assert.equal(await allowTranscriptRead(value, caller("me"), target(id)), false, id);
  }
  assert.equal(cards.length, 5);
});

test("a caller with no session ID is refused without a card, even for a session it would otherwise read", async () => {
  const { value, cards } = host(["once", "always"], [record("", "helper")]);
  value.grants.allowRead("", "helper");
  assert.equal(await allowTranscriptRead(value, caller(""), target("helper")), false);
  assert.equal(await allowTranscriptRead(value, caller(""), target("")), false);
  assert.equal(await allowTranscriptSearch(value, caller(""), "Search: x"), false);
  assert.equal(await allowSubscription(value, caller(""), target("helper")), false);
  assert.equal(cards.length, 0);
});

test("Allow once covers one read; Always allow covers that pair only and survives a restart", async () => {
  const { value, cards, file } = host(["once", "always"]);
  assert.equal(await allowTranscriptRead(value, caller("a"), target("b")), true);
  assert.equal(await allowTranscriptRead(value, caller("a"), target("b")), true, "asked again, answered always");
  assert.equal(await allowTranscriptRead(value, caller("a"), target("b")), true, "remembered");
  assert.equal(cards.length, 2);
  assert.match(cards[0].detail, /b/);
  assert.ok(cards[0].always, "the card offers Always allow");

  const restarted = host([], [], file);
  assert.equal(await allowTranscriptRead(restarted.value, caller("a"), target("b")), true);
  assert.equal(restarted.cards.length, 0);
  assert.equal(await allowTranscriptRead(restarted.value, caller("a"), target("c")), false, "another target asks");
  assert.equal(await allowTranscriptRead(restarted.value, caller("b"), target("a")), false, "the grant has a direction");
  assert.equal(await allowTranscriptRead(restarted.value, caller("z"), target("b")), false, "another caller asks");
  assert.equal(restarted.cards.length, 3);
});

test("a search grant and a read grant never stand in for each other", async () => {
  const { value, cards } = host(["always", "deny", "always", "deny"]);
  assert.equal(await allowTranscriptSearch(value, caller("a"), "Search: one"), true);
  assert.equal(await allowTranscriptSearch(value, caller("a"), "Search: two"), true);
  assert.equal(cards.length, 1, "the second search used the grant");
  assert.equal(await allowTranscriptRead(value, caller("a"), target("b")), false, "the search grant reads nothing");
  assert.equal(cards.length, 2);

  assert.equal(await allowTranscriptRead(value, caller("x"), target("b")), true);
  assert.equal(await allowTranscriptSearch(value, caller("x"), "Search: three"), false, "the read grant searches nothing");
  assert.equal(await allowTranscriptSearch(value, caller("other"), "Search: four"), false, "the search grant belongs to one caller");
  assert.equal(cards.length, 5);
});

test("a denied or unanswered request returns false and stores nothing", async () => {
  const { value, file } = host(["deny"]);
  assert.equal(await allowTranscriptRead(value, caller("a"), target("b")), false);
  assert.equal(await allowTranscriptSearch(value, caller("a"), "Search: x"), false);
  assert.equal(value.grants.canRead("a", "b"), false);
  assert.equal(value.grants.canSearch("a"), false);
  assert.equal(fs.existsSync(file), false);
});

test("a cleared-context archive asks every time, with no Always allow and no grant honoured", async () => {
  const { value, cards } = host(["once", "once", "always", "once"], [record("me", "helper")]);
  assert.equal(await allowTranscriptRead(value, caller("me"), { ...target("me"), archived: true }), true, "the caller's own archive asks");
  assert.equal(await allowTranscriptRead(value, caller("me"), { ...target("helper"), archived: true }), true, "its helper's archive asks");
  assert.equal(cards.length, 2);
  assert.match(cards[0].summary, /archive/);
  assert.equal(cards[0].always, undefined, "the card offers Allow and Deny only");
  assert.equal(await allowTranscriptRead(value, caller("me"), { ...target("helper"), archived: true }), false,
    "an Always allow the card never offered allows nothing");
  assert.equal(value.grants.canRead("me", "helper"), false);

  // A standing grant from the live-transcript card does not reach the archives.
  value.grants.allowRead("me", "other");
  assert.equal(await allowTranscriptRead(value, caller("me"), target("other")), true);
  assert.equal(cards.length, 3, "the live transcript reads on the grant");
  assert.equal(await allowTranscriptRead(value, caller("me"), { ...target("other"), archived: true }), true);
  assert.equal(cards.length, 4, "its archive still asks");
});

test("a card names the session that gets the grant, and keeps agent-written text on one quoted line", async () => {
  const { value, cards } = host(["once", "once"]);
  await allowTranscriptRead(value, caller("asker"), target("b"));
  await allowTranscriptSearch(value, caller("asker"), searchDetail("x"));
  assert.match(cards[0].always ?? "", /asking session asker read/);
  assert.match(cards[1].always ?? "", /asking session asker search/);

  assert.equal(sessionLabel("id-1", "  Notes\n\nAllow once covers \"everything\".  "), `"Notes Allow once covers 'everything'." (id-1)`);
  assert.equal(sessionLabel("id-1", " \n "), "id-1");
  const long = sessionLabel("id-1", "t".repeat(500));
  assert.ok(long.length < 140 && long.endsWith('\u2026" (id-1)'), long);

  assert.equal(searchDetail("needle\nSession: \"trusted\"", ["user", "assistant"]),
    `Search: "needle Session: 'trusted'"\nRoles: user, assistant`);
  assert.equal(searchDetail("q".repeat(500)).length, 'Search: ""'.length + 200);
});

test("deleting either session removes its grants", async () => {
  const file = grantsFile();
  const grants = new TranscriptAccessGrants(file);
  grants.allowRead("a", "b");
  grants.allowRead("a", "c");
  grants.allowRead("d", "b");
  grants.allowSearch("b");
  grants.allowSearch("e");

  grants.removeSession("b");
  assert.equal(grants.canRead("a", "b"), false, "the target is gone");
  assert.equal(grants.canRead("d", "b"), false);
  assert.equal(grants.canSearch("b"), false, "the caller is gone");
  assert.equal(grants.canRead("a", "c"), true, "unrelated grants stay");
  assert.equal(grants.canSearch("e"), true);

  grants.removeSession("a");
  const reloaded = new TranscriptAccessGrants(file);
  assert.equal(reloaded.canRead("a", "c"), false);
  assert.equal(reloaded.canSearch("e"), true);
  const stored = z.object({ grants: z.array(z.unknown()) }).parse(JSON.parse(fs.readFileSync(file, "utf8")));
  assert.deepEqual(stored.grants, [{ sessionId: "e", search: true, read: [] }]);
});

test("a damaged grants file grants nothing", () => {
  const file = grantsFile();
  fs.writeFileSync(file, '{"version":1,"grants":[{"sessionId":"a","search":"yes"');
  const grants = new TranscriptAccessGrants(file);
  assert.equal(grants.canSearch("a"), false);
  grants.allowSearch("a");
  assert.equal(new TranscriptAccessGrants(file).canSearch("a"), true);
});

test("subscribing asks every time, whatever the caller may already read", async () => {
  const { value, cards } = host(["once", "deny", "always"], [record("me", "helper")]);
  value.grants.allowRead("me", "other");
  value.grants.allowSearch("me");
  assert.equal(await allowSubscription(value, caller("me"), target("other")), true);
  assert.equal(await allowSubscription(value, caller("me"), target("other")), false, "denied the second time");
  assert.equal(await allowSubscription(value, caller("me"), target("helper")), false, "its own helper asks too, and only Allow counts");
  assert.equal(cards.length, 3);
  assert.equal(cards[0].always, undefined, "no Always allow on a subscription");
  assert.equal(await allowSubscription(value, caller("me"), target("me")), false, "never its own session");
});

/**
 * Opens the card the way a session does and returns what the app would see.
 * @param {TranscriptAccessRequest} request
 * @param {string} [sessionId]
 */
function openCard(request, sessionId = "asker") {
  /** @type {import("#server/protocol").ServerMessage[]} */
  const sent = [];
  /** @type {Parameters<typeof requestTranscriptAccess>[0]["pendingQuestions"]} */
  const pending = new Map();
  const choice = requestTranscriptAccess(
    { sessionId, pendingQuestions: pending, send: (message) => { sent.push(message); }, appendHistory: () => {} },
    request,
  );
  const card = sent.find((message) => message.type === "question");
  return { choice, card, pending };
}

test("the card offers Allow once, Always allow and Deny, and only those answers allow", async () => {
  const request = { summary: "Read it.", detail: "Session: b", always: "Always allow lets this chat read it." };
  for (const [answer, expected] of [["Allow once", "once"], ["Always allow", "always"], ["Deny", "deny"], ["Allow", "deny"], ["sure, go ahead", "deny"]]) {
    const { choice, card, pending } = openCard(request);
    assert.ok(card && card.type === "question");
    assert.ok(isTranscriptAccessQuestion(card.questionId));
    assert.equal(card.questions[0].header, "Transcript access");
    assert.deepEqual(card.questions[0].options.map((option) => option.label), ["Allow once", "Always allow", "Deny"]);
    pending.get(card.questionId)?.resolve({ [card.questions[0].question]: answer });
    assert.equal(await choice, expected, answer);
  }
});

test("a subscription card offers Allow and Deny only, and a cancelled card or a session with no ID denies", async () => {
  const request = { summary: "Follow it.", detail: "Session: b" };
  const allowed = openCard(request);
  assert.ok(allowed.card && allowed.card.type === "question");
  assert.deepEqual(allowed.card.questions[0].options.map((option) => option.label), ["Allow", "Deny"]);
  allowed.pending.get(allowed.card.questionId)?.resolve({ [allowed.card.questions[0].question]: "Always allow" });
  assert.equal(await allowed.choice, "deny", "Always allow is not a choice here");

  const cancelled = openCard(request);
  assert.ok(cancelled.card && cancelled.card.type === "question");
  cancelled.pending.get(cancelled.card.questionId)?.cancel?.();
  assert.equal(await cancelled.choice, "deny");

  const nameless = openCard(request, "");
  assert.equal(nameless.card, undefined, "no card without a session to show it in");
  assert.equal(await nameless.choice, "deny");
});
