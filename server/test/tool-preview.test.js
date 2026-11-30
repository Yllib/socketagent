const assert = require("node:assert/strict");
const test = require("node:test");

const { toolCallPreview } = require("#server/tool-preview");

test("tool calls read as plain words in the session list", () => {
  const cases = [
    ["Bash", { command: "cd server && npm test 2>&1 | tail", description: "Run the server tests" }, "Run the server tests"],
    ["Bash", { command: "python3 - <<'EOF'\nprint(1)\nEOF" }, "python3 - <<'EOF'"],
    ["Edit", { file_path: "/home/b/app/lib/widgets/chat_view.dart" }, "Editing chat_view.dart"],
    ["Read", { file_path: "C:\\Users\\b\\notes.txt" }, "Reading notes.txt"],
    ["WebFetch", { url: "https://docs.flutter.dev/x?y=1" }, "Reading docs.flutter.dev"],
    ["TodoWrite", { todos: [] }, "Updating the task list"],
    ["mcp__app__ProjectBoard", { action: "create", title: "Ship 2.4" }, "Project board: create Ship 2.4"],
    ["mcp__app__ProjectBoard", { action: "list" }, "Project board: list"],
    ["mcp__claude_ai_Socketagent__list_cards", {}, "List cards"],
  ];
  for (const [name, input, expected] of cases) {
    assert.equal(toolCallPreview(name, input), expected, name);
  }
});
