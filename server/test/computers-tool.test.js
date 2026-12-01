const assert = require("node:assert/strict");
const test = require("node:test");
const { isLocalSessionsAction, localSessionsAction } = require("#server/computers-tool");

/**
 * A host for this computer's sessions that records each message it is given.
 * @param {"queued" | "started"} delivery
 */
function host(delivery = "queued") {
  /** @type {{ sessionId: string, prompt: string, from: string }[]} */
  const sent = [];
  /** @type {import("#server/computers-tool").LocalSessionsHost} */
  const value = {
    sessionId: "s-infra",
    title: "Infrastructure",
    listSessions: (limit) => [{ id: "s-wake", title: "Wakespeed", running: true, limit }],
    readTranscript: () => ({ entries: [] }),
    searchTranscripts: async () => [],
    messageSession: async (sessionId, prompt, from) => {
      sent.push({ sessionId, prompt, from });
      return { sessionId, delivery };
    },
  };
  return { value, sent };
}

test("only session actions fall back to this computer when computer is left out", () => {
  assert.deepEqual(
    ["list", "run", "sessions", "transcript", "search", "message", "request_access"].filter(isLocalSessionsAction),
    ["sessions", "transcript", "search", "message"],
  );
});

test("message reaches a session on this computer, names the sending chat and says how it was delivered", async () => {
  const running = host("queued");
  const queued = await localSessionsAction({ action: "message", session_id: "s-wake", prompt: " DNS findings " }, running.value);
  assert.match(String(queued), /^Queued for session s-wake\./);
  assert.equal(running.sent.length, 1);
  const [message] = running.sent;
  assert.equal(message.sessionId, "s-wake");
  assert.equal(message.from, 'the agent in "Infrastructure" (session s-infra) on this computer');
  assert.equal(message.prompt, "DNS findings\n\nTo answer, use Computers action=message session_id=s-infra.");

  const idle = host("started");
  const started = await localSessionsAction({ action: "message", session_id: "s-wake", prompt: "hi" }, idle.value);
  assert.match(String(started), /was idle and started a new turn/);
});

test("message refuses this chat's own session and missing fields before sending anything", async () => {
  const { value, sent } = host();
  await assert.rejects(localSessionsAction({ action: "message", session_id: "s-infra", prompt: "hi" }, value), /own session/);
  await assert.rejects(localSessionsAction({ action: "message", prompt: "hi" }, value), /requires session_id/);
  await assert.rejects(localSessionsAction({ action: "message", session_id: "s-wake", prompt: "  " }, value), /requires prompt/);
  assert.equal(sent.length, 0);
});

test("sessions lists this computer's sessions with a capped limit", async () => {
  const { value } = host();
  assert.deepEqual(await localSessionsAction({ action: "sessions", limit: 500 }, value),
    { sessions: [{ id: "s-wake", title: "Wakespeed", running: true, limit: 200 }] });
});
