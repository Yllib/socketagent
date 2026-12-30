const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

process.env.SOCKETAGENT_SESSION_STORE_FLUSH_MS = "60000";
const dataDir = require("./test-data-dir");
const {parseStoredSessions} = require("#server/session-schema");
const {
  flushSessionStore,
  getSession,
  saveSession,
  listSessions,
  updateSessionActivity,
  updateSessionAgentSettings,
  updateSessionContextUsage,
} = require("#server/session-store");

test("coalesces hot session metadata while keeping memory immediately current", () => {
  const sessionId = "coalesced-session-metadata";
  const storeFile = path.join(dataDir, "sessions.json");
  saveSession({
    id: sessionId,
    title: "Metadata test",
    cwd: process.cwd(),
    createdAt: "2026-08-25T10:00:00.000Z",
    lastActive: "2026-08-25T10:00:00.000Z",
    messagePreview: "before",
  });

  updateSessionActivity(sessionId, "first update");
  updateSessionActivity(sessionId, "latest update");
  updateSessionContextUsage(sessionId, { used: 42 });

  const durableBeforeFlush = parseStoredSessions(JSON.parse(fs.readFileSync(storeFile, "utf8")))[0];
  assert.equal(durableBeforeFlush.messagePreview, "before");
  assert.equal(getSession(sessionId).messagePreview, "latest update");
  assert.deepEqual(getSession(sessionId).lastContextUsage, { used: 42 });

  flushSessionStore();
  const durableAfterFlush = parseStoredSessions(JSON.parse(fs.readFileSync(storeFile, "utf8")))[0];
  assert.equal(durableAfterFlush.messagePreview, "latest update");
  assert.deepEqual(durableAfterFlush.lastContextUsage, { used: 42 });
});

test("putting a chat's saved settings back does not rewrite the store", () => {
  const sessionId = "restored-settings";
  const storeFile = path.join(dataDir, "sessions.json");
  saveSession({
    id: sessionId,
    title: "Settings test",
    cwd: process.cwd(),
    createdAt: "2026-08-25T10:00:00.000Z",
    lastActive: "2026-08-25T10:00:00.000Z",
    messagePreview: "",
    model: "answered-with",
    agentSettings: { model: "picked", effort: "high", disallowedTools: ["Bash"] },
  });
  const written = fs.statSync(storeFile).ino;

  updateSessionAgentSettings(sessionId, { model: "picked" });
  updateSessionAgentSettings(sessionId, { effort: "high" });
  updateSessionAgentSettings(sessionId, { disallowedTools: ["Bash"] });
  updateSessionAgentSettings(sessionId, { systemPrompt: undefined });
  assert.equal(fs.statSync(storeFile).ino, written);
  assert.equal(getSession(sessionId).model, "answered-with");

  updateSessionAgentSettings(sessionId, { model: "other" });
  const stored = parseStoredSessions(JSON.parse(fs.readFileSync(storeFile, "utf8")))
    .find((session) => session.id === sessionId);
  assert.deepEqual(stored.agentSettings, { model: "other", effort: "high", disallowedTools: ["Bash"] });
  assert.equal(stored.model, undefined);
});

test("changing a returned chat does not change the store until it is saved", () => {
  const session = getSession("restored-settings");
  session.title = "changed";
  session.agentSettings.disallowedTools.push("Read");
  const listed = listSessions().find((entry) => entry.id === session.id);
  listed.agentSettings.disallowedTools.push("Write");
  assert.equal(getSession(session.id).title, "Settings test");
  assert.deepEqual(getSession(session.id).agentSettings.disallowedTools, ["Bash"]);

  saveSession(session);
  session.agentSettings.disallowedTools.push("Edit");
  assert.deepEqual(getSession(session.id).agentSettings.disallowedTools, ["Bash", "Read"]);
});
