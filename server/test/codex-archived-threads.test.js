const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const dataDir = require("./test-data-dir");
process.env.HOME = dataDir;
const { archivedCodexThreadIds } = require("#server/session-store");

const hasSqlite = spawnSync("sqlite3", ["--version"]).status === 0;

test("lists only the threads Codex archived, and none when its database cannot be read", { skip: !hasSqlite }, async () => {
  assert.deepEqual([...await archivedCodexThreadIds()], []);

  const file = path.join(dataDir, ".codex", "state_5.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER NOT NULL)");
  db.exec("INSERT INTO threads VALUES ('kept', 0), ('gone', 1), ('also-gone', 1)");
  db.close();
  assert.deepEqual([...await archivedCodexThreadIds()].sort(), ["also-gone", "gone"]);

  fs.writeFileSync(file, "not a database");
  assert.deepEqual([...await archivedCodexThreadIds()], []);
});
