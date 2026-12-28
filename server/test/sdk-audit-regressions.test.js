const { isRecord } = require("#server/value-guards");
const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
require("./test-data-dir");
const { ClaudeSession } = require("#server/claude-session");
const { CodexSession } = require("#server/codex-session");
const { CodexAppServerClient } = require("#server/codex-app-server-client");
const { claudeTotalUsage } = require("#server/claude-usage");
const { getHistory, positionSessionMessage } = require("#server/session-store");

/**
 * @template {ClaudeSession | CodexSession} T
 * @param {new (...args: ConstructorParameters<typeof ClaudeSession>) => T} Type
 */
function session(Type) {
  /** @type {import("#server/protocol").ServerMessage[]} */
  const sent = [];
  const value = new Type({ readyState: 1, send() {} }, process.cwd(), []);
  value.sessionId = `audit-${crypto.randomUUID()}`;
  if (value instanceof CodexSession) value.threadId = value.sessionId;
  value.send = (/** @type {import("#server/protocol").ServerMessage} */ message) => sent.push(positionSessionMessage(value.getSessionId(), message));
  return { value, sent };
}
/** @returns {Promise<void>} */
const tick = () => new Promise(resolve => setImmediate(resolve));

test("Claude streamed blocks sharing an API id retain separate durable cards", () => {
  const { value, sent } = session(ClaudeSession);
  const event = (/** @type {Record<string, unknown>} */ data) => ({ type: "stream_event", parent_tool_use_id: null, uuid: crypto.randomUUID(), event: data });
  value._streamKey(event({ type: "message_start", message: { id: "api-1" } }));
  for (const [index, text] of ["First paragraph", "Second paragraph"].entries()) {
    value._streamKey(event({ type: "content_block_start", index, content_block: { type: "text" } }));
    const streamId = value._appendLiveStream(value._streamingText, event({ type: "content_block_delta", index, delta: { type: "text_delta" } }), text);
    value.send({ type: "text", content: text, streamId, snapshot: true, sessionId: value.sessionId });
    const raw = { type: "assistant", uuid: `block-${index}`, parent_tool_use_id: null, message: { id: "api-1", content: [{ type: "text", text }] } };
    value._publishCompletedClaudeBlocks(raw);
    value._publishCompletedClaudeBlocks(raw); // duplicate delivery is idempotent
    assert.equal(sent.at(-1).streamId, streamId);
  }
  const history = getHistory(value.sessionId).filter(entry => entry.role === "assistant");
  assert.deepEqual(history.map(entry => entry.content), ["First paragraph", "Second paragraph"]);
  assert.notEqual(history[0].entryId, history[1].entryId);
  assert.equal(value._streamingText.size, 0);
});

test("Claude nonstreamed and multiblock snapshots do not collapse sibling blocks", () => {
  const { value } = session(ClaudeSession);
  for (const uuid of ["first", "second"]) value._publishCompletedClaudeBlocks({
    type: "assistant", uuid, message: { id: "shared", content: [{ type: "thinking", thinking: "Thinking" }, { type: "text", text: uuid }] },
  });
  assert.equal(getHistory(value.sessionId).filter(entry => entry.role === "assistant").length, 4);
});

test("Claude preserves hidden-thinking timing without merging it into text", () => {
  const { value, sent } = session(ClaudeSession);
  value._thinkingProgress = { startedAtMs: Date.now() - 1000, estimatedTokens: 12 };
  value._publishCompletedClaudeBlocks({ type: "assistant", uuid: "hidden", message: { id: "hidden-api", content: [{ type: "text", text: "Answer" }] } });
  assert.ok(sent.some(message => message.type === "thinking" && message.thinkingTokens === 12 && message.thinkingDurationMs >= 1000));
  assert.equal(value._thinkingProgress, null);
  assert.equal(getHistory(value.sessionId).filter(entry => entry.role === "assistant").length, 2);
});

test("Claude usage reads snake-case fallback and cumulative whole-tree model totals", () => {
  const result = { usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5 }, total_cost_usd: 0.25, modelUsage: {} };
  assert.deepEqual(claudeTotalUsage(result), { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, cacheCreateTokens: 5, costUsd: 0.25 });
  result.modelUsage = { main: { inputTokens: 20, outputTokens: 4 }, child: { inputTokens: 10, outputTokens: 2 } };
  assert.equal(claudeTotalUsage(result).inputTokens, 30);
  assert.equal(claudeTotalUsage(result).outputTokens, 6);
  assert.equal(claudeTotalUsage(result).inputTokens, 30); // reading another result does not add totals again
});

