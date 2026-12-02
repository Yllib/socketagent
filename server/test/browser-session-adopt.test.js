const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const test = require("node:test");
const { BrowserSessionManager, resolveBrowserBinary } = require("#server/browser-session-manager");

function hasBrowser() {
  try {
    resolveBrowserBinary();
    return true;
  } catch {
    return false;
  }
}

/**
 * Main Chrome processes running [profile], which are the ones without a --type argument.
 * @param {string} profile
 * @returns {number[]}
 */
function chromePids(profile) {
  return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n")
    .filter((entry) => entry.includes(`/${profile} `) && entry.includes("--user-data-dir=") && !entry.includes("--type="))
    .map((entry) => Number(entry.trim().split(/\s+/)[0]));
}

// A restarted server, or one whose connection to Chrome dropped, finds the
// profile's Chrome still running. It used to launch a second one, which
// Windows refused with EPERM on the profile's Sessions folder.
test("a server takes over the Chrome another server left running on a profile", {
  skip: process.platform === "win32" ? "Lists processes with ps" : !hasBrowser() && "No Chrome or Chromium installed",
  timeout: 120_000,
}, async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<body><h1>page</h1></body>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  const earlier = new BrowserSessionManager();
  const later = new BrowserSessionManager();
  const profile = `test-adopt-${crypto.randomBytes(4).toString("hex")}`;
  t.after(async () => {
    await later.closeAll().catch(() => {});
    await earlier.closeAll().catch(() => {});
    await later.clear(profile).catch(() => {});
    server.close();
  });

  await earlier.open(profile, origin, { sessionId: "chat" });
  const [pid] = chromePids(profile);
  assert.ok(pid, "the first server did not start Chrome");

  const adopted = await later.open(profile, `${origin}/again`, { sessionId: "chat" });
  assert.deepEqual(chromePids(profile), [pid], "the second server started its own Chrome");
  assert.match((await later.snapshot(adopted.profile)).text, /page/);

  await later.close(adopted.profile);
  await later.closeAll();
  const deadline = Date.now() + 10_000;
  while (chromePids(profile).length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(chromePids(profile), [], "closing the adopted Chrome left it running");
});
