const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate } = require("node:timers/promises");

const { AgentCallManager, RING_MS } = require("#server/agent-calls");
const { handleCallUserTool, setCallUserRuntime } = require("#server/call-user-tool");
const { voiceBriefing } = require("#server/voice-call-relay");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "socketagent-calls-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A manager with a scripted voice relay in place of Codex. */
function setup(name = "call") {
  /** @type {string[]} */
  const reports = [];
  /** @type {import("#server/protocol").CodexRealtimeEventServerMessage[]} */
  const events = [];
  /** @type {boolean[]} */
  const stopped = [];
  /** @type {string[]} */
  const told = [];
  const state = { rings: 0, closed: 0, connectError: "", lastWords: "" };
  /** @type {import("#server/voice-call-relay").VoiceCallHandlers | undefined} */
  let handlers;
  const stateFile = path.join(dir, `${name}.json`);
  const calls = new AgentCallManager({
    openRelay: async (_brief, value) => {
      handlers = value;
      return {
        connect: async () => { if (state.connectError) throw new Error(state.connectError); },
        tell: async (text) => { told.push(text); },
        type: async () => {},
        close: async () => {
          state.closed += 1;
          if (state.lastWords) value.onTranscript("user", state.lastWords);
        },
      };
    },
    describe: () => ({ agent: "Release helper", project: "socketagent", backend: "claude" }),
    report: (sessionId, text) => reports.push(`${sessionId}|${text}`),
    changed: () => {},
    sendEvent: (message) => events.push(message),
    ring: () => { state.rings += 1; },
    stopRinging: (_call, missed) => stopped.push(missed),
    stateFile,
  });
  const voice = () => {
    if (!handlers) throw new Error("The relay was not opened");
    return handlers;
  };
  const answer = (/** @type {string} */ callId, requestId = "phone-1") => calls.answer(callId, { requestId, sdp: "offer" });
  return { calls, reports, events, stopped, told, state, voice, answer, stateFile };
}

/** Lets the voice relay finish closing, after which the outcome is reported. */
const settled = () => setImmediate();

const request = { reason: "The build is ready", urgent: false };

test("a call runs from ringing to an outcome with summary and transcript", async () => {
  const { calls, reports, events, stopped, state, voice, answer, stateFile } = setup("full");
  const call = await calls.place("s1", request);
  assert.equal(calls.current?.state, "ringing");
  assert.equal(state.rings, 1);

  await answer(call.callId);
  assert.equal(calls.current?.state, "live");
  assert.deepEqual(stopped, [false]);
  voice().onEvent({ kind: "answer", sdp: "answer" });
  voice().onTranscript("assistant", "Should I publish it?");
  voice().onTranscript("user", "Yes, tonight.");
  await calls.type(call.callId, "at 9 pm");
  const typed = events.at(-1)?.event;
  assert.equal(typed?.kind === "transcript_done" && typed.text, "at 9 pm");
  assert.equal(events[0].callId, call.callId);
  assert.equal(events[0].requestId, "phone-1");

  state.lastWords = "Thanks, bye.";
  calls.hangup(call.callId);
  await settled();
  assert.equal(calls.current, null);
  assert.equal(state.closed, 1);
  assert.deepEqual(events.at(-1)?.event, { kind: "closed", reason: "completed" });
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^s1\|\[Call\] Your call with the user ended after/);
  assert.match(reports[0], /Voice agent: Should I publish it\?\nUser: Yes, tonight\.\nUser \(typed\): at 9 pm\nUser: Thanks, bye\./);
  assert.equal(fs.existsSync(stateFile), false);
});

test("a question waits for the calling agent's reply", async () => {
  const { calls, reports, voice, told, answer } = setup();
  const call = await calls.place("s1", request);
  await assert.rejects(calls.reply("s1", "hello"), /not answered yet/);
  await answer(call.callId);
  const spoken = voice().onQuestion("What version is it?");
  const questionId = /question_id=(\S+)/.exec(reports[0])?.[1];
  assert.ok(questionId);
  await assert.rejects(calls.reply("s2", "1.1.19", questionId), /no call open/);
  await calls.reply("s1", "Version 1.1.19", questionId);
  assert.equal(await spoken, "Version 1.1.19");

  await calls.reply("s1", "The upload finished");
  assert.match(told[0], /The upload finished/);
  calls.hangup(call.callId);
});

