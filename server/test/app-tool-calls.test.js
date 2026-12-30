const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const tempDir = path.join(os.tmpdir(), `socketagent-app-tools-${crypto.randomUUID()}`);
process.env.SOCKET_AGENT_DATA_DIR = tempDir;
fs.mkdirSync(tempDir, { recursive: true });

const { AppToolCalls, recoverBackgroundAppTools, setAppToolReporter } = require("#server/app-tool-calls");

/** @typedef {import("#server/app-tool-handlers").McpMediaResult} Result */
/** @typedef {import("#server/protocol").HistoryEntry} HistoryEntry */

/** @type {{ sessionId: string, text: string }[]} */
let reports = [];
setAppToolReporter((sessionId, text) => { reports.push({ sessionId, text }); });

/** A session's call list, with what it sent to the app and saved to history. */
function session() {
  reports = [];
  /** @type {import("#server/protocol").ServerMessage[]} */
  const sent = [];
  /** @type {HistoryEntry[]} */
  const history = [];
  const calls = new AppToolCalls({
    sessionId: () => "s1",
    send: (message) => { sent.push(message); },
    appendHistory: (entry) => { history.push(entry); },
    changed: () => {},
  });
  return { calls, sent, history };
}

/** @returns {import("#server/app-tool-handlers").AppToolContext} */
function context() {
  return {
    getSessionId: () => "s1",
    send: () => {},
    getTtsEngine: () => "system",
    getKokoroVoice: () => "",
    getKokoroSpeed: () => 1,
  };
}

/** A tool that runs until the test finishes it. */
function slowTool() {
  /** @type {(result: Result) => void} */
  let finish = () => {};
  /** @type {AbortSignal | undefined} */
  let signal;
  return {
    /** @param {import("#server/app-tool-handlers").AppToolContext} ctx @returns {Promise<Result>} */
    handler: (ctx) => {
      signal = ctx.getAbortSignal?.();
      return new Promise((resolve) => { finish = resolve; });
    },
    /** @param {string} value */
    finish: (value) => finish({ content: [{ type: "text", text: value }] }),
    stopped: () => signal?.aborted === true,
  };
}

/** @param {Result} result */
const textOf = (result) => result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
/** @returns {Promise<void>} */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
/**
 * Waits for a moved call to finish, however busy the machine is.
 * @param {{backgroundCount: number}} calls
 */
async function finished(calls) {
  for (let tries = 0; calls.backgroundCount > 0 && tries < 250; tries++) await settled();
  await settled();
}
const claude = { _meta: { "claudecode/toolUseId": "t1" } };

test("a call that is left alone returns its result to the agent", async () => {
  const { calls, sent } = session();
  const tool = slowTool();
  const running = calls.run("Computers", { action: "run" }, claude, context(), tool.handler);
  tool.finish("done");
  assert.equal(textOf(await running), "done");
  assert.equal(calls.isNote("t1"), false);
  assert.equal(calls.background("t1"), false, "it already finished");
  assert.deepEqual(sent, []);
  assert.deepEqual(reports, []);
});

test("a moved call frees the agent, then finishes its card and reports the result", async () => {
  const { calls, sent, history } = session();
  const tool = slowTool();
  const running = calls.run("Computers", { action: "run", command: "sleep 60" }, claude, context(), tool.handler);
  assert.equal(calls.background("t1"), true);
  assert.match(textOf(await running), /still running/);
  assert.equal(calls.isNote("t1"), true, "the agent's first result is only the note");
  assert.deepEqual(calls.backgroundTasks.map((task) => [task.taskId, task.description]), [["t1", "Computers: sleep 60"]]);
  assert.equal(tool.stopped(), false);

  tool.finish("PINEAPPLE");
  await finished(calls);
  assert.equal(calls.backgroundCount, 0);
  const card = { toolUseId: "t1", backgroundPending: false };
  assert.partialDeepStrictEqual(sent, [{ type: "tool_result", output: "PINEAPPLE", ...card }]);
  assert.partialDeepStrictEqual(history, [{ role: "tool_result", toolOutput: "PINEAPPLE", ...card }]);
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /^\[Monitor: Computers call\]\n<socketagent_tool_result tool="Computers">[^]*sleep 60[^]*PINEAPPLE/);
});

