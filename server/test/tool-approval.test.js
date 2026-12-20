const assert = require("node:assert/strict");
const test = require("node:test");

const { rmRewriteRefusal, toolApprovalMarkdown } = require("#server/tool-approval");

test("a Bash approval leads with the description and shows the command as code", () => {
  const text = toolApprovalMarkdown("Bash", { command: "rm -f \"$log/x\"", description: "Clear the log" }, "Dangerous rm");
  assert.equal(text, "**Bash: Clear the log**\n\nDangerous rm\n\n```bash\nrm -f \"$log/x\"\n```");
});

test("a command holding a fence gets a longer one", () => {
  const text = toolApprovalMarkdown("Bash", { command: "printf '```'" });
  assert.match(text, /^\*\*Allow Bash\?\*\*\n\n````bash\nprintf '```'\n````$/);
});

test("other tools show their input as JSON", () => {
  const text = toolApprovalMarkdown("Write", { file_path: "/tmp/a", content: "hi" });
  assert.equal(text, "**Allow Write?**\n\n```json\n{\n  \"file_path\": \"/tmp/a\",\n  \"content\": \"hi\"\n}\n```");
});

test("an rm warning that names a rewrite goes back to the agent", () => {
  const reason = 'Dangerous rm operation on possibly-empty variable path: "$R/$d" in `rm -rf "$R/$d"` '
    + '(rewrite it as "${R:?}/${d:?}" or use a literal path)';
  const refusal = rmRewriteRefusal(reason);
  assert.match(refusal, /^This command did not run and the user was not asked\./);
  assert.ok(refusal.includes('rewrite it as "${R:?}/${d:?}"'));
});

test("an rm warning without a rewrite goes back with general advice", () => {
  const reasons = [
    "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. "
      + "Read the command, and don't go ahead if you can't tell what it does.",
    "This shell -c script runs rm and could not be checked",
    "Dangerous rm operation on './*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
  ];
  for (const reason of reasons) {
    const refusal = rmRewriteRefusal(reason);
    assert.ok(refusal.includes(reason.replace(/\.$/, "")), reason);
    assert.match(refusal, /literal absolute paths/);
    assert.doesNotMatch(refusal, /\.\./);
  }
});

test("reasons that are not rm warnings still ask the user", () => {
  assert.equal(rmRewriteRefusal(undefined), undefined);
  assert.equal(rmRewriteRefusal("Permission rule requires asking for Bash(git push:*)"), undefined);
});
