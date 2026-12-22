const assert = require("node:assert/strict");
const test = require("node:test");

const { buildSessionHandoffContext } = require("../dist/session-handoff.js");

/** @type {import("../dist/protocol.js").SessionInfo} */
const session = {
  id: "s1", title: "Chat", cwd: "/work", createdAt: "2026-12-20T10:00:00.000Z", lastActive: "2026-12-21T10:00:00.000Z",
  messagePreview: "", turnCount: 1, running: false, backend: "codex",
};

/**
 * @param {import("../dist/protocol.js").HistoryEntry["role"]} role
 * @param {string} content
 * @param {Partial<import("../dist/protocol.js").HistoryEntry>} [extra]
 * @returns {import("../dist/protocol.js").HistoryEntry}
 */
const entry = (role, content, extra = {}) => ({ role, content, timestamp: "2026-12-21T10:00:00.000Z", ...extra });

test("keeps what was said and done, and drops what the user never said or what repeats", () => {
  const command = "exec > >(tee -a '/tmp/socketagent-bash/t1.log') 2>&1; npm test | { tee -a /tmp/socketagent-bash/t1.log || true; } | tail -3";
  const text = buildSessionHandoffContext(session, [
    entry("user", "Fix the login bug", { timestamp: "2026-12-20T09:00:00.000Z" }),
    entry("assistant", "Weighing two fixes", { thinking: true }),
    entry("tool_call", "", { toolName: "Bash", toolInput: { command } }),
    entry("task_state", command),
    entry("notification", command),
    entry("tool_result", "", { toolOutput: "3 passed" }),
    entry("assistant", "A helper's own step", { parentToolUseId: "toolu_1" }),
    entry("question", "", { questions: [{ question: "Ship it?", options: [] }], answered: true, answers: { "Ship it?": "Yes" } }),
    entry("assistant", "Fixed and tested."),
    entry("prompt_suggestion", "now deploy it"),
  ], [{ subject: "Old chore", status: "completed" }, { subject: "Write the release note", status: "pending" }]);

  assert.match(text, /from a Codex session/);
  assert.match(text, /- \[pending\] Write the release note/);
  assert.doesNotMatch(text, /Old chore/);
  assert.match(text, /--- 2026-12-20 ---\n\nUser: Fix the login bug\n\n--- 2026-12-21 ---/);
  assert.match(text, /Tool Bash: npm test \| tail -3\n\nResult: 3 passed/);
  assert.equal(text.split("npm test").length - 1, 1, "the command appears once");
  assert.match(text, /Question: Ship it\?\nUser's answer: Yes/);
  assert.doesNotMatch(text, /now deploy it|Weighing two fixes|helper's own step/);
});

test("past the detailed part, older history is the conversation alone, and the whole stays in budget", () => {
  /** @type {import("../dist/protocol.js").HistoryEntry[]} */
  const history = [];
  for (let turn = 0; turn < 400; turn++) {
    history.push(entry("user", `prompt ${turn}`));
    history.push(entry("tool_call", "", { toolName: "Read", toolInput: { file_path: `/work/file${turn}.ts` } }));
    history.push(entry("tool_result", "", { toolOutput: `contents ${turn} `.repeat(200) }));
    history.push(entry("assistant", `reply ${turn}`));
  }
  const text = buildSessionHandoffContext(session, history, []);

  assert.ok(text.length <= 120 * 1024, `${text.length} characters`);
  assert.match(text, /file399\.ts/);
  assert.match(text, /User: prompt 0\n/, "the oldest prompt is still there");
  assert.doesNotMatch(text, /file0\.ts/, "its tool call is not");
});

test("saved memory comes before the transcript", () => {
  const text = buildSessionHandoffContext(session, [entry("user", "carry on")], [], ["- [constraint] [pinned] never push"]);

  assert.match(text, /Saved memory for this chat:\n- \[constraint\] \[pinned\] never push\n\nRecent transcript/);
});