test("the result waits for the note, so the card cannot stay open", async () => {
  const { calls, sent } = session();
  const tool = slowTool();
  const running = calls.run("Computers", {}, claude, context(), tool.handler);
  calls.background("t1");
  tool.finish("fast");
  await running;
  await settled();
  assert.equal(sent.length, 0);
  calls.isNote("t1");
  await finished(calls);
  assert.equal(sent.length, 1);
});

test("an image in a late result reaches the card, and the agent gets its path", async () => {
  const { calls, sent } = session();
  const running = calls.run("BrowserSession", {}, claude, context(), async () => {
    await settled();
    return { content: [{ type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" }] };
  });
  calls.background("t1");
  await running;
  calls.isNote("t1");
  await finished(calls);
  const image = sent.find((message) => message.type === "tool_image");
  assert.ok(image?.type === "tool_image" && image.filePath && fs.existsSync(image.filePath));
  assert.ok(reports[0].text.includes(image.filePath));
});

test("without a card ID the call is found by its tool and input", async () => {
  const { calls } = session();
  const tool = slowTool();
  void calls.run("Computers", { action: "run", command: "a" }, {}, context(), tool.handler);
  void calls.run("Computers", { action: "run", command: "b" }, {}, context(), tool.handler);
  const card = (/** @type {string} */ command) => ({ tool: "Computers", input: { action: "run", command, toolSummary: "Run it" } });
  assert.equal(calls.background("g1", { tool: "BrowserSession", input: {} }), false);
  assert.equal(calls.background("g1", card("b")), true);
  assert.equal(calls.background("g2", card("b")), false, "that call is taken");
  assert.deepEqual(calls.backgroundTasks.map((task) => task.description), ["Computers: b"]);
  calls.stopAll();
});

test("an interrupted turn ends its call but not one in the background", async () => {
  for (const moved of [false, true]) {
    const { calls } = session();
    const tool = slowTool();
    const request = new AbortController();
    void calls.run("Computers", {}, { ...claude, signal: request.signal }, context(), tool.handler);
    if (moved) calls.background("t1");
    request.abort();
    assert.equal(tool.stopped(), !moved);
    calls.stopAll();
  }
});

test("stopping one call tells the agent, stopping the session does not", async () => {
  for (const all of [false, true]) {
    const { calls, sent } = session();
    const tool = slowTool();
    void calls.run("Computers", {}, claude, context(), tool.handler);
    calls.background("t1");
    if (all) calls.stopAll();
    else assert.equal(calls.stop("t1"), true);
    assert.equal(tool.stopped(), true);
    assert.partialDeepStrictEqual(sent, [{ type: "tool_result", output: "(stopped)" }]);
    tool.finish("too late");
    await settled();
    assert.equal(sent.length, 1);
    assert.equal(reports.length, all ? 0 : 1);
  }
});

test("after a restart the card is settled and the agent is told, once", async () => {
  const { calls } = session();
  void calls.run("Computers", { action: "run" }, claude, context(), slowTool().handler);
  calls.background("t1");
  /** @type {HistoryEntry[]} */
  const history = [];
  /** @param {string} _sessionId @param {HistoryEntry} entry */
  const append = (_sessionId, entry) => { history.push(entry); };
  recoverBackgroundAppTools(append);
  assert.partialDeepStrictEqual(history, [{ role: "tool_result", toolUseId: "t1" }]);
  assert.match(reports[0].text, /restarted[^]*Check the actual state/);
  recoverBackgroundAppTools(append);
  assert.equal(history.length, 1);
});
