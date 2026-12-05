import * as zlib from "zlib";
import { isRecord } from "./value-guards";

/** 'J': a UTF-8 JSON message follows. */
export const BIN_MARKER_JSON = 0x4A;
/** 'Z': a zlib-deflated UTF-8 JSON message follows. */
export const BIN_MARKER_COMPRESSED_JSON = 0x5A;
/** The client capability that says it reads 'Z' records. */
export const COMPRESSED_JSON_VERSION = 1;

/**
 * Below this, deflate saves a few hundred bytes at most, and the frame
 * already fits in one packet.
 */
const MIN_COMPRESS_BYTES = 1024;

/** Whether a client's capabilities say it reads 'Z' records. */
export function supportsCompressedJson(caps: unknown): boolean {
  if (!isRecord(caps)) return false;
  const version = caps.compressedJsonVersion;
  return typeof version === "number" && Number.isInteger(version) && version >= COMPRESSED_JSON_VERSION;
}

/**
 * The plaintext of one JSON message on a binary channel. Messages are
 * compressed here, before sealing, because a sealed record no longer
 * compresses. [compress] is whether the peer reads 'Z' records; a message
 * too small to gain goes as 'J' either way.
 */
export function encodeJsonRecord(json: string, compress: boolean): Buffer {
  const text = Buffer.from(json, "utf8");
  if (compress && text.length >= MIN_COMPRESS_BYTES) {
    const deflated = zlib.deflateSync(text);
    if (deflated.length < text.length) return Buffer.concat([Uint8Array.of(BIN_MARKER_COMPRESSED_JSON), deflated]);
  }
  return Buffer.concat([Uint8Array.of(BIN_MARKER_JSON), text]);
}
