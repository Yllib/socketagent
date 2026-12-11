import type { BrowserSnapshot } from "./browser-session-manager";

type SnapshotElement = BrowserSnapshot["elements"][number];

/** URLs longer than this lose their query string and fragment in agent results. */
const URL_LIMIT = 160;

/** A change report longer than this, or most of a full snapshot, is sent as the full snapshot. */
const CHANGES_LIMIT = 6_000;

/**
 * [url] short enough for a result line. Sign-in redirects and mail item
 * links run to thousands of characters, nearly all of it query string, so
 * those parts become "?…" and "#…". The full URL stays one evaluate away.
 */
export function shortUrl(url: string): string {
  if (url.length <= URL_LIMIT) return url;
  try {
    const parsed = new URL(url);
    const base = `${parsed.origin}${parsed.pathname}`;
    const tail = `${parsed.search ? "?…" : ""}${parsed.hash ? "#…" : ""}`;
    return base.length > URL_LIMIT ? `${base.slice(0, URL_LIMIT)}…` : base + tail;
  } catch {
    return `${url.slice(0, URL_LIMIT)}…`;
  }
}

const KINDS: Record<string, string> = { a: "link", select: "dropdown", textarea: "textarea", body: "editor" };

/** One control as a snapshot line: ref, kind, name, value and state. */
function controlLine(element: SnapshotElement, origin: string): string {
  const href = element.href && !element.href.startsWith("javascript:")
    ? shortUrl(origin && element.href.startsWith(origin + "/") ? element.href.slice(origin.length) : element.href)
    : "";
  return [
    element.ref,
    element.frame ? `[frame ${element.frame}]` : "",
    element.role ?? (element.tag === "input" ? element.type || "text" : KINDS[element.tag] ?? element.tag),
    element.name ? JSON.stringify(element.name) : "",
    // A checkbox's value is the form value it submits, usually "on", not its state.
    element.value && element.checked === undefined ? `= ${JSON.stringify(element.value)}` : "",
    element.checked === undefined ? "" : element.checked ? "[checked]" : "[unchecked]",
    element.pressed ? "[pressed]" : "",
    element.expanded === undefined ? "" : element.expanded ? "[expanded]" : "[collapsed]",
    element.disabled ? "[disabled]" : "",
    href ? `-> ${href}` : "",
    element.options ? `options: ${element.options.join(" | ")}` : "",
  ].filter(Boolean).join(" ");
}

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return ""; }
}

/** The page's text as trimmed, non-empty lines. */
function textLines(snapshot: BrowserSnapshot): string[] {
  return snapshot.text.split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * A matcher for the find option: a case-insensitive regular expression, or
 * plain text when [pattern] is not a valid expression.
 */
function finder(pattern: string): (line: string) => boolean {
  try {
    const expression = new RegExp(pattern, "i");
    return (line) => expression.test(line);
  } catch {
    const needle = pattern.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }
}

/**
 * A snapshot as plain lines: the page text, then one line per control. Far
 * smaller than the JSON, and refs, names and states read at a glance. With
 * [find], only text lines and controls that match it are listed.
 */
export function formatBrowserSnapshot(snapshot: BrowserSnapshot, find?: string): string {
  const origin = originOf(snapshot.url);
  const lines = [`URL: ${shortUrl(snapshot.url)}`, `Title: ${snapshot.title}`];
  if (snapshot.prompt) lines.push(`Waiting: ${snapshot.prompt}`);
  for (const frame of snapshot.frames) lines.push(`Frame ${frame.frame}: ${shortUrl(frame.url)}`);
  for (const frame of snapshot.unreadable ?? []) lines.push(`Unreadable frame: ${shortUrl(frame.url)} (${frame.error})`);
  const matches = find ? finder(find) : () => true;
  const text = find ? textLines(snapshot).filter(matches) : [snapshot.text.trim()];
  const controls = snapshot.elements.map((element) => controlLine(element, origin)).filter(matches);
  lines.push("", find ? `Text matching ${JSON.stringify(find)}:` : "Text:", ...text, "", "Controls:", ...controls);
  if (!controls.length) lines.push("(none)");
  return lines.join("\n");
}

/** Lines of [after] not in [before], counting repeats. */
function added(before: string[], after: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of before) left.set(line, (left.get(line) ?? 0) + 1);
  return after.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    return count === 0;
  });
}

/**
 * What changed between two snapshots of the same page: text lines and
 * controls that appeared (+), went away (-) or changed state (~). Refs stay
 * on their element across snapshots, so a control that changed keeps its
 * ref. A different page, or more change than a short report holds, gets
 * the full new snapshot instead.
 */
export function formatSnapshotChanges(before: BrowserSnapshot | undefined, after: BrowserSnapshot): string {
  const full = formatBrowserSnapshot(after);
  const samePage = (a: string, b: string) => {
    try {
      const x = new URL(a);
      const y = new URL(b);
      return x.origin === y.origin && x.pathname === y.pathname;
    } catch {
      return a === b;
    }
  };
  if (!before || !samePage(before.url, after.url)) return `Page snapshot:\n${full}`;
  const origin = originOf(after.url);
  const beforeText = textLines(before);
  const afterText = textLines(after);
  const beforeControls = new Map(before.elements.map((element) => [element.ref, controlLine(element, origin)]));
  const afterControls = new Map(after.elements.map((element) => [element.ref, controlLine(element, origin)]));
  const lines: string[] = [];
  if (before.title !== after.title) lines.push(`Title: ${after.title}`);
  if (before.url !== after.url) lines.push(`URL: ${shortUrl(after.url)}`);
  if (after.prompt && after.prompt !== before.prompt) lines.push(`Waiting: ${after.prompt}`);
  for (const line of added(afterText, beforeText)) lines.push(`- ${line}`);
  for (const line of added(beforeText, afterText)) lines.push(`+ ${line}`);
  for (const [ref, line] of beforeControls) if (!afterControls.has(ref)) lines.push(`- ${line}`);
  for (const [ref, line] of afterControls) {
    const previous = beforeControls.get(ref);
    if (previous === undefined) lines.push(`+ ${line}`);
    else if (previous !== line) lines.push(`~ ${line}`);
  }
  if (!lines.length) return "The page did not change.";
  const report = `Page changes (- gone, + new, ~ changed):\n${lines.join("\n")}`;
  if (report.length > CHANGES_LIMIT || report.length > full.length * 0.6) return `Page snapshot:\n${full}`;
  return report;
}
