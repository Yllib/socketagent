const crypto = require("node:crypto");
const { isRecord, parseJsonObject, unknownArray } = require("#server/value-guards");

/**
 * A small stand-in for the relay's board routes (docs/project-boards.md,
 * "Relay API"). It checks every signature with Node's own Ed25519, so a
 * request this server signs wrongly fails here the way it would there.
 */
class FakeRelay {
  constructor() {
    /** @type {Map<string, { seq: number, records: Map<string, { version: number, seq: number, ciphertext: string }> }>} */
    this.boards = new Map();
    /** @type {Set<string>} */
    this.deleted = new Set();
    this.down = false;
    /** @type {number[]} statuses the next PUTs answer with instead of writing */
    this.refusePuts = [];
    /** @type {(() => Promise<void>) | null} runs once just before the next PUT is applied */
    this.beforeNextPut = null;
    /** Records written, by PUT or in a batch. */
    this.puts = 0;
    /** Requests by kind, to check how many a change costs. */
    this.requests = { list: 0, put: 0, batch: 0 };
    /** False acts like a relay from before POST /api/board/records, which answers it 404. */
    this.batchRoute = true;
    /** @type {number | undefined} seconds a 429 says to wait */
    this.retryAfter = undefined;
    /** How many of the next requests never answer, ignoring the abort signal, like a lost fetch. */
    this.hangNext = 0;
  }

  /** @param {string} boardId */
  board(boardId) {
    let board = this.boards.get(boardId);
    if (!board) {
      /** @type {Map<string, { version: number, seq: number, ciphertext: string }>} */
      const records = new Map();
      board = { seq: 0, records };
      this.boards.set(boardId, board);
    }
    return board;
  }

  /** @type {import("#server/project-board-relay").BoardFetch} */
  fetch = async (url, init) => {
    if (this.hangNext > 0) {
      this.hangNext--;
      return new Promise(() => {});
    }
    if (this.down) throw new TypeError("fetch failed");
    const parsed = new URL(url);
    const body = init.body ?? "";
    const boardId = init.headers["X-SA-Board"];
    const time = init.headers["X-SA-Time"];
    const message = ["socketagent-board-v1", init.method, parsed.pathname, time,
      crypto.createHash("sha256").update(body).digest("hex")].join("\n");
    const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: boardId }, format: "jwk" });
    if (!crypto.verify(null, Buffer.from(message), key, Buffer.from(init.headers["X-SA-Signature"], "base64"))) {
      return reply(401, { error: "unauthorized" });
    }
    if (this.deleted.has(boardId)) return reply(410, { error: "gone" });
    const board = this.board(boardId);
    if (init.method === "GET" && parsed.pathname === "/api/board/records") {
      this.requests.list++;
      const since = Number(parsed.searchParams.get("since") ?? "0");
      const records = [...board.records].filter(([, record]) => record.seq > since)
        .sort(([, a], [, b]) => a.seq - b.seq)
        .map(([id, record]) => ({ id, ...record }));
      return reply(200, { seq: board.seq, records });
    }
    const match = /^\/api\/board\/records\/(.+)$/.exec(parsed.pathname);
    const batch = init.method === "POST" && parsed.pathname === "/api/board/records";
    if (!(init.method === "PUT" && match) && !batch) return reply(404, { error: "not_found" });
    this.requests[batch ? "batch" : "put"]++;
    if (batch && !this.batchRoute) return reply(404, { error: "Not found" });
    const hook = this.beforeNextPut;
    this.beforeNextPut = null;
    if (hook) await hook();
    const refusal = this.refusePuts.shift();
    if (refusal === 429) return reply(429, { error: "rate_limited", ...(this.retryAfter ? { retryAfter: this.retryAfter } : {}) });
    if (refusal === 400) return reply(400, { error: "invalid_body" });
    const request = parseJsonObject(body);
    if (match) {
      const saved = this.write(board, match[1], request);
      return "conflict" in saved
        ? reply(409, { error: "conflict", version: saved.conflict })
        : reply(200, saved);
    }
    const writes = unknownArray(request.writes).filter(isRecord);
    const results = writes.map((item) => {
      const id = String(item.id);
      const saved = this.write(board, id, item);
      return "conflict" in saved ? { id, status: "conflict", version: saved.conflict } : { id, status: "ok", version: saved.version };
    });
    return reply(200, { seq: board.seq, results });
  };

  /**
   * Applies one compare-and-swap write.
   * @param {{ seq: number, records: Map<string, { version: number, seq: number, ciphertext: string }> }} board
   * @param {string} id
   * @param {Record<string, unknown>} request
   * @returns {{ version: number, seq: number } | { conflict: number }}
   */
  write(board, id, request) {
    const current = board.records.get(id);
    if (request.expectedVersion !== (current?.version ?? 0)) return { conflict: current?.version ?? 0 };
    this.puts++;
    board.seq++;
    const saved = { version: (current?.version ?? 0) + 1, seq: board.seq, ciphertext: String(request.ciphertext) };
    board.records.set(id, saved);
    return { version: saved.version, seq: saved.seq };
  }
}

/** @param {number} status @param {unknown} value */
function reply(status, value) {
  return { status, text: async () => JSON.stringify(value) };
}

module.exports = { FakeRelay, reply };
