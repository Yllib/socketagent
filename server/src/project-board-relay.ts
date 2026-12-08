import { z } from "zod";
import { signBoardRequest, type BoardKeys } from "./project-board-crypto";

/** The relay forgot this board: it was rotated or turned off. Drop the grant. */
export class BoardGoneError extends Error {
  constructor() { super("This board no longer exists on the relay"); }
}

/** A PUT whose expectedVersion was not the record's version. */
export class BoardConflictError extends Error {
  constructor(readonly version: number) { super(`Record changed on the relay (now version ${version})`); }
}

/** The relay refused a write outright: too large, board full, or a malformed request (400). */
export class BoardRejectedError extends Error {}

/**
 * The relay answered but cannot take the request now: rate limited (429) or
 * storage trouble (503). [retryAfter] is the seconds until a rate limit's
 * window ends, when the relay says.
 */
export class BoardUnavailableError extends Error {
  constructor(message: string, readonly retryAfter?: number) { super(message); }
}

/** The relay predates batch writes (POST /api/board/records). */
export class BoardBatchUnsupportedError extends Error {}

/** How many records one batch write may carry. */
export const MAX_BATCH_WRITES = 16;

const recordSchema = z.object({
  id: z.string(),
  version: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  ciphertext: z.string(),
});
const listSchema = z.object({ seq: z.number().int().nonnegative(), records: z.array(recordSchema) });
const putSchema = z.object({ version: z.number().int().positive(), seq: z.number().int().positive() });
const errorSchema = z.object({
  error: z.string(),
  version: z.number().int().nonnegative().optional(),
  serverTime: z.number().optional(),
  retryAfter: z.number().int().positive().optional(),
});
const batchSchema = z.object({
  seq: z.number().int().positive().optional(),
  results: z.array(z.object({
    id: z.string(),
    status: z.string(),
    version: z.number().int().nonnegative().optional(),
  })),
});

export type RelayBoardRecord = z.infer<typeof recordSchema>;
export type RelayBoardList = z.infer<typeof listSchema>;
/** One write's answer in a batch: ok with its new version, conflict with the current one, or why it was refused. */
export type RelayBatchResult = z.infer<typeof batchSchema>["results"][number];

export type BoardFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<{ status: number; text(): Promise<string> }>;

/** How long one relay request may take, the answer's body included. */
export const REQUEST_TIMEOUT_MS = 8_000;

/**
 * The relay's HTTP base for a RELAY_URL such as wss://relay.example. Null when
 * no relay is configured, which leaves boards unavailable on this computer.
 */
export function relayHttpBase(relayUrl: string | undefined): string | null {
  const value = relayUrl?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "wss:") url.protocol = "https:";
    else if (url.protocol === "ws:") url.protocol = "http:";
    else if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Signed requests to one board's routes on the relay. */
export class ProjectBoardRelay {
  /** Relay clock minus ours, learned from a stale_time answer. */
  private clockOffset = 0;

  constructor(
    private readonly base: string,
    private readonly keys: BoardKeys,
    private readonly fetchImpl: BoardFetch = fetch,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
  ) {}

  /** Records written after [since], and the board's latest seq. */
  async list(since: number): Promise<RelayBoardList> {
    return listSchema.parse(await this.request("GET", "/api/board/records", `?since=${since}`));
  }

  /** Writes one sealed record. Throws BoardConflictError on a version mismatch. */
  async put(id: string, expectedVersion: number, ciphertext: string): Promise<z.infer<typeof putSchema>> {
    const body = JSON.stringify({ expectedVersion, ciphertext });
    return putSchema.parse(await this.request("PUT", `/api/board/records/${id}`, "", body));
  }

  /**
   * Writes up to MAX_BATCH_WRITES sealed records in one request. Each is its
   * own compare-and-swap; the results come back in order. Throws
   * BoardBatchUnsupportedError when the relay has no batch route.
   */
  async putMany(writes: Array<{ id: string; expectedVersion: number; ciphertext: string }>): Promise<RelayBatchResult[]> {
    try {
      return batchSchema.parse(await this.request("POST", "/api/board/records", "", JSON.stringify({ writes }))).results;
    } catch (error: unknown) {
      if (error instanceof Error && /answered 404\b/.test(error.message)) throw new BoardBatchUnsupportedError(error.message);
      throw error;
    }
  }

  private async request(method: string, path: string, query: string, body = "", retried = false): Promise<unknown> {
    const bytes = new Uint8Array(Buffer.from(body, "utf8"));
    const headers = signBoardRequest(this.keys, method, path, Date.now() + this.clockOffset, bytes);
    if (body) headers["Content-Type"] = "application/json";
    const { status, text } = await this.exchange(`${this.base}${path}${query}`, { method, headers, ...(body ? { body } : {}) });
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (status === 200) return parsed;
    const failure = errorSchema.safeParse(parsed);
    const error = failure.success ? failure.data : null;
    if (status === 401 && error?.error === "stale_time" && error.serverTime !== undefined && !retried) {
      this.clockOffset = error.serverTime - Date.now();
      return this.request(method, path, query, body, true);
    }
    if (status === 410) throw new BoardGoneError();
    if (status === 409 && error?.error === "conflict") throw new BoardConflictError(error.version ?? 0);
    const answer = `the relay answered ${status}${error ? ` (${error.error})` : ""}`;
    if (status === 413) throw new BoardRejectedError("The relay refused the record as too large");
    if (status === 409 && error?.error === "full") throw new BoardRejectedError("The board is full (5,000 records)");
    if (status === 400) throw new BoardRejectedError(`The relay refused the request: ${answer}`);
    if (status === 429 || status === 503) throw new BoardUnavailableError(answer, error?.retryAfter);
    throw new Error(answer);
  }

  /**
   * Sends one request and reads its body, failing after [timeoutMs]. The
   * deadline is our own timer, raced against the request, so it fires even if
   * fetch drops the abort. On 2026-11-30 one startup sync awaited a fetch that
   * never settled, and every later board call on that computer queued behind it.
   */
  private async exchange(url: string, init: Omit<Parameters<BoardFetch>[1], "signal">): Promise<{ status: number; text: string }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`the relay did not answer within ${Math.round(this.timeoutMs / 1000)} s`);
        controller.abort(error);
        reject(error);
      }, this.timeoutMs);
    });
    const attempt = (async () => {
      const response = await this.fetchImpl(url, { ...init, signal: controller.signal });
      return { status: response.status, text: await response.text() };
    })();
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
