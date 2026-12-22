const assert = require("node:assert/strict");
const test = require("node:test");

const { repeatWhileOpen } = require("../dist/push-notifications.js");

const HOUR = 60 * 60 * 1000;

test("reminds every interval while the card is open and never again once it closes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let open = true;
  /** @type {number[]} */
  const reminders = [];
  repeatWhileOpen(HOUR, () => open, (count) => reminders.push(count));

  t.mock.timers.tick(HOUR - 1);
  assert.deepEqual(reminders, [], "nothing before the first hour is up");
  t.mock.timers.tick(1);
  t.mock.timers.tick(HOUR);
  assert.deepEqual(reminders, [1, 2]);

  open = false;
  t.mock.timers.tick(HOUR);
  open = true;
  t.mock.timers.tick(HOUR * 3);
  assert.deepEqual(reminders, [1, 2], "a card that closed is not picked up again");
});
