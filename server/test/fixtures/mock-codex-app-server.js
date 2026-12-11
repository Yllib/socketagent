const readline = require("node:readline");

const { parseJsonObject } = require("#server/value-guards");
/** @type {string[]} */
const methods = [];
const lines = readline.createInterface({ input: process.stdin });

lines.on("line", (line) => {
  const message = parseJsonObject(line);
  if (typeof message.method !== "string") throw new Error("Expected RPC method");
  methods.push(message.method);
  if (message.method === "initialize") {
    process.stdout.write(`${JSON.stringify({ id: message.id, result: { userAgent: "mock" } })}\n`);
    return;
  }
  if (message.method === "initialized") {
    process.stdout.write(`${JSON.stringify({
      method: "test/initialized_seen",
      params: { methods: [...methods] },
    })}\n`);
    return;
  }
  if (message.id !== undefined && !methods.includes("initialize")) {
    // Real app-servers refuse requests before the handshake.
    process.stdout.write(`${JSON.stringify({ id: message.id, error: { code: -32600, message: "Not initialized" } })}\n`);
    return;
  }
  if (message.method === "test/exit") process.exit(0);
  if (message.method === "model/list") {
    process.stdout.write(`${JSON.stringify({ id: message.id, result: { data: [
      { id: "gpt-mock", displayName: "GPT Mock", isDefault: true },
      { id: "gpt-mock-hidden", displayName: "GPT Mock Hidden", hidden: true },
    ] } })}\n`);
    return;
  }
  if (message.id !== undefined) {
    process.stdout.write(`${JSON.stringify({ id: message.id, result: message.params })}\n`);
  }
});