test("Claude callbacks require explicit approval, even for SDK asks in bypass mode", async () => {
  for (const mode of ["default", "plan", "bypassPermissions"]) {
    const { value, sent } = session(ClaudeSession);
    value._permissionMode = mode;
    const waiting = value._requestClaudeToolApproval("Write", { file_path: "/tmp/example" });
    await tick();
    const question = sent.find(message => message.type === "question");
    assert.ok(question);
    value.resolveQuestion(question.questionId, { [question.questions[0].question]: "Decline" });
    assert.equal((await waiting).behavior, "deny");
  }
});

test("Claude cancellation resolves and persists questions, including session abort", async () => {
  const { value, sent } = session(ClaudeSession);
  const controller = new AbortController();
  const waiting = value._requestClaudeToolApproval("Write", {}, controller.signal);
  controller.abort();
  assert.equal((await waiting).behavior, "deny");
  assert.equal(value.pendingQuestions.size, 0);
  assert.ok(sent.some(message => message.type === "question_answered"));
  const again = value._requestClaudeToolApproval("Read", {});
  await value.abort();
  assert.equal((await again).behavior, "deny");
  assert.equal(value.pendingQuestions.size, 0);
  assert.ok(getHistory(value.sessionId).filter(entry => entry.role === "question").every(entry => entry.answered));
});

test("Claude form answers bind question text to typed schema properties", async () => {
  const { value, sent } = session(ClaudeSession);
  const waiting = value._handleClaudeElicitation({ serverName: "test", mode: "form", message: "Details", requestedSchema: {
    type: "object", properties: { count: { type: "integer", description: "How many?", minimum: 1 }, enabled: { type: "boolean" } }, required: ["count", "enabled"],
  } });
  const question = sent.find(message => message.type === "question");
  value.resolveQuestion(question.questionId, { [question.questions[0].question]: "7", [question.questions[1].question]: "No" });
  assert.deepEqual(await waiting, { action: "accept", content: { count: 7, enabled: false } });
});

test("Claude rejects invalid or missing required form answers and cancels URL waits", async () => {
  const { value, sent } = session(ClaudeSession);
  for (const answer of ["1.5", ""]) {
    const waiting = value._handleClaudeElicitation({ serverName: "test", mode: "form", requestedSchema: {
      type: "object", properties: { count: { type: "integer" } }, required: ["count"],
    } });
    const question = sent.filter(message => message.type === "question").at(-1);
    value.resolveQuestion(question.questionId, { [question.questions[0].question]: answer });
    assert.equal((await waiting).action, "decline");
  }
  const controller = new AbortController();
  const waiting = value._handleClaudeElicitation({ serverName: "test", mode: "url", url: "https://example.com", message: "Sign in" }, controller.signal);
  controller.abort();
  assert.equal((await waiting).action, "cancel");
});

test("Codex accepts string request ids and returns integer protocol errors", () => {
  const client = new CodexAppServerClient({ cwd: process.cwd() });
  /** @type {Parameters<CodexAppServerClient["writeResponse"]>[0][]} */
  const responses = [];
  client.writeResponse = response => responses.push(response);
  client.handleStdout(JSON.stringify({ id: "future-1", method: "future/request", params: {} }) + "\n");
  assert.equal(responses[0].id, "future-1");
  assert.ok(isRecord(responses[0].error));
  assert.equal(responses[0].error.code, -32601);
  client.on("serverRequest", (
    /** @type {Parameters<CodexSession["handleAppServerRequest"]>[0]} */ request,
    /** @type {import("#server/codex-app-server-client").CodexAppServerRequestResponder} */ respond,
  ) => { respond({ result: { accepted: request.id } }); });
  client.handleStdout(JSON.stringify({ id: "input-1", method: "item/tool/requestUserInput", params: {} }) + "\n");
  assert.deepEqual(responses[1], { id: "input-1", result: { accepted: "input-1" } });
});

