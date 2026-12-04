const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
require("./test-data-dir");
const { ClaudeSession } = require("#server/claude-session");
const { hasPersistedPrompt } = require("#server/session-store");

// A resumed chat learns its ID from init, a second or so into the run. A
// message injected in that window used to skip history, so the app never got
// prompt_received and kept it at the head of its outbox for good.
test("a message injected before init is saved under the resumed chat", async () => {
  const value = new ClaudeSession({ readyState: 1, send() {} }, process.cwd(), []);
  const resumeId = `resumed-${crypto.randomUUID()}`;
  value.send = () => {};
  Object.assign(value, {
    _resumeSessionId: resumeId,
    _isRunning: true,
    activeQuery: { streamInput: async () => {} },
  });
  assert.equal(value.sessionId, null);

  await value.injectMessage("Answers from the board", "now", "board_1");
  assert.ok(hasPersistedPrompt(resumeId, "board_1"));
});
