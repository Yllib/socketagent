import type { ConnectionLogMessage } from "./protocol";

const MAX_ENTRIES = 200;
const MAX_TEXT = 300;

/** One line of log text from a device: no line breaks or control characters. */
function logText(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").slice(0, MAX_TEXT);
}

/** The log lines for a `connection_log`, newest entries kept when it is too long. */
export function connectionLogLines(device: string, entries: ConnectionLogMessage["entries"]): string[] {
  return entries.slice(-MAX_ENTRIES).map(({ at, event }) => {
    const time = new Date(at);
    const when = Number.isNaN(time.getTime()) ? "unknown time" : time.toISOString();
    return `[App connection] ${logText(device)} ${when} ${logText(event)}`;
  });
}
