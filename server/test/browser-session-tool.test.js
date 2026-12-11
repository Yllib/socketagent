const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Downloads land beside the profiles, so keep both out of the real data folder.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-tool-test-"));
process.env.SOCKET_AGENT_DATA_DIR = dataDir;
const { resolveBrowserBinary, browserSessionManager } = require("#server/browser-session-manager");
const { handleBrowserSessionTool } = require("#server/app-tool-handlers");

function hasBrowser() {
  try {
    resolveBrowserBinary();
    return true;
  } catch {
    return false;
  }
}

// The page patches Array.prototype.toJSON the way Prototype.js does. Clicking
// the search box adds an Exit search button in front of it, and Enter shows a
// result half a second later, like a mail search.
const PAGE = `<body>
  <div id="bar"><input id="search" aria-label="Search"></div>
  <ul id="results"></ul>
  <a href="/file.txt">Get file</a>
  <pre id="log"></pre>
  <script>
    Array.prototype.toJSON = function () { return "array"; };
    window.appData = { cells: [1, 2] };
    const search = document.getElementById("search");
    search.addEventListener("click", () => {
      if (document.getElementById("exit")) return;
      const exit = document.createElement("button");
      exit.id = "exit";
      exit.textContent = "Exit search";
      document.getElementById("bar").prepend(exit);
    });
    search.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      setTimeout(() => {
        const li = document.createElement("li");
        li.textContent = "Result for " + search.value;
        document.getElementById("results").append(li);
      }, 500);
    });
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.shiftKey) document.getElementById("log").textContent += "combo " + e.key + "\\n";
    });
  </script>
</body>`;

/** @param {{ content: Array<{ type: string, text?: string }>, isError?: boolean }} result */
function textOf(result) {
  return result.content.map((part) => part.text ?? "").join("\n");
}

test("the browser tool reports changes, keeps refs and covers evaluate, keys, tabs and downloads", {
  skip: !hasBrowser() && "No Chrome or Chromium installed",
  timeout: 120_000,
}, async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url === "/file.txt") {
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": "attachment; filename=\"report.txt\"" });
      response.end("report body");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(request.url === "/second" ? "<title>Second</title><p>Second page</p>" : PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const profile = `test-tool-${crypto.randomBytes(4).toString("hex")}`;
  const ctx = { getSessionId: () => "browser-tool-test", send: () => {} };
  /** @param {Record<string, unknown>} args */
  const run = async (args) => {
    const result = await handleBrowserSessionTool(ctx, { profile, ...args });
    const output = textOf(result);
    assert.ok(!result.isError, `${args.action} failed: ${output}`);
    return output;
  };
  t.after(async () => {
    await browserSessionManager.clear(profile).catch(() => {});
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const opened = await run({ action: "open", url: `${origin}/` });
  assert.match(opened, /Page snapshot:/, "open shows the page");
  const searchRef = /(sa-\d+) text "Search"/.exec(opened)?.[1];
  assert.ok(searchRef, `the search box is listed despite the patched toJSON:\n${opened}`);

  // The new button lands in front of the box, which keeps its ref.
  const clicked = await run({ action: "click", ref: searchRef });
  assert.match(clicked, /\+ sa-\d+ button "Exit search"/);
  assert.doesNotMatch(clicked, new RegExp(`- ${searchRef} `));

  const typed = await run({ action: "type", ref: searchRef, text: "joe", submit: true });
  assert.match(typed, /The field holds the typed text\. Pressed Enter\./);
  assert.match(typed, /\+ Result for joe/, `the result that arrives after Enter is reported:\n${typed}`);

  assert.equal(await run({ action: "snapshot" }), "The page has not changed since the last snapshot.");
  const found = await run({ action: "snapshot", find: "result|exit" });
  assert.match(found, /Result for joe/);
  assert.match(found, /Exit search/);
  assert.doesNotMatch(found, /Get file/);

  const pressed = await run({ action: "key", key: "Ctrl+Shift+K" });
  assert.match(pressed, /\+ combo K/);

  assert.equal(await run({ action: "evaluate", script: "window.appData.cells" }), "[1,2]");
  assert.equal(await run({ action: "evaluate", script: "const a = 2;\nreturn a * 3;" }), "6");
  assert.equal(await run({ action: "evaluate", script: "el.getAttribute('aria-label')", ref: searchRef }), "\"Search\"");
  const failed = await handleBrowserSessionTool(ctx, { profile, action: "evaluate", script: "missing.value" });
  assert.ok(failed.isError);
  assert.match(textOf(failed), /The script failed: ReferenceError/);

  // A secret typed into the browser never comes back out.
  browserSessionManager.rememberSecret(browserSessionManager.resolve(profile, "browser-tool-test"), "hunter22");
  assert.equal(await run({ action: "evaluate", script: "'pw hunter22'" }), "\"pw [secret]\"");

  const getFile = /(sa-\d+) link "Get file"/.exec(await run({ action: "snapshot", find: "Get file" }))?.[1];
  assert.ok(getFile);
  await run({ action: "click", ref: getFile, report: "none" });
  let downloads = "";
  for (let attempt = 0; attempt < 50 && !/completed/.test(downloads); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    downloads = await run({ action: "downloads" });
  }
  const saved = /report\.txt: completed, saved to (.+)$/m.exec(downloads)?.[1];
  assert.ok(saved, `the download is listed with its path:\n${downloads}`);
  assert.equal(fs.readFileSync(saved, "utf8"), "report body");

  // Clipboard text too long for a result comes back as a file.
  await run({ action: "clipboard_write", text: "short" });
  await run({ action: "evaluate", script: "navigator.clipboard.writeText('c'.repeat(70000))" });
  const clip = await run({ action: "clipboard_read" });
  const clipFile = /saved to (.+)\.$/.exec(clip)?.[1];
  assert.ok(clipFile, clip);
  assert.equal(fs.readFileSync(clipFile, "utf8").length, 70_000);
  fs.rmSync(path.dirname(clipFile), { recursive: true, force: true });

  const navigated = await run({ action: "navigate", url: `${origin}/?q=${"x".repeat(400)}` });
  assert.match(navigated, new RegExp(`Now at ${origin}/\\?…`), "long query strings are cut");

  await run({ action: "new_tab", url: `${origin}/second` });
  assert.match(await run({ action: "tabs" }), /^1: .*\n2 \(current\): Second/);
  await run({ action: "switch_tab", tab: 1 });
  assert.match(await run({ action: "tabs" }), /^1 \(current\)/);
  await run({ action: "close_tab", tab: 2 });
  assert.doesNotMatch(await run({ action: "tabs" }), /\n2/);
});
