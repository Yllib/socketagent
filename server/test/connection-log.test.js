const assert = require("node:assert/strict");
const test = require("node:test");

const { connectionLogLines } = require("#server/connection-log");

test("a device cannot forge log lines or flood the log", () => {
  const [line] = connectionLogLines("Phone\n[Relay] fake", [{ at: 0, event: "dial\r\n[Auth] fake" }]);
  assert.equal(line, "[App connection] Phone [Relay] fake 1970-01-01T00:00:00.000Z dial  [Auth] fake");

  const many = [...Array(500).keys()].map((i) => ({ at: i, event: `${i} ${"x".repeat(1000)}` }));
  const lines = connectionLogLines("Phone", many);
  assert.equal(lines.length, 200);
  assert.match(lines[199], / 499 x/);
  assert.ok(lines[199].length < 400);
  assert.match(connectionLogLines("Phone", [{ at: 1e300, event: "dial" }])[0], /unknown time dial/);
});