test("Codex restrictive approval waits for an answer and resolves cancellation", async () => {
  const { value, sent } = session(CodexSession);
  value._permissionMode = "default";
  /** @type {Parameters<import("#server/codex-app-server-client").CodexAppServerRequestResponder>[0] | undefined} */
  let result;
  const waiting = value.handleAppServerRequest({ id: "approval", method: "item/commandExecution/requestApproval", params: { command: "example" } }, response => { result = response; });
  await tick();
  assert.equal(result, undefined);
  const question = sent.find(message => message.type === "question");
  value.resolveQuestion(question.questionId, { [question.questions[0].question]: "Approve" });
  await waiting;
  assert.deepEqual(result, { result: { decision: "accept" } });
  const cancelled = value.handleAppServerRequest({ id: "cancelled", method: "item/commandExecution/requestApproval", params: { command: "example" } }, response => { result = response; });
  await tick();
  value.resolveAppServerRequest("cancelled");
  await cancelled;
  assert.deepEqual(result, { result: { decision: "decline" } });
  assert.equal(value.pendingQuestions.size, 0);
});

test("Codex structured write paths reach policy checks and unknown paths fail closed", async () => {
  const { value } = session(CodexSession);
  /** @type {unknown[]} */
  const checked = [];
  value._plugins = [{ canUseToolInterceptor: async (name, input) => { checked.push(input.file_path); return { behavior: "deny" }; } }];
  assert.equal(await value.canApprovePermissionRequest({ fileSystem: { entries: [{ access: "write", path: { type: "path", path: "/protected/file" } }] } }), false);
  assert.deepEqual(checked, ["/protected/file"]);
  assert.equal(await value.canApprovePermissionRequest({ fileSystem: { entries: [{ access: "write", path: { type: "special", value: { kind: "root" } } }] } }), false);
});

test("Codex failed completion preserves the backend error and does not emit success", async () => {
  const { value, sent } = session(CodexSession);
  /** @type {unknown} */
  let rejected;
  value.appServerTurnSettler = { resolve() { assert.fail("failed turn resolved"); }, reject(error) { rejected = error; } };
  value.handleAppServerNotification("turn/completed", { threadId: value.threadId, turn: { id: "failed", status: "failed", error: { message: "Backend failure" } } });
  assert.ok(rejected instanceof Error);
  assert.match(rejected.message, /Backend failure/);
  assert.ok(sent.some(message => message.type === "error" && message.message.includes("Backend failure")));
  assert.equal(sent.some(message => message.type === "result"), false);
  assert.equal(value._isRunning, false);
});

test("Codex root completion leaves background requests to their resolved events", () => {
  const { value } = session(CodexSession);
  value.pendingQuestions.set("child-question", { questionId: "child-question", resolve() { assert.fail("background question cancelled by root completion"); } });
  value.handleAppServerNotification("turn/completed", { threadId: value.threadId, turn: { id: "root", status: "completed" } });
  assert.equal(value.pendingQuestions.size, 1);
  value.cancelPendingAppServerTurnCompletion();
});

test("Codex interrupted outcomes stay distinct from success", async () => {
  const { value, sent } = session(CodexSession);
  value.handleAppServerNotification("turn/completed", { threadId: value.threadId, turn: { id: "stopped", status: "interrupted" } });
  await new Promise(resolve => setTimeout(resolve, 650));
  const result = sent.find(message => message.type === "result");
  assert.equal(result.resultSubtype, "interrupted");
  assert.equal(result.stopReason, "interrupted");
});

test("Codex compaction waits after acknowledgement and cleans up listeners", async () => {
  const client = new CodexAppServerClient({ cwd: process.cwd() });
  client.compactThread = async () => ({});
  let finished = false;
  const waiting = client.compactThreadAndWait("thread", 1000).then(() => { finished = true; });
  await tick();
  assert.equal(finished, false);
  client.emit("notification", { method: "item/completed", params: { threadId: "other", item: { type: "contextCompaction" } } });
  assert.equal(finished, false);
  client.emit("notification", { method: "item/completed", params: { threadId: "thread", item: { type: "contextCompaction" } } });
  await waiting;
  assert.equal(client.listenerCount("notification"), 0);
});

test("Codex compaction rejects failure, process exit, and timeout", async () => {
  for (const cause of ["failure", "exit", "timeout"]) {
    const client = new CodexAppServerClient({ cwd: process.cwd() });
    client.compactThread = async () => ({});
    const waiting = client.compactThreadAndWait("thread", 20);
    if (cause === "failure") client.emit("notification", { method: "turn/completed", params: { threadId: "thread", turn: { status: "failed", error: { message: "Failed compact" } } } });
    if (cause === "exit") client.emit("exit", 1);
    await assert.rejects(waiting);
    assert.equal(client.listenerCount("notification"), 0);
  }
});

