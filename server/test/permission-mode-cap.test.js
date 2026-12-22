const assert = require("node:assert/strict");
const test = require("node:test");

const {
  PERMISSION_MODES, backendHasPermissionMode, capAgentStartMode, isMorePermissive, permissionModeOn,
  startPermissionMode,
} = require("#server/permission-mode-cap");

/** @typedef {import("#server/protocol").Backend} Backend */

/**
 * @param {string | null | undefined} callerMode
 * @param {Backend | undefined} backend
 * @param {string} [requested]
 */
const mode = (callerMode, backend, requested) => startPermissionMode({ callerMode, backend, requested });

test("the modes run from plan to super yolo, and each backend has its own subset", () => {
  assert.deepEqual([...PERMISSION_MODES], ["plan", "default", "acceptEdits", "auto", "bypassPermissions", "superYolo"]);
  for (const [index, lower] of PERMISSION_MODES.entries()) {
    assert.equal(isMorePermissive(lower, lower), false);
    for (const higher of PERMISSION_MODES.slice(index + 1)) {
      assert.equal(isMorePermissive(higher, lower), true, `${higher} over ${lower}`);
      assert.equal(isMorePermissive(lower, higher), false, `${lower} under ${higher}`);
    }
  }
  assert.equal(backendHasPermissionMode("claude", "auto"), true);
  assert.equal(backendHasPermissionMode("gemini", "auto"), false);
  assert.equal(backendHasPermissionMode("gemini", "acceptEdits"), true);
  assert.equal(backendHasPermissionMode("codex", "acceptEdits"), false);
  assert.equal(backendHasPermissionMode("codex", "dontAsk"), false);
});

test("a mode above the caller's is refused, naming the caller's mode and the highest it may use", () => {
  assert.throws(() => mode("default", "claude", "bypassPermissions"),
    /Your session is in default mode\. A session you start may use default at most, not bypassPermissions\./);
  assert.throws(() => mode("bypassPermissions", "codex", "superYolo"),
    /in bypassPermissions mode\. A session you start may use bypassPermissions at most, not superYolo\./);
  assert.throws(() => mode("acceptEdits", "claude", "auto"), /may use acceptEdits at most, not auto/);
  // The highest mode is one the new session's backend has.
  assert.throws(() => mode("auto", "codex", "bypassPermissions"), /may use default at most, not bypassPermissions/);
  assert.throws(() => mode("plan", "gemini", "default"), /may use plan at most, not default/);
});

test("the caller's own mode and every lower one are allowed as asked", () => {
  for (const [index, caller] of PERMISSION_MODES.entries()) {
    for (const requested of PERMISSION_MODES.slice(0, index + 1)) {
      assert.equal(mode(caller, "claude", requested), requested, `${caller} starts ${requested}`);
    }
  }
  assert.equal(mode("superYolo", "codex", "superYolo"), "superYolo");
  assert.equal(mode("bypassPermissions", "gemini", " acceptEdits "), "acceptEdits");
});

test("with no mode asked for, the backend's default stands when it is within the cap", () => {
  assert.equal(mode("bypassPermissions", "claude"), undefined);
  assert.equal(mode("superYolo", "codex"), undefined);
  assert.equal(mode("default", "gemini"), undefined, "Gemini starts in default");
  assert.equal(mode("bypassPermissions", "claude", ""), undefined, "an empty mode is no mode");

  // Claude and Codex start in bypass, which is above these callers.
  assert.equal(mode("default", "claude"), "default");
  assert.equal(mode("auto", "claude"), "auto");
  assert.equal(mode("acceptEdits", "codex"), "default", "the nearest mode below that Codex has");
  assert.equal(mode("auto", "gemini"), undefined, "Gemini's default is already below auto");
  assert.equal(mode("plan", "gemini"), "plan");
});

test("a caller whose mode cannot be read counts as plan", () => {
  for (const unreadable of [undefined, null, "", "dontAsk", "BYPASSPERMISSIONS"]) {
    assert.equal(mode(unreadable, "claude"), "plan", String(unreadable));
    assert.equal(mode(unreadable, "codex", "plan"), "plan");
    assert.throws(() => mode(unreadable, "claude", "default"),
      /permission mode could not be read, so it counts as plan\. A session you start may use plan at most, not default\./);
  }
});