test("a late answer is spoken, and an open question is listed at the end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, reports, voice, told, answer } = setup();
  const call = await calls.place("s1", request);
  await answer(call.callId);
  const first = voice().onQuestion("How big is it?");
  t.mock.timers.tick(80_000);
  assert.match(await first, /still working/);
  await calls.reply("s1", "40 MB");
  assert.match(told[0], /How big is it\?.*40 MB/);

  const second = voice().onQuestion("And the changelog?");
  calls.hangup(call.callId);
  assert.equal(await second, "The call has ended.");
  await settled();
  assert.match(reports.at(-1) ?? "", /You did not answer these during the call:\n- And the changelog\?/);
});

test("decline, no answer and cancel each end the ringing in their own way", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, reports, stopped } = setup();
  calls.decline((await calls.place("s1", request)).callId);
  assert.match(reports[0], /declined/);

  await calls.place("s1", request);
  t.mock.timers.tick(RING_MS + 10_000);
  assert.match(reports[1], /did not answer/);
  assert.equal(calls.current, null);

  await calls.place("s1", request);
  assert.match(calls.cancel("s1"), /stopped ringing/);
  assert.equal(reports.length, 2);
  assert.deepEqual(stopped, [false, true, false]);
});

test("one call at a time, and the first phone to answer gets it", async () => {
  const { calls, answer } = setup();
  const both = await Promise.allSettled([calls.place("s1", request), calls.place("s2", request)]);
  assert.deepEqual(both.map((result) => result.status), ["fulfilled", "rejected"]);
  const callId = calls.current?.callId ?? "";
  await answer(callId);
  await assert.rejects(answer(callId, "phone-2"), /Another device/);
  // A phone that lost the race must not be able to decline the running call.
  calls.decline(callId);
  assert.equal(calls.current?.state, "live");
  calls.hangup(callId);
  await assert.rejects(answer(callId), /has ended/);
});

test("a voice session that can't start is reported as failed", async () => {
  const { calls, reports, state, answer } = setup();
  const call = await calls.place("s1", request);
  state.connectError = "usage limit reached";
  await assert.rejects(answer(call.callId), /usage limit/);
  await settled();
  assert.match(reports[0], /failed.*usage limit reached/);
  assert.equal(calls.current, null);
});

test("the voice agent's goodbye plays before the call ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, reports, voice, answer } = setup();
  await answer((await calls.place("s1", request)).callId);
  voice().onDone("Publish tonight.");
  assert.equal(calls.current?.state, "live");
  t.mock.timers.tick(4_000);
  await settled();
  assert.equal(calls.current, null);
  assert.match(reports[0], /Summary: Publish tonight\./);
});

test("a restart tells the session its call was cut off, once", async () => {
  const before = setup("restart");
  await before.answer((await before.calls.place("s1", request)).callId);
  before.voice().onTranscript("user", "Wait for me");
  const after = setup("restart");
  after.calls.recover();
  assert.match(after.reports[0], /restarted during your call[\s\S]*User: Wait for me/);
  after.calls.recover();
  assert.equal(after.reports.length, 1);
});

test("CallUser needs a reason and refuses a session that may not ring", async () => {
  const { calls, state } = setup();
  setCallUserRuntime({ calls, blockedReason: (id) => (id === "helper" ? "Ask your supervisor" : null) });
  const run = (/** @type {string} */ id, /** @type {import("#server/call-user-tool").CallUserToolArgs} */ args) =>
    handleCallUserTool({ getSessionId: () => id }, args);
  assert.equal((await run("s1", { action: "call" })).isError, true);
  assert.match((await run("helper", { action: "call", reason: "Hi" })).content[0].text, /Ask your supervisor/);
  assert.equal(state.rings, 0);
  assert.match((await run("s1", { action: "call", reason: "Hi" })).content[0].text, /ringing for up to 40 seconds/);
  assert.match((await run("s1", { action: "hangup" })).content[0].text, /stopped ringing/);
});

test("the briefing holds only what the agent gave", () => {
  const text = voiceBriefing({ agent: "Release helper", project: "", reason: "Build is ready", urgent: true });
  assert.match(text, /"Release helper"\./);
  assert.match(text, /urgent/);
  assert.doesNotMatch(text, /Background|undefined/);
});