test("Codex compaction keeps its process until the enclosing turn completes", async () => {
  const client = new CodexAppServerClient({ cwd: process.cwd() });
  client.compactThread = async () => ({});
  let finished = false;
  const waiting = client.compactThreadAndWait("thread", 1000).then(() => { finished = true; });
  client.emit("notification", { method: "turn/started", params: { threadId: "thread", turn: { id: "compact-turn" } } });
  client.emit("notification", { method: "item/completed", params: { threadId: "thread", item: { type: "contextCompaction" } } });
  await tick();
  assert.equal(finished, false);
  client.emit("notification", { method: "turn/completed", params: { threadId: "thread", turn: { id: "compact-turn", status: "completed" } } });
  await waiting;
  assert.equal(finished, true);
});

test("Codex manual compaction does not emit an old assistant response as a new result", () => {
  const { value, sent } = session(CodexSession);
  value._manualCompactionPending = true;
  value.handleAppServerNotification("turn/started", { threadId: value.threadId, turn: { id: "compact" } });
  value.handleAppServerNotification("turn/completed", { threadId: value.threadId, turn: { id: "compact", status: "completed" } });
  assert.equal(value.pendingAppServerTurnCompletion, null);
  assert.equal(sent.some(message => message.type === "result"), false);
});

test("Claude retires warm queries before applying changed query-only settings", async () => {
  const { value } = session(ClaudeSession);
  let closed = 0;
  value.activeQuery = { close() { closed++; } };
  value.activeInputQueue = { close() {} };
  value._queryConsumer = Promise.resolve();
  value.setDisallowedTools(["Bash"]);
  assert.equal(value._querySettingsDirty, true);
  await value._retireStaleProcess();
  assert.equal(closed, 1);
  assert.equal(value.activeQuery, null);
});

/** A Claude session sitting idle whose process takes a moment to exit once closed, as the real one does. */
function idleClaude() {
  const { value } = session(ClaudeSession);
  let closed = false;
  let exited = false;
  let poolRemovals = 0;
  value.onClose = () => { poolRemovals++; };
  value.activeQuery = { close() { closed = true; } };
  value.activeInputQueue = { close() {}, push() { throw new Error("prompt went to the closing process"); } };
  const exit = () => {
    exited = true;
    value.activeQuery = null;
    value.activeInputQueue = null;
    if (!value._replacingProcess) value.onClose();
  };
  value._queryConsumer = new Promise(resolve => setTimeout(() => { exit(); resolve(); }, 30));
  value._isWarmIdle = true;
  return { value, state: () => ({ closed, exited, poolRemovals }) };
}

test("a prompt sent while an idle Claude process is closing waits for a fresh one", async () => {
  const { value, state } = idleClaude();
  value.closeWarmIdle();
  const waiting = value._retireStaleProcess();
  // The chat reads as running, so a second message is injected instead of starting its own run.
  assert.equal(value.isRunning, true);
  await value.injectMessage("second message", "now");
  await waiting;
  assert.deepEqual(state(), { closed: true, exited: true, poolRemovals: 0 });
  assert.equal(value.activeQuery, null);
  assert.equal(value._idleProcessClosing, false);
  assert.deepEqual(value._takePendingBoundaryContext().map(entry => entry.text), ["second message"]);
});

test("an idle Claude process that is not closing keeps taking prompts", async () => {
  const { value, state } = idleClaude();
  await value._retireStaleProcess();
  assert.equal(state().closed, false);
  assert.notEqual(value.activeQuery, null);
});

test("Stop while waiting for a closing Claude process cancels the prompt", async () => {
  const { value } = idleClaude();
  value.closeWarmIdle();
  const waiting = value._retireStaleProcess();
  value._stopRequested = true;
  await assert.rejects(waiting, /aborted/);
});

test("Codex refuses to claim live permission changes before the turn stops", async () => {
  const { value, sent } = session(CodexSession);
  value._isRunning = true;
  const previous = value.permissionMode;
  await assert.rejects(value.setPermissionMode("plan"), /Stop the current Codex run/);
  assert.equal(value.permissionMode, previous);
  assert.equal(sent.at(-1).permissionMode, previous);
});
