const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const tempDir = path.join(os.tmpdir(), `socketagent-codex-models-${crypto.randomUUID()}`);
fs.mkdirSync(tempDir, { recursive: true });
process.env.SOCKET_AGENT_DATA_DIR = tempDir;
const codex = path.join(tempDir, "codex");
fs.writeFileSync(codex, [
  "#!/bin/sh",
  `exec '${process.execPath}' '${path.join(__dirname, "fixtures", "mock-codex-app-server.js")}'`,
  "",
].join("\n"), { mode: 0o755 });
process.env.CODEX_BIN = codex;

const { getCachedModelCatalog } = require("#server/model-catalog-store");
const { refreshCodexModelCatalog } = require("#server/codex-session");

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test("the hourly refresh saves Codex's visible models without a session", {
  skip: process.platform === "win32" && "The stand-in codex command is a shell script",
}, async () => {
  assert.equal(getCachedModelCatalog("codex"), undefined);
  await refreshCodexModelCatalog();
  const models = getCachedModelCatalog("codex")?.models ?? [];
  assert.deepEqual(models.map((model) => [model.value, model.isDefault === true]), [["gpt-mock", true]]);
});