test("an unknown mode, or one the backend does not have, is refused and never mapped", () => {
  assert.throws(() => mode("superYolo", "claude", "root"), /Unknown permission mode\. Use one of: plan, default, acceptEdits, auto, bypassPermissions, superYolo\./);
  assert.throws(() => mode("superYolo", "claude", "dontAsk"), /Unknown permission mode/);
  assert.throws(() => mode("superYolo", "codex", "acceptEdits"), /codex has no acceptEdits mode\. It has: plan, default, bypassPermissions, superYolo\./);
  assert.throws(() => mode("superYolo", "gemini", "auto"), /gemini has no auto mode/);
});

test("when another computer picks the backend, only modes every backend has are used", () => {
  assert.equal(mode("superYolo", undefined), undefined);
  assert.equal(mode("bypassPermissions", undefined), undefined);
  assert.equal(mode("auto", undefined), "default", "the backend there may start in bypass");
  assert.equal(mode("default", undefined, "plan"), "plan");
  assert.throws(() => mode("superYolo", undefined, "acceptEdits"), /Not every backend has acceptEdits mode\. Give backend as well/);
  assert.throws(() => mode("default", undefined, "bypassPermissions"), /may use default at most/);
});

test("helpers, chats for the user and starts on a linked computer share one cap", () => {
  /** @type {import("#server/delegated-agent-types").AgentSessionToolArgs} */
  const start = { action: "start", prompt: "work", lifetime: "fleeting" };

  assert.equal(capAgentStartMode(start, "bypassPermissions", "claude").permissionMode, undefined);
  assert.equal(capAgentStartMode(start, "default", "claude").permissionMode, "default");
  assert.equal(capAgentStartMode({ ...start, backend: "codex" }, "acceptEdits", "claude").permissionMode, "default",
    "the backend asked for decides, not the caller's");

  const standalone = { ...start, standalone: true, permissionMode: "superYolo" };
  assert.throws(() => capAgentStartMode(standalone, "bypassPermissions", "claude"), /may use bypassPermissions at most, not superYolo/);
  const capped = capAgentStartMode({ ...standalone, permissionMode: "default" }, "bypassPermissions", "claude");
  assert.equal(capped.permissionMode, "default");
  assert.equal(capped.standalone, true, "the other arguments pass through");

  // On another computer the local default backend says nothing about the child.
  assert.equal(capAgentStartMode(start, "acceptEdits", "claude", "desk").permissionMode, "default");
  assert.equal(capAgentStartMode({ ...start, backend: "claude" }, "acceptEdits", "codex", "desk").permissionMode, "acceptEdits");
  assert.throws(() => capAgentStartMode({ ...start, permissionMode: "superYolo" }, "default", "claude", "desk"), /may use default at most/);
});

test("a chat that moves to another harness never lands in a looser mode", () => {
  assert.equal(permissionModeOn("codex", "claude", "auto"), "default", "Codex has no auto or acceptEdits");
  assert.equal(permissionModeOn("codex", "claude", "acceptEdits"), "default");
  assert.equal(permissionModeOn("claude", "codex", "default"), "default");
  assert.equal(permissionModeOn("gemini", "claude", "auto"), "acceptEdits");
  assert.equal(permissionModeOn("codex", "claude", "superYolo"), "superYolo");
  assert.equal(permissionModeOn("claude", "gemini", "plan"), "plan");
  // An unknown mode means the chat ran in the default of the harness it leaves.
  assert.equal(permissionModeOn("claude", "gemini", undefined), "default");
  assert.equal(permissionModeOn("gemini", "claude", undefined), "bypassPermissions");

  /** @type {Backend[]} */
  const backends = ["claude", "codex", "gemini"];
  for (const from of backends) {
    for (const to of backends) {
      for (const mode of PERMISSION_MODES) {
        if (!backendHasPermissionMode(from, mode)) continue;
        const landed = permissionModeOn(to, from, mode);
        assert.ok(backendHasPermissionMode(to, landed), `${to} has ${landed}`);
        assert.ok(!isMorePermissive(landed, mode), `${from} ${mode} to ${to} gave ${landed}`);
      }
    }
  }
});
