const assert = require("node:assert/strict");
const test = require("node:test");

const { withOomPolicyContinue } = require("#server/systemd-unit");

const unit = "[Unit]\nDescription=SocketAgent\n\n[Service]\nType=simple\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n";

test("adds the policy to the service section", () => {
  assert.equal(
    withOomPolicyContinue(unit),
    unit.replace("[Service]\n", "[Service]\nOOMPolicy=continue\n"),
  );
});

test("leaves a unit that already sets a policy, and one with no service section", () => {
  const chosen = unit.replace("Type=simple", "Type=simple\nOOMPolicy=kill");
  assert.equal(withOomPolicyContinue(chosen), chosen);
  assert.equal(withOomPolicyContinue("[Unit]\nDescription=x\n"), "[Unit]\nDescription=x\n");
});
