import { BACKENDS } from "./protocol";
import * as crypto from "crypto";
import * as fs from "fs";
import * as readline from "readline";
import * as zlib from "zlib";
import { pipeline } from "stream";
import { z } from "zod";
import { isRecord } from "./value-guards";
import { historyEntrySchema } from "./history-schema";
import { sessionInfoSchema } from "./session-schema";
import { hydrateHistoryEntry } from "./history-storage";
import type { Backend, HistoryEntry, SessionInfo, TransferJobConfig } from "./protocol";

/**
 * The session transfer bundle format, shared by the main thread and the
 * transfer worker. A bundle is gzipped JSON lines, one record per line, so
 * neither side ever holds the whole session as one string. Records come in
 * this order: one header, every history entry, every SDK event, the native
 * Claude JSONL lines (exact moves only), then an end record with counts.
 */

export const TRANSFER_SCHEMA = "socketagent.session-transfer";
export const TRANSFER_VERSION = 2;

export type TranscriptMode = NonNullable<TransferJobConfig["transcript"]>;

export interface BundleHeader {
  kind: "header";
  schema: typeof TRANSFER_SCHEMA;
  version: typeof TRANSFER_VERSION;
  bundleId: string;
  createdAt: string;
  source: {
    serverLabel: string;
    sessionId: string;
    backend: Backend;
    cwd: string;
  };
  session: SessionInfo;
  todos: Record<string, unknown>[];
  htmlPlans: unknown[];
  handoffContext: string;
  transcript: TranscriptMode;
  /** Whether native Claude JSONL lines follow the SDK events. */
  native: boolean;
}

export type BundleRecord =
  | BundleHeader
  | { kind: "history"; entry: HistoryEntry }
  | { kind: "sdkEvent"; event: Record<string, unknown> }
  | { kind: "native"; line: string }
  | { kind: "end"; history: number; sdkEvents: number; native: number };

export const bundleHeaderSchema = z.object({
  kind: z.literal("header"),
  schema: z.literal(TRANSFER_SCHEMA), version: z.literal(TRANSFER_VERSION),
  bundleId: z.string(), createdAt: z.string(),
  source: z.object({
    serverLabel: z.string(), sessionId: z.string().min(1), backend: z.enum(BACKENDS),
    cwd: z.string(),
  }).passthrough(),
  session: sessionInfoSchema,
  todos: z.array(z.record(z.string(), z.unknown())),
  htmlPlans: z.array(z.unknown()),
  handoffContext: z.string(),
  transcript: z.enum(["full", "truncated"]),
  native: z.boolean(),
} satisfies { [K in keyof BundleHeader]-?: z.ZodType<BundleHeader[K]> }).passthrough();

const count = z.number().int().nonnegative();
const bundleBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("history"), entry: historyEntrySchema }),
  z.object({ kind: z.literal("sdkEvent"), event: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal("native"), line: z.string() }),
  z.object({ kind: z.literal("end"), history: count, sdkEvents: count, native: count }),
]);

export function invalidBundle(field: string): Error {
  return new Error(`Incomplete or invalid SocketAgent session transfer bundle (${field})`);
}

export function parseBundleHeader(value: unknown): BundleHeader {
  if (!isRecord(value) || value.kind !== "header" || value.schema !== TRANSFER_SCHEMA
      || value.version !== TRANSFER_VERSION) {
    throw new Error("Unsupported SocketAgent session transfer bundle. Update SocketAgent on both computers.");
  }
  const parsed = bundleHeaderSchema.safeParse(value);
  if (!parsed.success) throw invalidBundle(parsed.error.issues[0]?.path.join(".") || "header");
  return parsed.data;
}

export function parseBundleBody(value: unknown): z.infer<typeof bundleBodySchema> {
  const parsed = bundleBodySchema.safeParse(value);
  if (!parsed.success) throw invalidBundle(parsed.error.issues[0]?.path.join(".") || "record");
  return parsed.data;
}

/** Parsed records of a bundle, read and decompressed incrementally. */
export async function* bundleRecords(bundlePath: string): AsyncGenerator<unknown, void, undefined> {
  const gunzip = zlib.createGunzip();
  // Read errors destroy the gunzip stream, which readline reports to the loop.
  pipeline(fs.createReadStream(bundlePath), gunzip, () => {});
  try {
    for await (const line of readline.createInterface({ input: gunzip, crlfDelay: Infinity })) {
      if (!line) continue;
      try {
        yield JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) throw invalidBundle("json");
        throw error;
      }
    }
  } finally {
    gunzip.destroy();
  }
}

/** Reads only the first record, which is all the main thread needs to plan an import. */
export async function readBundleHeader(bundlePath: string): Promise<BundleHeader> {
  const records = bundleRecords(bundlePath);
  try {
    const first = await records.next();
    return parseBundleHeader(first.done ? undefined : first.value);
  } finally {
    await records.return(undefined);
  }
}

export async function fileSha256(filePath: string): Promise<string> {
  const digest = crypto.createHash("sha256");
  const chunks: AsyncIterable<Buffer, void, undefined> = fs.createReadStream(filePath);
  for await (const chunk of chunks) digest.update(chunk);
  return digest.digest("hex");
}

/** True when the full output lives in a blob on disk rather than in the entry. */
function hasSpilledOutput(entry: HistoryEntry): boolean {
  return entry.role === "tool_result" && !!entry.toolOutputRef && typeof entry.toolOutput !== "string";
}

/** A stored entry as it travels: with its full output, or with the stored preview and a note. */
export function exportedEntry(entry: HistoryEntry, transcript: TranscriptMode): HistoryEntry {
  if (transcript === "full" || !hasSpilledOutput(entry)) return hydrateHistoryEntry(entry);
  const preview = entry.toolOutputPreview || entry.content || "";
  const original = entry.toolOutputBytes ? ` of ${entry.toolOutputBytes} bytes` : "";
  const truncated: HistoryEntry = {
    ...entry,
    toolOutput: `${preview}\n… [Truncated when transferred. Kept the first ${preview.length} characters${original}.]`,
  };
  delete truncated.toolOutputRef;
  delete truncated.toolOutputStoredBytes;
  delete truncated.toolOutputEncoding;
  return hydrateHistoryEntry(truncated);
}

