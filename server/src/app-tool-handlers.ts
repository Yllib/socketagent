import * as crypto from "crypto";
import { z } from "zod";
import { isRecord, unknownArray, errorMessage } from "./value-guards";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Backend, CodexDriver, HistoryEntry, ServerMessage } from "./protocol";
import { generateKokoroAudio } from "./kokoro-tts";
import { getScheduledTaskSessionIds, saveScheduledTask, ScheduledTask, parseSchedule } from "./scheduled-task-store";
import { listSkills, SkillEntry } from "./skills-manager";
import {
  listAvailableSecureInputs,
  requestSecureInput,
  saveSecureInput,
  type SecureInputRequestArgs,
  type SecureInputScope,
  type SecureInputRequestStatus,
} from "./secure-input-store";
import { sendPushNotification } from "./push-notifications";
import { saveHtmlPlan } from "./html-plan-store";
import {
  attachSendFileDeliveryToHistory,
  getTodos,
  rememberGetHistoryEntry,
  rememberHistoryContext,
  rememberListHistory,
  rememberRecentRuns,
  rememberSearchHistory,
  rememberSearchAllHistory,
  rememberReadGlobalHistory,
  rememberSourceSession,
  getSession,
  removeHtmlPlanHistoryEntries,
  saveTodos,
} from "./session-store";
import { fileTransferVersion } from "./file-transfer-wire";
import { snapshotSendFile } from "./send-file-store";
import {
  createDurableMonitorRecord,
  DurableMonitorRecord,
  getDurableMonitorRecord,
  launchDurableMonitor,
  listDurableMonitorRecords,
  readDurableMonitorSlice,
  removeDurableMonitorRecord,
  stopDurableMonitor,
  stopDurableMonitorAndWait,
  updateDurableMonitorRecord,
} from "./durable-monitor-store";
import type {
  AgentSessionToolArgs,
  AgentSessionToolExecutor,
  DelegatedAgentRecord,
} from "./delegated-agent-types";
import type { ComputersToolExecutor } from "./computers-tool";
import { delegationsForChild } from "./delegated-agent-store";
import { startPermissionMode } from "./permission-mode-cap";
import {
  allowTranscriptRead, allowTranscriptSearch, searchDetail, sessionLabel, transcriptAccessGrants, TRANSCRIPT_ACCESS_DENIED,
  type TranscriptAccessChoice, type TranscriptAccessRequest,
} from "./transcript-access";
import {
  deleteSessionMemoryEntry,
  getSessionMemoryState,
  SessionMemoryKind,
  upsertSessionMemoryEntry,
} from "./session-memory-store";
import {
  BROWSER_KEYS,
  browserSessionManager,
  normalizeBrowserProfile,
  normalizeBrowserUrl,
  type BrowserDownload,
  type BrowserSessionSummary,
} from "./browser-session-manager";
import type { AppToolCalls } from "./app-tool-calls";
import { formatBrowserSnapshot, formatSnapshotChanges, shortUrl } from "./browser-tool-format";

export interface AppToolContext {
  getSessionId(): string;
  getDelegationSupervisorSessionId?(): string;
  getCwd?(): string;
  getBackend?(): Backend;
  /** This session's live permission mode. It caps the mode of anything the agent starts or schedules. */
  getPermissionMode?(): string | null;
  getCodexDriver?(): CodexDriver;
  send(msg: ServerMessage): void;
  appendHistory?(entry: HistoryEntry): HistoryEntry | void;
  getTtsEngine(): "system" | "kokoro_server" | "kokoro_device";
  getKokoroVoice(): string;
  getKokoroSpeed(): number;
  isRunning?(): boolean;
  injectMessage?(text: string, priority?: "now" | "next" | "later"): Promise<void>;
  /** Starts a turn with Monitor output while the agent is idle. False when nothing can take it. */
  onMonitorOutput?(text: string): boolean;
  manageAgentSession?: AgentSessionToolExecutor;
  /** Acts on linked computers. Attached by index.ts like manageAgentSession. */
  manageComputers?: ComputersToolExecutor;
  getAbortSignal?(): AbortSignal | undefined;
  reportSubagentAssignment?(agentPath: string, prompt: string): boolean;
  /** Shows the Transcript access card in this chat and waits for the user. */
  requestTranscriptAccess?(request: TranscriptAccessRequest): Promise<TranscriptAccessChoice>;
  requestPluginAuthorization?(pluginName: string): Promise<boolean>;
  /** A new child's parent board project, until the child has a session ID. */
  getProjectBoardHint?(): string | null;
  /** Runs this session's tool calls so one can move to the background. */
  calls?: AppToolCalls;
}

export interface SessionMemoryToolArgs {
  action: "list" | "upsert" | "delete";
  entry_id?: string;
  kind?: SessionMemoryKind;
  text?: string;
  pinned?: boolean;
  status?: "active" | "superseded";
  source_session_seq?: number;
  source_entry_id?: string;
}

export interface McpTextResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** A tool result that may also carry images, such as a browser screenshot. */
export interface McpMediaResult {
  [key: string]: unknown;
  content: Array<McpTextResult["content"][number] | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

export const BROWSER_SESSION_DESCRIPTION = "Open and control a persistent isolated browser profile. Open adds a browser button to the phone session header without adding a transcript card; show deliberately sends a card. Snapshot lists the page text and its controls with refs, including those in embedded frames and web components; find narrows it to matching lines. A control keeps its ref while it stays on the page, so refs from an earlier snapshot still work after the page changes. Open, navigate, click, hover, type, select, tap, key, scroll, respond, wait, new_tab and switch_tab wait for the page, then report where it ended up and what changed since the last snapshot: lines that appeared (+), went away (-) or changed (~), or the whole snapshot on a new page. So there is no need to snapshot after an action. Set report to snapshot for the whole page or none to skip it. Type replaces a field's text, or adds to it with append, and submit presses Enter after. For a password or other credential, pass secret_file with a path from the secret inventory instead of text, so the value is typed without entering the conversation. Choose native dropdown options with select. Key takes shortcuts such as Ctrl+V or Ctrl+Home. Evaluate runs JavaScript in the page and returns the result as JSON: an expression, or statements with return; with ref, the element is el. Use it to read or change what controls cannot reach, such as spreadsheet cells or the full URL. Tabs lists the browser's tabs; new_tab, switch_tab and close_tab manage them. Downloads are saved to a folder on this computer and results name the file; downloads lists them. When the page waits on something, such as a dialog, file chooser, date or color picker, or a sign-in, results say so; answer it with respond. Wait pauses until text appears on the page. When a control is missing from the snapshot, screenshot returns an image of the viewport and tap clicks at x, y in that image's pixels. Use clipboard_read only for non-sensitive text because it returns the value to the agent; long text comes back as a file path. clipboard_to_secret saves the clipboard to secure storage without returning it. Use clear only when the user explicitly asks to delete a saved browser profile. The user's own browsers run on the profile named default, which holds their everyday sign-ins; open it only when the user wants those. List returns saved profiles and open browsers. A browser the user opened in this chat can be controlled by its ID or profile name.";

export const BROWSER_SESSION_INPUT = {
  action: z.enum([
    "open", "show", "list", "status", "snapshot", "screenshot", "navigate", "back", "forward",
    "click", "hover", "type", "select", "tap", "key", "scroll", "respond", "wait", "evaluate",
    "tabs", "new_tab", "switch_tab", "close_tab", "downloads",
    "clipboard_read", "clipboard_write", "clipboard_to_secret", "close", "clear",
  ]),
  profile: z.string().optional().describe("Profile name for open and clear, for example google-play-william, or default for the user's everyday profile. Other actions also take a browser ID from list."),
  url: z.string().optional().describe("HTTP or HTTPS URL for open, navigate or new_tab"),
  label: z.string().optional().describe("User-facing profile label used when opening"),
  ref: z.string().optional().describe("Element ref returned by snapshot. For evaluate, the element the script gets as el."),
  text: z.string().optional().describe("Text to type, the option label or value for select, the answer for respond (prompt text, picker value, dropdown option, or sign-in username), the text to wait for, or text to write to the browser clipboard"),
  append: z.boolean().optional().describe("For type: add to the end of the field instead of replacing its text"),
  submit: z.boolean().optional().describe("For type: press Enter after typing"),
  script: z.string().optional().describe("For evaluate: JavaScript to run in the page. An expression, or statements that return a value. Promises are awaited."),
  find: z.string().optional().describe("For snapshot: only list text lines and controls matching this case-insensitive regular expression"),
  report: z.enum(["changes", "snapshot", "none"]).optional().describe("What actions report about the page after acting: what changed since the last snapshot (default), the whole snapshot, or nothing"),
  tab: z.number().int().min(1).optional().describe("For switch_tab and close_tab: the tab's number from tabs. close_tab defaults to the current tab."),
  secret_file: z.string().optional().describe("For type and respond: path of a stored secret from the secret inventory. Its value is typed, or used as the sign-in password, without being returned."),
  accept: z.boolean().optional().describe("For respond: false dismisses or cancels; defaults to true"),
  files: z.array(z.string()).optional().describe("For respond to a file chooser: absolute paths of files on this computer"),
  timeout_seconds: z.number().min(1).max(60).optional().describe("For wait: seconds to wait for the text; defaults to 10"),
  key: z.string().optional().describe(BROWSER_KEYS),
  x: z.number().optional().describe("Horizontal tap position in screenshot pixels"),
  y: z.number().optional().describe("Vertical tap position in screenshot pixels"),
  delta_y: z.number().optional().describe("Vertical scroll distance in CSS pixels"),
  secret_label: z.string().optional().describe("Required label when clipboard_to_secret saves the browser clipboard without revealing it"),
  secret_scope: z.enum(["session", "project", "global"]).optional().describe("Secure-storage scope; defaults to session"),
  secret_env_hint: z.string().optional().describe("Optional environment variable name for the saved secret"),
  clear_clipboard: z.boolean().optional().describe("Clear the browser clipboard after saving; defaults to true"),
};

export type BrowserSessionToolArgs = z.infer<z.ZodObject<typeof BROWSER_SESSION_INPUT>>;

/**
 * Reads a stored secret the agent named by its file path. Only secrets this
 * chat may use are accepted, and a trailing newline is dropped.
 */
function readSecretForBrowser(ctx: Pick<AppToolContext, "getSessionId" | "getCwd">, filePath: string): string {
  const resolved = path.resolve(filePath);
  const secret = listAvailableSecureInputs(ctx.getSessionId(), ctx.getCwd?.())
    .find((candidate) => path.resolve(candidate.filePath) === resolved);
  if (!secret) throw new Error("secret_file must be a file path from this chat's secret inventory.");
  return fs.readFileSync(resolved, "utf8").replace(/\r?\n$/, "");
}

/** Where the page is after an action, and what it waits on. */
function pageStateText(state: { url: string; title: string; prompt?: string }): string {
  return [`Now at ${shortUrl(state.url)}${state.title ? ` (${state.title})` : ""}.`, state.prompt].filter(Boolean).join("\n");
}

/** Clipboard text longer than this comes back as a file instead of in the result. */
const CLIPBOARD_RESULT_LIMIT = 65_536;

/** Whether two field texts match once runs of whitespace count as one space. */
function sameText(a: string, b: string): boolean {
  const flat = (value: string) => value.replace(/\s+/g, " ").trim();
  return flat(a) === flat(b);
}

/**
 * What type reports about the field afterwards. Rich editors return their
 * text with paragraph breaks the typed text did not have, so text that
 * matches apart from whitespace is reported as a match, not echoed.
 */
function typedFieldText(value: string | undefined, typed: string, append: boolean): string {
  if (value === undefined) return "Typed, but the page replaced the field afterwards, so its text could not be read back.";
  if (!typed && !append) return value ? `Cleared, but the field holds ${JSON.stringify(value)}.` : "Cleared the field.";
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  if (append ? flat(value).endsWith(flat(typed)) : sameText(value, typed)) {
    return append ? "Typed. The field ends with the typed text." : "Typed. The field holds the typed text.";
  }
  return `Typed. The field now holds ${JSON.stringify(value)}.`;
}

function publishBrowserSessionState(
  ctx: Pick<AppToolContext, "getSessionId" | "send">,
  session: BrowserSessionSummary,
  fallbackUrl: string,
  active: boolean,
  runtimeRequired = false,
): void {
  ctx.send({
    type: "browser_session_state",
    profile: session.profile,
    browserProfile: session.browserProfile ?? session.profile,
    label: session.label,
    url: session.url || fallbackUrl,
    width: 430,
    height: 860,
    sessionId: session.sessionId || ctx.getSessionId(),
    active,
    ...(runtimeRequired ? { runtimeRequired: true } : {}),
  });
}

export function publishBrowserSessionCard(
  ctx: Pick<AppToolContext, "getSessionId" | "appendHistory" | "send">,
  session: BrowserSessionSummary,
  fallbackUrl: string,
  runtimeRequired = false,
): HistoryEntry | undefined {
  const url = session.url || fallbackUrl;
  const toolInput = {
    profile: session.profile,
    browserProfile: session.browserProfile ?? session.profile,
    label: session.label,
    url,
    width: 430,
    height: 860,
    ...(runtimeRequired ? { runtimeRequired: true } : {}),
  };
  const positioned = ctx.appendHistory?.({
    role: "browser_session",
    content: session.label,
    toolName: "BrowserSession",
    toolInput,
    timestamp: new Date().toISOString(),
  }) ?? undefined;
  ctx.send({
    type: "browser_session_open",
    ...toolInput,
    sessionId: ctx.getSessionId(),
    ...(positioned?.entryId ? { entryId: positioned.entryId } : {}),
    ...(positioned?.sessionSeq ? { sessionSeq: positioned.sessionSeq } : {}),
    ...(positioned?.revision ? { revision: positioned.revision } : {}),
    ...(positioned?.timestamp ? { timestamp: positioned.timestamp } : {}),
  });
  return positioned;
}

export async function handleBrowserSessionTool(
  ctx: AppToolContext,
  args: BrowserSessionToolArgs,
): Promise<McpMediaResult> {
  let browser: string | undefined;
  try {
    const result = await runBrowserSessionAction(ctx, args, (id) => { browser = id; });
    if (!browser) return result;
    const id = browser;
    // Name downloads that finished since the last result, then keep typed secrets out of everything.
    const notes = browserDownloadNotes(id);
    const content = result.content.map((part) => part.type === "text"
      ? { ...part, text: browserSessionManager.redact(id, part.text) }
      : part);
    return { ...result, content: notes ? [...content, { type: "text", text: notes }] : content };
  } catch (error) {
    const raw = error instanceof Error ? errorMessage(error) : "Browser session operation failed.";
    const message = browser ? browserSessionManager.redact(browser, raw) : raw;
    if (args.action === "open"
      && args.url
      && /No supported Chrome, Chromium, or Edge installation was found/.test(message)) {
      const profile = normalizeBrowserProfile(String(args.profile || ""));
      const session = {
        profile,
        label: String(args.label || profile).trim().slice(0, 80) || profile,
        running: false,
        sessionId: ctx.getSessionId(),
        url: normalizeBrowserUrl(args.url),
        title: "",
        lastUsedAt: new Date().toISOString(),
      };
      publishBrowserSessionState(ctx, session, args.url, true, true);
      publishBrowserSessionCard(ctx, session, args.url, true);
    }
    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }
}

/** Finished and canceled downloads no result has mentioned yet, as one line each. */
function browserDownloadNotes(browser: string): string {
  let downloads: BrowserDownload[];
  try { downloads = browserSessionManager.downloads(browser); } catch { return ""; }
  const lines: string[] = [];
  for (const download of downloads) {
    if (download.reported || download.state === "downloading") continue;
    download.reported = true;
    lines.push(download.state === "completed"
      ? `Downloaded ${download.name} to ${download.path ?? "the downloads folder"}.`
      : `The download of ${download.name} was canceled.`);
  }
  return lines.join("\n");
}

/**
 * Runs one BrowserSession action. [onBrowser] learns which browser it acts
 * on as soon as that is known, so the caller can redact and add notes even
 * when the action fails.
 */
async function runBrowserSessionAction(
  ctx: AppToolContext,
  args: BrowserSessionToolArgs,
  onBrowser: (id: string) => void,
): Promise<McpMediaResult> {
  const text = (...lines: string[]): McpMediaResult => ({ content: [{ type: "text", text: lines.filter(Boolean).join("\n") }] });
  if (args.action === "list") {
    await browserSessionManager.checkResponding();
    const listing = { profiles: browserSessionManager.list(), browsers: browserSessionManager.active() };
    return text(JSON.stringify(listing, null, 2));
  }

  const named = String(args.profile || "").trim();
  if (!named) throw new Error("BrowserSession requires a profile for this action.");
  // Open and clear take a profile name. Everything else acts on a browser:
  // this chat's own one on that profile, or the browser with that ID.
  const profile = args.action === "open" || args.action === "clear"
    ? named
    : browserSessionManager.resolve(named, ctx.getSessionId());
  if (args.action !== "open" && args.action !== "clear") onBrowser(profile);

  /**
   * The result of an action: [lead], where the page ended up, and what
   * changed since the last snapshot, after the page settles.
   */
  const afterAction = async (lead: string, browser = profile, loadMs = 10_000): Promise<McpMediaResult> => {
    const state = await browserSessionManager.pageState(browser, loadMs);
    const report = args.report ?? "changes";
    if (report === "none" || state.prompt) return text(lead, pageStateText(state));
    await browserSessionManager.settle(browser);
    try {
      const before = browserSessionManager.lastSnapshot(browser);
      const snapshot = await browserSessionManager.snapshot(browser);
      const page = report === "snapshot"
        ? `Page snapshot:\n${formatBrowserSnapshot(snapshot)}`
        : formatSnapshotChanges(before, snapshot);
      return text(lead, pageStateText(state), page);
    } catch (error) {
      return text(lead, pageStateText(state), `The page could not be read yet: ${errorMessage(error)}`);
    }
  };
  /** A short pause so a navigation or dialog the input starts has begun before reporting. */
  const settleInput = () => new Promise((resolve) => setTimeout(resolve, 300));
  const needRef = (action: string): string => {
    if (!args.ref) throw new Error(`BrowserSession ${action} requires an element ref from snapshot.`);
    return args.ref;
  };
  /** A tab number from tabs, or the current tab. */
  const tabId = (number: number | undefined): string => {
    const tabs = browserSessionManager.tabs(profile);
    if (number === undefined) return tabs.find((tab) => tab.active)?.id ?? "";
    const tab = tabs[number - 1];
    if (!tab) throw new Error(`There is no tab ${number}. This browser has ${tabs.length} tab${tabs.length === 1 ? "" : "s"}.`);
    return tab.id;
  };

  switch (args.action) {
    case "open": {
      if (!args.url) throw new Error("BrowserSession open requires a URL.");
      const sessionId = ctx.getSessionId();
      const session = await browserSessionManager.open(profile, args.url, {
        ...(args.label ? { label: args.label } : {}),
        ...(sessionId ? { sessionId } : {}),
        reuse: true,
      });
      onBrowser(session.profile);
      publishBrowserSessionState(ctx, session, args.url, true);
      return await afterAction(`Browser ${session.profile} (profile ${session.browserProfile}) is open.`, session.profile);
    }
    case "show": {
      const session = await browserSessionManager.status(profile);
      publishBrowserSessionState(ctx, session, session.url || "https://localhost/", true);
      publishBrowserSessionCard(ctx, session, session.url || "https://localhost/");
      return text(`A protected browser card for ${session.label} was sent to the phone.`);
    }
    case "status": {
      const session = await browserSessionManager.status(profile);
      publishBrowserSessionState(ctx, session, session.url || args.url || "https://localhost/", true);
      const prompt = browserSessionManager.pendingPrompt(profile);
      return text(JSON.stringify(prompt ? { ...session, waiting: prompt } : session, null, 2));
    }
    case "snapshot": {
      const before = browserSessionManager.lastSnapshot(profile);
      const snapshot = await browserSessionManager.snapshot(profile);
      const formatted = formatBrowserSnapshot(snapshot, args.find);
      // The agent already has an identical full snapshot, so say so instead of repeating it.
      if (!args.find && before && formatBrowserSnapshot(before) === formatted) {
        return text("The page has not changed since the last snapshot.");
      }
      return text(formatted);
    }
    case "screenshot": {
      const frame = await browserSessionManager.frame(profile);
      return {
        content: [
          { type: "image", data: frame.imageBase64, mimeType: frame.mimeType },
          {
            type: "text",
            text: `Viewport ${frame.width}x${frame.height} at ${shortUrl(frame.url)}. Tap takes x and y in these image pixels.`,
          },
        ],
      };
    }
    case "navigate":
      if (!args.url) throw new Error("BrowserSession navigate requires a URL.");
      await browserSessionManager.navigate(profile, args.url);
      return await afterAction("", profile, 15_000);
    case "back":
    case "forward":
      await browserSessionManager.phoneInput(profile, { action: args.action });
      await settleInput();
      return await afterAction("");
    case "click":
      await browserSessionManager.click(profile, needRef("click"));
      await settleInput();
      return await afterAction("Clicked.");
    case "hover":
      await browserSessionManager.hover(profile, needRef("hover"));
      return await afterAction("Hovered.");
    case "type": {
      const ref = needRef("type");
      const secret = args.secret_file ? readSecretForBrowser(ctx, args.secret_file) : undefined;
      const typed = secret ?? args.text;
      if (typeof typed !== "string") throw new Error("BrowserSession type requires text or secret_file.");
      if (secret !== undefined) browserSessionManager.rememberSecret(profile, secret);
      const value = await browserSessionManager.type(profile, ref, typed, { append: args.append, submit: args.submit });
      const lead = secret !== undefined
        ? "Typed the secret. Its value was not returned."
        : typedFieldText(value, typed, Boolean(args.append));
      if (args.submit) await settleInput();
      return await afterAction(args.submit ? `${lead} Pressed Enter.` : lead);
    }
    case "select": {
      if (typeof args.text !== "string") throw new Error("BrowserSession select requires text: the option's label or value.");
      const chosen = await browserSessionManager.select(profile, needRef("select"), args.text);
      return await afterAction(`Selected ${JSON.stringify(chosen.label)}.`);
    }
    case "respond": {
      const password = args.secret_file ? readSecretForBrowser(ctx, args.secret_file) : undefined;
      if (password !== undefined) browserSessionManager.rememberSecret(profile, password);
      await browserSessionManager.respond(profile, {
        accept: args.accept !== false,
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(args.files ? { files: args.files } : {}),
        ...(password !== undefined ? { password } : {}),
      });
      await settleInput();
      return await afterAction("Answered.");
    }
    case "wait": {
      if (!args.text) throw new Error("BrowserSession wait requires the text to wait for.");
      const seconds = args.timeout_seconds ?? 10;
      const found = await browserSessionManager.waitForText(profile, args.text, seconds * 1000);
      return await afterAction(found
        ? `${JSON.stringify(args.text)} is on the page.`
        : `${JSON.stringify(args.text)} did not appear within ${seconds}s.`);
    }
    case "tap":
      if (typeof args.x !== "number" || typeof args.y !== "number") {
        throw new Error("BrowserSession tap requires x and y from a screenshot.");
      }
      await browserSessionManager.tap(profile, args.x, args.y);
      await settleInput();
      return await afterAction("Tapped.");
    case "key":
      if (!args.key) throw new Error("BrowserSession key requires a supported key.");
      await browserSessionManager.key(profile, args.key);
      await settleInput();
      return await afterAction(`Pressed ${args.key}.`);
    case "scroll":
      await browserSessionManager.scroll(profile, Number(args.delta_y || 0));
      return await afterAction("Scrolled.");
    case "evaluate": {
      if (!args.script) throw new Error("BrowserSession evaluate requires a script.");
      const value = await browserSessionManager.evaluate(profile, args.script, args.ref);
      const limit = 20_000;
      return text(value.length > limit
        ? `${value.slice(0, limit)}\n(Result cut at ${limit} of ${value.length} characters. Return less, or a part at a time.)`
        : value);
    }
    case "tabs":
      return text(browserSessionManager.tabs(profile)
        .map((tab, index) => `${index + 1}${tab.active ? " (current)" : ""}: ${tab.title || "(untitled)"} ${shortUrl(tab.url)}`)
        .join("\n"));
    case "new_tab":
      if (!args.url) throw new Error("BrowserSession new_tab requires a URL.");
      await browserSessionManager.newTab(profile, args.url);
      return await afterAction("Opened a new tab.", profile, 15_000);
    case "switch_tab":
      if (args.tab === undefined) throw new Error("BrowserSession switch_tab requires tab, a number from tabs.");
      await browserSessionManager.switchTab(profile, tabId(args.tab));
      return await afterAction(`Switched to tab ${args.tab}.`);
    case "close_tab": {
      if (browserSessionManager.tabs(profile).length < 2) throw new Error("This is the browser's only tab. Use close to close the browser.");
      await browserSessionManager.closeTab(profile, tabId(args.tab));
      return text("Closed the tab.", pageStateText(await browserSessionManager.pageState(profile)));
    }
    case "downloads": {
      const downloads = browserSessionManager.downloads(profile);
      for (const download of downloads) if (download.state !== "downloading") download.reported = true;
      return text(downloads.length
        ? downloads.map((download) => `${download.name}: ${download.state}${download.path ? `, saved to ${download.path}` : ""}`).join("\n")
        : "Nothing has been downloaded in this browser.");
    }
    case "clipboard_read": {
      let clip = await browserSessionManager.readClipboard(profile);
      // Excel Online puts a placeholder on the clipboard while it fetches the cells.
      for (let attempt = 0; attempt < 10 && clip.startsWith("Retrieving data. Wait a few seconds"); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        clip = await browserSessionManager.readClipboard(profile);
      }
      if (clip.length <= CLIPBOARD_RESULT_LIMIT) return text(JSON.stringify({ profile, text: clip }));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "socketagent-clipboard-"));
      const file = path.join(dir, "clipboard.txt");
      fs.writeFileSync(file, browserSessionManager.redact(profile, clip), { mode: 0o600 });
      return text(`The clipboard holds ${clip.length} characters, too many to return. They were saved to ${file}.`);
    }
    case "clipboard_write":
      if (typeof args.text !== "string") {
        throw new Error("BrowserSession clipboard_write requires text.");
      }
      await browserSessionManager.writeClipboard(profile, args.text);
      return text(`Browser profile ${profile} clipboard updated.`);
    case "clipboard_to_secret": {
      const secretLabel = String(args.secret_label || "").trim();
      if (!secretLabel) {
        throw new Error("BrowserSession clipboard_to_secret requires secret_label.");
      }
      const value = await browserSessionManager.readClipboard(profile);
      if (!value) throw new Error("Browser clipboard is empty.");
      browserSessionManager.rememberSecret(profile, value);
      const saved = saveSecureInput({
        label: secretLabel,
        value,
        scope: args.secret_scope,
        envHint: args.secret_env_hint,
        sessionId: ctx.getSessionId(),
        cwd: ctx.getCwd?.(),
      });
      let clipboardCleared = false;
      if (args.clear_clipboard !== false) {
        try {
          await browserSessionManager.writeClipboard(profile, "");
          clipboardCleared = true;
        } catch {}
      }
      return text(
        "Browser clipboard saved directly to secure storage.",
        `Label: ${saved.label}`,
        `Secret ID: ${saved.secretId}`,
        `Scope: ${saved.scope}`,
        `File path: ${saved.filePath}`,
        `Suggested env var: ${saved.envHint}`,
        `Browser clipboard cleared: ${clipboardCleared ? "yes" : "no"}`,
        "The secret value was not returned to the agent or written to session history.",
      );
    }
    case "close": {
      let session: BrowserSessionSummary = {
        profile,
        label: args.label || profile,
        running: false,
      };
      try {
        session = await browserSessionManager.status(profile);
      } catch {}
      await browserSessionManager.close(profile);
      publishBrowserSessionState(ctx, session, session.url || args.url || "https://localhost/", false);
      return text(`Browser ${profile} was closed. Its profile and sign-ins stay saved.`);
    }
    case "clear": {
      const windows = browserSessionManager.active()
        .filter((browser) => browser.browserProfile === normalizeBrowserProfile(profile));
      if (windows.some((browser) => browser.sessionId && browser.sessionId !== ctx.getSessionId())) {
        throw new Error(`Browser profile ${profile} is open in another chat. Close it there first.`);
      }
      await browserSessionManager.clear(profile);
      for (const browser of windows) {
        publishBrowserSessionState(ctx, browser, browser.url || "https://localhost/", false);
      }
      return text(`Browser profile ${profile} and its saved browsing state were deleted.`);
    }
  }
}

export async function handlePrivateIntegrationAuthTool(
  ctx: AppToolContext,
  integration: string,
): Promise<McpTextResult> {
  if (!ctx.requestPluginAuthorization) {
    return {
      content: [{
        type: "text",
        text: "Private integration authorization is unavailable in this session.",
      }],
      isError: true,
    };
  }
  try {
    const success = await ctx.requestPluginAuthorization(integration);
    return {
      content: [{
        type: "text",
        text: success
          ? `${integration} authorization completed.`
          : `${integration} authorization was cancelled, timed out, or could not be validated.`,
      }],
      ...(success ? {} : { isError: true }),
    };
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: error instanceof Error
          ? errorMessage(error)
          : "Private integration authorization failed.",
      }],
      isError: true,
    };
  }
}

export interface ReminderArgs {
  title: string;
  body?: string;
  scheduledTime: string;
}

export interface NotifyUserArgs {
  title: string;
  body?: string;
}

export interface ScheduleTaskArgs {
  linkToSession?: boolean;
  /** Send the prompt into this session when due instead of starting a run. Implies linkToSession. */
  inSession?: boolean;
  name?: string;
  prompt: string;
  /** Required unless inSession, which uses this session's folder. */
  cwd?: string;
  backend?: Backend;
  codexDriver?: CodexDriver;
  model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "max" | "xhigh" | "ultra";
  permissionMode?: string;
  scheduledTime: string;
  recurrenceType?: "once" | "daily" | "weekly" | "monthly" | "custom";
  customIntervalMs?: number;
  daysOfWeek?: number[];
  /** Carry summaries from the two most recent runs into a fresh session. */
  reuseSession?: boolean;
  notificationMode?: "completion" | "quiet";
}

export interface MonitorArgs {
  command?: string;
  description?: string;
  timeoutSeconds?: number;
  taskId?: string;
  enabled?: boolean;
}

export interface TaskBatchItem {
  task_id?: string;
  subject?: string;
  description?: string;
  active_form?: string;
  status?: "pending" | "in_progress" | "completed";
  owner?: string;
  blocked_by?: string[];
  blocks?: string[];
}

export interface TaskBatchArgs {
  mode: "replace" | "upsert" | "delete" | "clear_completed" | "list";
  tasks?: TaskBatchItem[];
  task_ids?: string[];
}

export interface ReportSubagentAssignmentArgs {
  agent_path: string;
  prompt: string;
}

export interface RememberArgs {
  action: "search" | "search_all" | "list" | "get" | "context" | "runs";
  source_id?: string;
  query?: string;
  session_seq?: number;
  entry_id?: string;
  before?: number;
  after?: number;
  direction?: "before" | "after";
  roles?: Array<
    "user" | "assistant" | "tool_call" | "tool_result" | "thinking"
    | "task_state" | "run_boundary" | "monitor" | "question"
    | "secure_input" | "html_plan"
  >;
  tool_name?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
  max_chars?: number;
}

const SOCKETAGENT_TASK_SOURCE = "socketagent_tasks";
const TASK_BATCH_LIMIT = 200;

export async function handleReportSubagentAssignmentTool(
  ctx: AppToolContext,
  args: ReportSubagentAssignmentArgs,
): Promise<McpTextResult> {
  const agentPath = String(args.agent_path || "").trim();
  const prompt = String(args.prompt || "").trim();
  if (!agentPath || !prompt) {
    return {
      content: [{ type: "text", text: "Both agent_path and prompt are required." }],
      isError: true,
    };
  }
  if (!ctx.reportSubagentAssignment) {
    return {
      content: [{ type: "text", text: "Subagent assignment reporting is unavailable in this session." }],
      isError: true,
    };
  }
  if (!ctx.reportSubagentAssignment(agentPath, prompt)) {
    return {
      content: [{ type: "text", text: `No active SocketAgent subagent matches ${agentPath}.` }],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text: "Assignment attached to the subagent card." }],
  };
}

function batchTaskId(existingIds: Set<string>): string {
  while (true) {
    const candidate = `sa-${crypto.randomUUID().slice(0, 12)}`;
    if (!existingIds.has(candidate)) return candidate;
  }
}

function boundedTaskText(
  value: unknown,
  field: string,
  max: number,
  required = false,
): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`);
    return undefined;
  }
  const text = String(value).trim();
  if (!text && required) throw new Error(`${field} is required`);
  if (text.length > max) throw new Error(`${field} must be ${max} characters or fewer`);
  return text || undefined;
}

function taskBatchView(task: Record<string, unknown>): Record<string, unknown> {
  return {
    task_id: String(task.id || task.taskId || ""),
    subject: String(task.content || ""),
    description: String(task.description || ""),
    active_form: String(task.activeForm || task.content || ""),
    status: String(task.status || "pending"),
    ...(task.owner ? { owner: String(task.owner) } : {}),
    blocked_by: Array.isArray(task.blockedBy) ? task.blockedBy.map(String) : [],
    blocks: Array.isArray(task.blocks) ? task.blocks.map(String) : [],
  };
}

function taskFromBatchItem(
  item: TaskBatchItem,
  id: string,
  previous?: Record<string, unknown>,
): Record<string, unknown> {
  const subject = boundedTaskText(
    item.subject ?? previous?.content,
    "subject",
    500,
    true,
  )!;
  const description = boundedTaskText(
    item.description ?? previous?.description,
    "description",
    10_000,
  );
  const activeForm = boundedTaskText(
    item.active_form ?? previous?.activeForm ?? subject,
    "active_form",
    500,
  ) || subject;
  const status = item.status || previous?.status || "pending";
  const owner = boundedTaskText(item.owner ?? previous?.owner, "owner", 500);
  const blockedBy = unknownArray(item.blocked_by ?? previous?.blockedBy)
    .map(String)
    .filter(Boolean)
    .slice(0, TASK_BATCH_LIMIT);
  const blocks = unknownArray(item.blocks ?? previous?.blocks)
    .map(String)
    .filter(Boolean)
    .slice(0, TASK_BATCH_LIMIT);
  return {
    ...(previous || {}),
    id,
    taskId: id,
    content: subject,
    activeForm,
    status,
    source: SOCKETAGENT_TASK_SOURCE,
    ...(description ? { description } : {}),
    ...(owner ? { owner } : {}),
    blockedBy,
    blocks,
  };
}

export async function handleTaskBatchTool(
  ctx: AppToolContext,
  args: TaskBatchArgs,
): Promise<McpTextResult> {
  const sessionId = ctx.getSessionId();
  if (!sessionId) {
    return {
      content: [{ type: "text", text: "TaskBatch requires an active SocketAgent session." }],
      isError: true,
    };
  }
  try {
    const current = unknownArray(getTodos(sessionId)).filter(isRecord);
    const otherTasks = current.filter(
      (task) => task?.source !== SOCKETAGENT_TASK_SOURCE,
    );
    let managed = current
      .filter((task) => task?.source === SOCKETAGENT_TASK_SOURCE)
      .map((task) => ({ ...task }));
    const existingIds = new Set(
      managed.map((task) => String(task.id || task.taskId || "")).filter(Boolean),
    );
    const items = args.tasks || [];
    if (items.length > TASK_BATCH_LIMIT) {
      throw new Error(`TaskBatch accepts at most ${TASK_BATCH_LIMIT} tasks per call`);
    }

    switch (args.mode) {
      case "replace":
      {
        const requestedIds = new Set<string>();
        managed = items.map((item) => {
          const requestedId = boundedTaskText(item.task_id, "task_id", 200);
          if (requestedId && requestedIds.has(requestedId)) {
            throw new Error(`Duplicate SocketAgent task id: ${requestedId}`);
          }
          if (requestedId) requestedIds.add(requestedId);
          const id = requestedId || batchTaskId(existingIds);
          if (existingIds.has(id) && !requestedId) {
            throw new Error("Could not allocate a unique task id");
          }
          existingIds.add(id);
          return taskFromBatchItem(item, id);
        });
        break;
      }
      case "upsert":
      {
        const requestedIds = new Set<string>();
        for (const item of items) {
          const requestedId = boundedTaskText(item.task_id, "task_id", 200);
          if (requestedId && requestedIds.has(requestedId)) {
            throw new Error(`Duplicate SocketAgent task id: ${requestedId}`);
          }
          if (requestedId) requestedIds.add(requestedId);
          const index = requestedId
            ? managed.findIndex(
                (task) => String(task.id || task.taskId || "") === requestedId,
              )
            : -1;
          if (requestedId && index < 0) {
            throw new Error(`Unknown SocketAgent task id: ${requestedId}`);
          }
          const id = requestedId || batchTaskId(existingIds);
          existingIds.add(id);
          const updated = taskFromBatchItem(
            item,
            id,
            index >= 0 ? managed[index] : undefined,
          );
          if (index >= 0) managed[index] = updated;
          else managed.push(updated);
        }
        break;
      }
      case "delete": {
        const ids = new Set((args.task_ids || []).map(String).filter(Boolean));
        if (ids.size > TASK_BATCH_LIMIT) {
          throw new Error(`TaskBatch accepts at most ${TASK_BATCH_LIMIT} task_ids per call`);
        }
        managed = managed.filter(
          (task) => !ids.has(String(task.id || task.taskId || "")),
        );
        break;
      }
      case "clear_completed":
        managed = managed.filter((task) => task.status !== "completed");
        break;
      case "list":
        break;
      default:
        throw new Error(`Unsupported TaskBatch mode: ${String(args.mode)}`);
    }

    let next = [...otherTasks, ...managed];
    if (args.mode !== "list" && JSON.stringify(next) !== JSON.stringify(current)) {
      next = saveTodos(sessionId, next);
      ctx.appendHistory?.({
        role: "todos_update",
        content: JSON.stringify(next),
        timestamp: new Date().toISOString(),
      });
      ctx.send({
        type: "todos",
        todos: next,
        sessionId,
      });
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          mode: args.mode,
          count: managed.length,
          tasks: managed.map(taskBatchView),
        }, null, 2),
      }],
    };
  } catch (error: unknown) {
    return {
      content: [{
        type: "text",
        text: `TaskBatch error: ${errorMessage(error) || String(error)}`,
      }],
      isError: true,
    };
  }
}

function delegatedAgentSummary(
  record: DelegatedAgentRecord,
  includeResult = true,
): Record<string, unknown> {
  const latestRun = record.runs.at(-1);
  const result = latestRun?.result;
  return {
    delegation_id: record.delegationId,
    session_id: record.childSessionId || null,
    backend: record.backend,
    cwd: record.cwd,
    label: record.label,
    status: record.status,
    lifetime: record.lifetime || "permanent",
    ...(record.childExpiredAt ? { child_expired_at: record.childExpiredAt } : {}),
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    run_count: record.runs.length,
    ...(latestRun ? {
      latest_run: {
        run_id: latestRun.runId,
        run_number: latestRun.runNumber,
        status: latestRun.status,
        started_at: latestRun.startedAt,
        completed_at: latestRun.completedAt || null,
        result: includeResult && result
          ? (result.length <= 12_000 ? result : `${result.slice(0, 12_000)}\n[truncated]`)
          : null,
        error: latestRun.error || null,
        report_status: latestRun.reportStatus || null,
      },
    } : {}),
  };
}

export async function handleAgentSessionTool(
  ctx: AppToolContext,
  args: AgentSessionToolArgs,
): Promise<McpTextResult> {
  if (!ctx.manageAgentSession) {
    return {
      content: [{ type: "text", text: "AgentSession is unavailable because this SocketAgent session is not attached to the delegation runtime." }],
      isError: true,
    };
  }
  try {
    const response = await ctx.manageAgentSession(args);
    if (response.delegations) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            response.delegations.map((record) => delegatedAgentSummary(record, false)),
            null,
            2,
          ),
        }],
      };
    }
    if (response.tail) {
      return {
        content: [{
          type: "text",
          text: `${response.message || "Recent delegated agent activity."}\n${JSON.stringify(response.tail, null, 2)}`,
        }],
      };
    }
    if (!response.delegation) {
      return {
        content: [{ type: "text", text: response.message || "AgentSession request completed." }],
      };
    }
    const record = response.delegation;
    const summary = delegatedAgentSummary(record);
    const guidance = response.action === "start"
      ? `\nUse action="message" with session_id="${record.childSessionId}" for follow-ups or added context, including while it is running; running-child messages are injected at the next safe boundary. SocketAgent will automatically continue this supervising session with the child's result when it finishes, even if this turn has already ended. Do not poll or keep this turn open merely to wait; continue other useful work or finish the turn. Use action="tail" only when you actually need interim progress.`
      : "";
    return {
      content: [{
        type: "text",
        text: `${response.message || "AgentSession request completed."}\n${JSON.stringify(summary, null, 2)}${guidance}`,
      }],
    };
  } catch (err: unknown) {
    return {
      content: [{ type: "text", text: `AgentSession error: ${errorMessage(err) || String(err)}` }],
      isError: true,
    };
  }
}

/**
 * A `pgrep -f 'literal'` watcher sees the literal in its own parent shell's
 * argv and therefore never finishes. Bracketed patterns such as `[f]oo` are
 * safe because the regex matches the target argv but not its own source text.
 */
export function monitorCommandHasSelfMatchingPgrep(command: string): boolean {
  const pgrepPattern = /\bpgrep\s+((?:(?:-[A-Za-z]+|--full)\s+)*)(["'])(.*?)\2/g;
  for (const match of command.matchAll(pgrepPattern)) {
    const flags = match[1] || "";
    if (!flags.includes("--full") && !/(?:^|\s)-[A-Za-z]*f[A-Za-z]*(?:\s|$)/.test(flags)) {
      continue;
    }
    try {
      if (new RegExp(match[3]).test(match[3])) return true;
    } catch {
      // Let the shell report malformed regex syntax rather than guessing.
    }
  }
  return false;
}

export interface SearchSkillsArgs {
  query?: string;
  limit?: number;
}

export interface ReadSkillArgs {
  name?: string;
  filePath?: string;
}

export type RequestSecureInputArgs = SecureInputRequestArgs;

export interface HtmlPlanArgs {
  title: string;
  html: string;
  plan_id?: string;
}

interface AppMonitorState {
  ctx: AppToolContext;
  record: DurableMonitorRecord;
  description: string;
  outputFile: string;
  lastSize: number;
  agentReadOffset: number;
  agentPendingEnd: number;
  readerInterval: ReturnType<typeof setInterval> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  flushPromise: Promise<boolean> | null;
  outputBuffer: string[];
  completing: boolean;
}

const appMonitors: Map<string, AppMonitorState> = new Map();

export async function handleHtmlPlanTool(
  ctx: AppToolContext,
  args: HtmlPlanArgs,
): Promise<McpTextResult> {
  try {
    const sessionId = ctx.getSessionId();
    const saved = saveHtmlPlan({
      sessionId,
      title: args.title,
      html: args.html,
      planId: args.plan_id,
    });
    removeHtmlPlanHistoryEntries(sessionId, saved.planId);
    const positioned = ctx.appendHistory?.({
      role: "html_plan",
      content: saved.title,
      toolName: "HtmlPlan",
      toolInput: { ...saved },
      toolUseId: `html_plan_${saved.planId}`,
      timestamp: saved.updatedAt,
    }) ?? undefined;
    ctx.send({
      type: "html_plan",
      ...saved,
      ...(positioned?.entryId ? { entryId: positioned.entryId } : {}),
      ...(positioned?.sessionSeq ? { sessionSeq: positioned.sessionSeq } : {}),
      ...(positioned?.revision ? { revision: positioned.revision } : {}),
    });
    return {
      content: [{
        type: "text",
        text: `HTML plan presented to the user. Plan ID: ${saved.planId}. Reuse this plan_id to update it instead of creating another plan.`,
      }],
    };
  } catch (e: unknown) {
    return {
      content: [{ type: "text", text: `HTML plan error: ${errorMessage(e) || String(e)}` }],
      isError: true,
    };
  }
}

function appendVisibleToolHistory(
  ctx: AppToolContext,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolOutput: string,
  extra: Record<string, unknown> = {},
): void {
  if (!ctx.appendHistory) return;
  const toolUseId = `mcp_${toolName}_${crypto.randomUUID()}`;
  const timestamp = new Date().toISOString();
  ctx.appendHistory({
    role: "tool_call",
    content: JSON.stringify(toolInput),
    toolName,
    toolInput,
    toolUseId,
    timestamp,
    ...extra,
  });
  ctx.appendHistory({
    role: "tool_result",
    content: toolOutput,
    toolUseId,
    toolOutput,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function sizeLabel(bytes: number): string {
  return bytes > 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

export async function handleSpeakTool(
  ctx: AppToolContext,
  args: { text: string },
): Promise<McpTextResult> {
  try {
    console.log(`[MCP:Speak] Called with ${args.text.length} chars`);
    ctx.send({
      type: "speak",
      text: args.text,
      sessionId: ctx.getSessionId(),
    });

    if (ctx.getTtsEngine() === "kokoro_server") {
      try {
        const wavBuffer = generateKokoroAudio(args.text, ctx.getKokoroVoice(), ctx.getKokoroSpeed());
        if (wavBuffer) {
          ctx.send({
            type: "tts_audio",
            audioData: wavBuffer.toString("base64"),
            text: args.text,
            sessionId: ctx.getSessionId(),
          });
        }
      } catch (e) {
        console.error("[KokoroTTS] Error generating audio:", e);
      }
    }

    console.log("[MCP:Speak] Returning result");
    const resultText = "Speaking to user.";
    return { content: [{ type: "text", text: resultText }] };
  } catch (e: unknown) {
    console.error(`[MCP:Speak] Error: ${errorMessage(e)}`, e instanceof Error ? e.stack : undefined);
    return { content: [{ type: "text", text: `Speak error: ${errorMessage(e)}` }], isError: true };
  }
}

export async function handleSendFileTool(
  ctx: AppToolContext,
  args: { file_path: string },
): Promise<McpTextResult> {
  try {
    const filePath = args.file_path;
    console.log(`[MCP:SendFile] Called with path=${filePath}`);
    if (!fs.existsSync(filePath)) {
      return { content: [{ type: "text", text: `File not found: ${filePath}` }] };
    }
    const sourceStat = fs.statSync(filePath);
    if (!sourceStat.isFile()) {
      return { content: [{ type: "text", text: `Not a file: ${filePath}` }], isError: true };
    }
    const fileName = path.basename(filePath);
    const sessionId = ctx.getSessionId();
    // This identifies one delivery, not the underlying path/content. Reusing
    // a deterministic path hash made a later card inherit an earlier card's
    // downloaded state whenever the file had not changed.
    const fileId = `send_${crypto.randomUUID()}`;
    const fileDeliveryPath = await snapshotSendFile(filePath, fileId);
    const stat = fs.statSync(fileDeliveryPath);
    const fileVersion = fileTransferVersion(stat);
    const advertisedAtMs = Date.now();

    // Tool calls are normally persisted before their handler runs. Keep a
    // short asynchronous retry window for SDKs that deliver those events in
    // the opposite order, without delaying the tool result.
    const sendAvailability = (entry?: HistoryEntry): void => {
      ctx.send({
        type: "file",
        fileId,
        fileName,
        filePath,
        downloadPath: fileDeliveryPath,
        fileSize: stat.size,
        fileVersion,
        sessionId,
        ...(entry?.toolUseId ? { toolUseId: entry.toolUseId } : {}),
        ...(entry?.entryId ? { entryId: entry.entryId } : {}),
      });
    };
    const persistDelivery = (attempt = 0): HistoryEntry | undefined => {
      let attachedEntry: HistoryEntry | undefined;
      try {
        attachedEntry = attachSendFileDeliveryToHistory(sessionId, {
          filePath,
          fileDeliveryPath,
          fileId,
          fileName,
          fileSize: stat.size,
          fileVersion,
          advertisedAtMs,
        });
      } catch (error: unknown) {
        console.error(
          `[MCP:SendFile] Could not persist delivery metadata: ${errorMessage(error) || String(error)}`,
        );
      }
      if (attachedEntry) {
        // When the first attempt raced the SDK's canonical tool event, send a
        // second, exactly-addressed registration once that identity exists.
        if (attempt > 0) sendAvailability(attachedEntry);
        return attachedEntry;
      }
      if (attempt < 8) {
        const timer = setTimeout(
          () => persistDelivery(attempt + 1),
          50 * (attempt + 1),
        );
        timer.unref?.();
      }
      return undefined;
    };
    const attachedEntry = sessionId ? persistDelivery() : undefined;
    sendAvailability(attachedEntry);

    const sizeStr = sizeLabel(stat.size);
    console.log(`[MCP:SendFile] Returning result for ${fileName} (${sizeStr})`);
    const resultText = `File ready for download: ${fileName} (${sizeStr})`;
    // The Claude SDK and Codex app-server both persist their own canonical
    // tool_call/tool_result pair. Writing another synthetic pair here made
    // the same card occupy two history offsets and move across page loads.
    return { content: [{ type: "text", text: resultText }] };
  } catch (e: unknown) {
    console.error(`[MCP:SendFile] Error: ${errorMessage(e)}`, e instanceof Error ? e.stack : undefined);
    return { content: [{ type: "text", text: `SendFile error: ${errorMessage(e)}` }], isError: true };
  }
}

/**
 * Delivers text to a session as its next message: injected at a safe point
 * mid-run, or started as a new turn when the session is idle. index.ts
 * registers its runSessionReport here at startup.
 */
export type SessionReporter = (sessionId: string, text: string, messageId: string, reason: string) => Promise<void>;
let sessionReporter: SessionReporter | undefined;
export function setSessionReporter(reporter: SessionReporter): void {
  sessionReporter = reporter;
}

/**
 * Reports to a session, and retries for ten minutes while it compacts,
 * restarts or is busy starting up.
 */
export function reportToSession(
  sessionId: string,
  text: string,
  messageId: string,
  reason: string,
  retryMs = 15_000,
  giveUpAt = Date.now() + 10 * 60_000,
): void {
  if (!sessionReporter || !sessionId) {
    console.warn(`[Report] No way to tell session ${sessionId || "(none)"} about ${messageId}`);
    return;
  }
  sessionReporter(sessionId, text, messageId, reason).catch((error: unknown) => {
    if (Date.now() >= giveUpAt) {
      console.warn(`[Report] Gave up telling ${sessionId} about ${messageId}: ${errorMessage(error)}`);
      return;
    }
    setTimeout(() => reportToSession(sessionId, text, messageId, reason, retryMs, giveUpAt), retryMs).unref();
  });
}

/**
 * Shows the secure input card and returns at once, like an async question.
 * The agent keeps working; when the user saves, declines or lets the card
 * expire, the outcome arrives in the session as a new message.
 */
export async function handleRequestSecureInputTool(
  ctx: AppToolContext,
  args: RequestSecureInputArgs,
): Promise<McpTextResult> {
  const label = (args.label || "").trim() || "Secret";
  let requestId = "";
  let finalStatus: SecureInputRequestStatus = "pending";
  const request = requestSecureInput(
    (msg) => ctx.send(msg),
    {
      label,
      reason: args.reason,
      envHint: args.envHint,
      scope: args.scope,
      timeoutSeconds: args.timeoutSeconds,
    },
    ctx.getSessionId(),
    ctx.getCwd?.(),
    (request, status: SecureInputRequestStatus) => {
      requestId = String(request.requestId || "");
      finalStatus = status;
      if (!ctx.appendHistory) return;
      const reason = String(request.reason || "");
      ctx.appendHistory({
        role: "secure_input",
        content: reason,
        questionId: requestId,
        answered: status !== "pending",
        status,
        toolInput: {
          label: String(request.label || label),
          reason,
          envHint: String(request.envHint || ""),
          scope: String(request.scope || "session"),
          multiline: request.multiline === true,
          status,
        },
        timestamp: new Date().toISOString(),
      });
    },
  );
  request.then(
    (saved) => {
      const resultText = [
        `[Secure input] The user saved "${saved.label}".`,
        `Secret ID: ${saved.secretId}`,
        `Scope: ${saved.scope}`,
        `File path: ${saved.filePath}`,
        `Suggested env var: ${saved.envHint}`,
        "",
        "Use the file path or suggested env var name in commands. Do not print the secret value.",
      ].join("\n");
      appendVisibleToolHistory(
        ctx,
        "RequestSecureInput",
        { label, reason: args.reason || "", scope: saved.scope, envHint: saved.envHint },
        resultText,
      );
      reportToSession(ctx.getSessionId(), resultText, `secure-input:${requestId}`, "secure input");
    },
    (error: unknown) => {
      const text = finalStatus === "cancelled"
        ? `[Secure input] The user declined to enter "${label}".`
        : finalStatus === "expired"
          ? `[Secure input] The request for "${label}" expired before the user answered. Ask again if you still need it.`
          : `[Secure input] The request for "${label}" failed: ${errorMessage(error) || error}`;
      reportToSession(ctx.getSessionId(), text, `secure-input:${requestId}`, "secure input");
    },
  );
  return {
    content: [{
      type: "text",
      text: [
        `The secure input card for "${label}" is on the user's phone. This tool does not wait for it.`,
        "Keep working on anything that doesn't need this secret. When the user saves, declines or lets it expire,"
          + " a message starting with [Secure input] arrives in this session with the outcome and, if saved, the file path.",
        "If nothing else is left to do, end your turn; the message continues the session.",
      ].join(" "),
    }],
  };
}

export async function handleScheduleReminderTool(
  ctx: AppToolContext,
  args: ReminderArgs,
): Promise<McpTextResult> {
  const scheduledDate = new Date(args.scheduledTime);
  if (isNaN(scheduledDate.getTime())) {
    return { content: [{ type: "text", text: `Invalid date format: ${args.scheduledTime}. Use ISO 8601 format.` }] };
  }
  if (scheduledDate.getTime() <= Date.now()) {
    return { content: [{ type: "text", text: "Scheduled time is in the past. Please provide a future time." }] };
  }

  const hash = crypto.createHash("md5").update(`${args.title}:${args.scheduledTime}`).digest();
  const notificationId = Math.abs(hash.readInt32BE(0));

  ctx.send({
    type: "reminder",
    title: args.title,
    body: args.body || "",
    scheduledTime: args.scheduledTime,
    notificationId,
    sessionId: ctx.getSessionId(),
  });

  const when = scheduledDate.toLocaleString();
  return { content: [{ type: "text", text: `Reminder scheduled: "${args.title}" at ${when}` }] };
}

export async function handleNotifyUserTool(
  ctx: AppToolContext,
  args: NotifyUserArgs,
): Promise<McpTextResult> {
  const title = args.title.trim();
  const body = (args.body || "").trim();
  if (!title) {
    return { content: [{ type: "text", text: "NotifyUser error: title is required" }], isError: true };
  }

  const eventId = `tool_notification:${ctx.getSessionId() || "none"}:${crypto.randomUUID()}`;
  const fromScheduledTask = getScheduledTaskSessionIds().has(ctx.getSessionId());

  ctx.send({
    type: "scheduled_task_notification",
    title,
    body,
    sessionId: ctx.getSessionId(),
    status: "manual",
    kind: "tool_notification",
    eventId,
    ...(fromScheduledTask ? { navigationTarget: "scheduled_tasks" } : {}),
    // The tool handler owns delivery. Headless task forwarding must not send
    // this same event through FCM a second time.
    fcmDispatched: true,
  });
  sendPushNotification({
    title,
    body,
    sessionId: ctx.getSessionId(),
    status: "manual",
    kind: "tool_notification",
    data: {
      eventId,
      ...(fromScheduledTask ? { navigationTarget: "scheduled_tasks" } : {}),
    },
    showNotification: false,
  }).then((result) => {
    if (result.attempted > 0) {
      console.log(`[Push] FCM sent ${result.sent}/${result.attempted} for NotifyUser session=${ctx.getSessionId() || "none"}`);
    }
  }).catch((err: unknown) => {
    console.warn(`[Push] NotifyUser push error: ${errorMessage(err)}`);
  });
  ctx.appendHistory?.({
    role: "notification",
    entryId: eventId,
    content: body ? `${title}\n${body}` : title,
    status: "manual",
    toolInput: {
      kind: "notify_user",
      title,
      body,
    },
    timestamp: new Date().toISOString(),
  });

  return { content: [{ type: "text", text: `Notification sent: "${title}"` }] };
}

export async function handleScheduleTaskTool(
  ctx: AppToolContext,
  args: ScheduleTaskArgs,
): Promise<McpTextResult> {
  const schedule = parseSchedule(args.scheduledTime, {
    type: args.recurrenceType || "once",
    intervalMs: args.customIntervalMs,
    daysOfWeek: args.daysOfWeek,
  });
  if ("error" in schedule) {
    return { isError: true, content: [{ type: "text", text: `${schedule.error}. Use an ISO 8601 time and, for custom, an interval of at least 60000 ms.` }] };
  }
  const scheduledDate = new Date(schedule.scheduledTime);
  if (scheduledDate.getTime() <= Date.now()) {
    return { content: [{ type: "text", text: "Scheduled time is in the past. Please provide a future time." }] };
  }
  const cwd = args.cwd || (args.inSession ? ctx.getCwd?.() : undefined);
  if (!cwd) {
    return { isError: true, content: [{ type: "text", text: "Give cwd, the folder the scheduled run works in." }] };
  }
  if (!fs.existsSync(cwd)) {
    return { isError: true, content: [{ type: "text", text: `Folder not found on this computer: ${cwd}` }] };
  }
  const linkToSession = args.linkToSession || args.inSession;

  // A scheduled run's session ends with the run, so a follow-up it links
  // reports to the session that started the chain. Other sessions, including
  // delegated agents, link to themselves.
  const currentSessionId = ctx.getSessionId();
  const linksToSupervisor = Boolean(currentSessionId) &&
    getScheduledTaskSessionIds().has(currentSessionId);
  const linkedSessionId = !linkToSession
    ? undefined
    : linksToSupervisor
      ? ctx.getDelegationSupervisorSessionId?.() || currentSessionId
      : currentSessionId;
  if (linkToSession && !linkedSessionId) {
    return { isError: true, content: [{ type: "text", text: "This task cannot be linked until the current session has an ID." }] };
  }

  const recurrence = schedule.recurrence;
  const backend = args.backend || ctx.getBackend?.() || "claude";
  // A scheduled run is a session this agent starts later, so it is capped at
  // the agent's mode now. An in-session prompt starts no run and needs none.
  let permissionMode: string | undefined;
  if (args.permissionMode || !args.inSession) {
    try {
      permissionMode = startPermissionMode({
        callerMode: ctx.getPermissionMode?.(),
        backend,
        requested: args.permissionMode,
      });
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  }
  const task: ScheduledTask = {
    id: crypto.randomUUID(),
    ...(args.name?.trim() ? { name: args.name.trim() } : {}),
    prompt: args.prompt,
    cwd,
    backend,
    ...(backend === "codex"
      ? { codexDriver: "app-server" as const }
      : {}),
    ...(args.model?.trim() ? { model: args.model.trim() } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    scheduledTime: schedule.scheduledTime,
    createdAt: new Date().toISOString(),
    status: "pending",
    createdBySessionId:
      ctx.getDelegationSupervisorSessionId?.() ||
      ctx.getSessionId() ||
      undefined,
    ...(linkedSessionId ? { linkedSessionId } : {}),
    ...(args.inSession ? { inSession: true } : {}),
    recurrence,
    reuseSession: args.reuseSession || false,
    notificationMode: args.notificationMode === "quiet" ? "quiet" : "completion",
    runCount: 0,
    runs: [],
  };
  saveScheduledTask(task);

  ctx.send({
    type: "scheduled_task_update",
    task,
  });

  const when = scheduledDate.toLocaleString();
  const recurrenceLabel = recurrence ? ` (recurring: ${recurrence.type})` : "";
  const notificationLabel = (task.notificationMode === "quiet" && !args.inSession ? " Quiet mode is on." : "")
    + (!linkedSessionId
      ? ""
      : args.inSession
        ? linkedSessionId === currentSessionId
          ? " The prompt will arrive in this session as a message, with no separate run."
          : ` The prompt will arrive in session ${linkedSessionId}, which started this scheduled chain, as a message.`
      : linkedSessionId === currentSessionId
        ? " Results will return to this session and continue its agent."
        : ` Results will return to session ${linkedSessionId}, which started this scheduled chain, and continue its agent.`);
  const label = task.name ? `"${task.name}"` : "Task";
  return { content: [{ type: "text", text: `${label} scheduled for ${when}${recurrenceLabel}${args.inSession ? "" : ` in ${cwd}`}.${notificationLabel}\n"${args.prompt.slice(0, 300)}"` }] };
}

function codexSkillsForContext(ctx: AppToolContext): SkillEntry[] {
  return listSkills(ctx.getCwd?.()).filter((skill) => skill.agent === "codex" && skill.format === "skill");
}

function skillSummary(skill: SkillEntry): string {
  const description = skill.description ? ` - ${skill.description}` : "";
  return `${skill.name} (${skill.scope})${description}\npath: ${skill.filePath}`;
}

function rememberEntryView(entry: HistoryEntry, fieldLimit: number): Record<string, unknown> {
  const bounded = (value: unknown): string | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length > fieldLimit
      ? `${text.slice(0, fieldLimit)}\n…[truncated ${text.length - fieldLimit} characters]`
      : text;
  };
  const content = bounded(entry.content);
  const toolInput = bounded(entry.toolInput);
  const toolOutput = bounded(entry.toolOutput);
  return {
    session_seq: entry.sessionSeq,
    entry_id: entry.entryId,
    revision: entry.revision,
    timestamp: entry.timestamp,
    role: entry.role,
    ...(entry.toolName ? { tool_name: entry.toolName } : {}),
    ...(content ? { content } : {}),
    ...(toolInput ? { tool_input: toolInput } : {}),
    ...(toolOutput ? { tool_output: toolOutput } : {}),
    ...(entry.status ? { status: entry.status } : {}),
    ...(entry.runId ? { run_id: entry.runId } : {}),
    ...(entry.runDurationMs !== undefined ? { run_duration_ms: entry.runDurationMs } : {}),
  };
}

function rememberResult(payload: unknown, maxChars: number): McpTextResult {
  const serialized = JSON.stringify(payload, null, 2);
  if (serialized.length <= maxChars) {
    return { content: [{ type: "text", text: serialized }] };
  }
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        truncated: true,
        returned_characters: maxChars,
        note: "Narrow the search or request fewer surrounding entries.",
        preview: serialized.slice(0, maxChars),
      }, null, 2),
    }],
  };
}

/** Search and retrieve the current session's durable pre-compaction memory. */
export async function handleRememberTool(
  ctx: AppToolContext,
  args: RememberArgs,
): Promise<McpTextResult> {
  const sessionId = ctx.getSessionId();
  if (!sessionId) {
    return { content: [{ type: "text", text: "Remember is unavailable until this session has an ID." }], isError: true };
  }
  const maxChars = Math.max(2_000, Math.min(200_000, Math.floor(args.max_chars ?? 60_000)));
  try {
    const global = args.action === "search_all" || !!args.source_id;
    if (global) {
      if (args.source_id && args.action !== "get" && args.action !== "context") throw new Error("source_id is only supported for get/context");
      if (args.action === "search_all" && !args.query?.trim()) throw new Error("query is required for search_all");
      if (args.action === "get" && !args.entry_id && !(Number.isSafeInteger(args.session_seq) && args.session_seq! > 0)) throw new Error("entry_id or session_seq is required for get");
      if (args.action === "context" && !(Number.isSafeInteger(args.session_seq) && args.session_seq! > 0)) throw new Error("session_seq is required for context");
      if ((args.offset ?? 0) > 1000) throw new Error("Narrow the search before paging beyond 1000 matches");
      // The same decision Computers transcript and search make, on the same
      // grants. A chat that cannot show the card is refused.
      const denied: McpTextResult = { isError: true, content: [{ type: "text", text: TRANSCRIPT_ACCESS_DENIED }] };
      const ask = ctx.requestTranscriptAccess;
      if (!ask) return denied;
      const access = {
        grants: transcriptAccessGrants(),
        delegationsForChild,
        ask: (request: TranscriptAccessRequest) => ask.call(ctx, request),
      };
      const caller = { sessionId, supervisorSessionId: ctx.getDelegationSupervisorSessionId?.() || sessionId };
      const source = args.source_id ? rememberSourceSession(args.source_id) : undefined;
      const allowed = source
        ? await allowTranscriptRead(access, caller, {
          sessionId: source.sessionId,
          label: sessionLabel(source.sessionId, getSession(source.sessionId)?.title),
          archived: source.archived,
        })
        : await allowTranscriptSearch(access, caller,
          searchDetail(args.query ?? "", args.roles?.length ? args.roles : ["user", "assistant"]));
      if (!allowed) return denied;
      if (ctx.getSessionId() !== sessionId) throw new Error("Session changed while awaiting approval; request access again");
      if (args.action === "search_all") {
        const hits = await rememberSearchAllHistory({ query: args.query!.trim(),
          roles: args.roles?.length ? args.roles : ["user", "assistant"],
          toolName: args.tool_name, since: args.since, until: args.until,
          limit: args.limit, offset: args.offset });
        return rememberResult({ action: "search_all", query: args.query,
          result_count: hits.length, next_offset: (args.offset ?? 0) + hits.length,
          results: hits.map(hit => ({ source_id: hit.sourceId, session_id: hit.sessionId,
            title: hit.title, archived: hit.archived, session_seq: hit.sessionSeq,
            entry_id: hit.entryId, timestamp: hit.timestamp, role: hit.role, preview: hit.preview })) }, maxChars);
      }
      const entries = await rememberReadGlobalHistory(args.source_id!, {
        entryId: args.entry_id, sessionSeq: args.session_seq,
        ...(args.action === "context" ? { before: Math.max(0, Math.min(20, args.before ?? 3)), after: Math.max(0, Math.min(20, args.after ?? 3)) } : {}),
      });
      return rememberResult({ action: args.action, source_id: args.source_id,
        entries: entries.map(entry => rememberEntryView(entry, Math.max(500, Math.floor(maxChars / Math.max(2, entries.length * 2))))) }, maxChars);
    }
    switch (args.action) {
      case "search": {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("query is required for Remember search");
        const roles = args.roles?.length ? args.roles : ["user", "assistant"];
        const hits = rememberSearchHistory(sessionId, {
          query,
          roles,
          ...(args.tool_name ? { toolName: args.tool_name } : {}),
          ...(args.since ? { since: args.since } : {}),
          ...(args.until ? { until: args.until } : {}),
          limit: Math.max(1, Math.min(50, Math.floor(args.limit ?? 10))),
          offset: Math.max(0, Math.floor(args.offset ?? 0)),
        });
        return rememberResult({
          action: "search",
          query,
          result_count: hits.length,
          next_offset: (args.offset ?? 0) + hits.length,
          results: hits.map((hit) => ({
            session_seq: hit.sessionSeq,
            entry_id: hit.entryId,
            revision: hit.revision,
            timestamp: hit.timestamp,
            role: hit.role,
            ...(hit.toolName ? { tool_name: hit.toolName } : {}),
            preview: hit.preview,
          })),
        }, maxChars);
      }
      case "get": {
        const sessionSeq = args.session_seq;
        const entryId = String(args.entry_id || "").trim() || undefined;
        if (!entryId && (!Number.isSafeInteger(sessionSeq) || sessionSeq! <= 0)) {
          throw new Error("entry_id or session_seq is required for Remember get");
        }
        const entry = rememberGetHistoryEntry(sessionId, {
          ...(entryId ? { entryId } : {}),
          ...(sessionSeq ? { sessionSeq } : {}),
        });
        if (!entry) {
          return { content: [{ type: "text", text: "No matching durable history entry was found." }], isError: true };
        }
        return rememberResult({ action: "get", entry: rememberEntryView(entry, Math.floor(maxChars / 2)) }, maxChars);
      }
      case "list": {
        const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
        const entries = rememberListHistory(sessionId, {
          ...(args.session_seq ? { sessionSeq: args.session_seq } : {}),
          direction: args.direction ?? "before",
          limit,
        });
        const perEntryLimit = Math.max(500, Math.floor(maxChars / Math.max(1, entries.length * 2)));
        return rememberResult({
          action: "list",
          direction: args.direction ?? "before",
          cursor_session_seq: args.session_seq,
          entries: entries.map((entry) => rememberEntryView(entry, perEntryLimit)),
          next_cursor: entries.length > 0
            ? (args.direction === "after" ? entries.at(-1)?.sessionSeq : entries[0].sessionSeq)
            : args.session_seq,
        }, maxChars);
      }
      case "context": {
        if (!Number.isSafeInteger(args.session_seq) || args.session_seq! <= 0) {
          throw new Error("session_seq is required for Remember context");
        }
        const before = Math.max(0, Math.min(20, Math.floor(args.before ?? 3)));
        const after = Math.max(0, Math.min(20, Math.floor(args.after ?? 3)));
        const entries = rememberHistoryContext(sessionId, args.session_seq!, before, after);
        const perEntryLimit = Math.max(500, Math.floor(maxChars / Math.max(1, entries.length * 2)));
        return rememberResult({
          action: "context",
          center_session_seq: args.session_seq,
          before,
          after,
          entries: entries.map((entry) => rememberEntryView(entry, perEntryLimit)),
        }, maxChars);
      }
      case "runs": {
        const runs = rememberRecentRuns(sessionId, Math.max(1, Math.min(50, Math.floor(args.limit ?? 10))));
        return rememberResult({
          action: "runs",
          runs: runs.map(({ prompt, boundary }) => ({
            session_seq: prompt.sessionSeq,
            entry_id: prompt.entryId,
            timestamp: prompt.timestamp,
            prompt: String(prompt.content || "").slice(0, 1_000),
            ...(boundary ? {
              completed_session_seq: boundary.sessionSeq,
              completed_at: boundary.timestamp,
              outcome: boundary.runOutcome,
              duration_ms: boundary.runDurationMs,
            } : { status: "no durable completion boundary" }),
          })),
        }, maxChars);
      }
      default:
        throw new Error(`Unsupported Remember action: ${String(args.action)}`);
    }
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? errorMessage(error) : String(error) }],
      isError: true,
    };
  }
}

/** Persist a small set of confirmed facts across native thread rollovers. */
export async function handleSessionMemoryTool(
  ctx: AppToolContext,
  args: SessionMemoryToolArgs,
): Promise<McpTextResult> {
  const sessionId = ctx.getSessionId();
  if (!sessionId) {
    return {
      content: [{ type: "text", text: "Session memory is unavailable until this session has an ID." }],
      isError: true,
    };
  }
  try {
    let state: ReturnType<typeof getSessionMemoryState>;
    switch (args.action) {
      case "list":
        state = getSessionMemoryState(sessionId);
        break;
      case "upsert":
        if (!args.kind || !args.text?.trim()) {
          throw new Error("kind and text are required for SessionMemory upsert");
        }
        state = upsertSessionMemoryEntry(sessionId, {
          id: args.entry_id,
          kind: args.kind,
          text: args.text,
          pinned: args.pinned,
          status: args.status,
          sourceSessionSeq: args.source_session_seq,
          sourceEntryId: args.source_entry_id,
        });
        break;
      case "delete":
        if (!args.entry_id) throw new Error("entry_id is required for SessionMemory delete");
        state = deleteSessionMemoryEntry(sessionId, args.entry_id);
        break;
      default:
        throw new Error(`Unsupported SessionMemory action: ${String(args.action)}`);
    }
    ctx.send({ type: "session_memory_state", sessionId, state: { ...state } });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          action: args.action,
          entries: state.entries,
          rollover_pending: state.rolloverPending,
        }, null, 2),
      }],
    };
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? errorMessage(error) : String(error) }],
      isError: true,
    };
  }
}

export async function handleSearchSkillsTool(
  ctx: AppToolContext,
  args: SearchSkillsArgs,
): Promise<McpTextResult> {
  const query = (args.query || "").trim().toLowerCase();
  const limit = Math.min(Math.max(Math.floor(args.limit || 10), 1), 25);
  let skills = codexSkillsForContext(ctx);
  if (query) {
    skills = skills.filter((skill) => {
      const haystack = [
        skill.name,
        skill.description,
        skill.scope,
        skill.pluginName || "",
        skill.body.slice(0, 1000),
      ].join("\n").toLowerCase();
      return haystack.includes(query);
    });
  }
  skills = skills.slice(0, limit);
  if (skills.length === 0) {
    return { content: [{ type: "text", text: "No matching Codex skills found." }] };
  }
  return {
    content: [{
      type: "text",
      text: skills.map(skillSummary).join("\n\n"),
    }],
  };
}

export async function handleReadSkillTool(
  ctx: AppToolContext,
  args: ReadSkillArgs,
): Promise<McpTextResult> {
  const name = (args.name || "").trim().toLowerCase();
  const filePath = (args.filePath || "").trim();
  const skills = codexSkillsForContext(ctx);
  const skill = filePath
    ? skills.find((candidate) => path.resolve(candidate.filePath) === path.resolve(filePath))
    : skills.find((candidate) => candidate.name.toLowerCase() === name);

  if (!skill) {
    return { content: [{ type: "text", text: "Codex skill not found." }], isError: true };
  }

  const frontmatter = Object.entries(skill.frontmatter)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  const header = [
    `name: ${skill.name}`,
    `scope: ${skill.scope}`,
    `path: ${skill.filePath}`,
    frontmatter,
  ].filter(Boolean).join("\n");

  return {
    content: [{
      type: "text",
      text: `---\n${header}\n---\n\n${skill.body}`,
    }],
  };
}

function publishMonitorOutput(taskId: string, content: string): void {
  const state = appMonitors.get(taskId);
  if (!state || !content) return;
  const sessionId = state.record.sessionId;
  const cumulative = readDurableMonitorSlice(state.record, 0).content;
  const positioned = state.ctx.appendHistory?.({
    role: "monitor",
    content: cumulative,
    taskId,
    description: state.description,
    toolInput: { snapshot: true },
    timestamp: new Date().toISOString(),
  });
  state.ctx.send({
    type: "monitor_output",
    taskId,
    content,
    snapshotContent: cumulative,
    description: state.description,
    snapshot: true,
    sessionId,
    ...((positioned && typeof positioned === "object") ? {
      entryId: positioned.entryId,
      sessionSeq: positioned.sessionSeq,
      revision: positioned.revision,
    } : {}),
  });
}

/** Read every byte written since the last poll before reporting/injecting it. */
function readMonitorOutput(taskId: string): void {
  const state = appMonitors.get(taskId);
  if (!state || !fs.existsSync(state.outputFile)) return;
  try {
    const phoneSlice = readDurableMonitorSlice(state.record, state.lastSize);
    if (phoneSlice.end > state.lastSize) {
      state.lastSize = phoneSlice.end;
      publishMonitorOutput(taskId, phoneSlice.content);
      updateDurableMonitorRecord(taskId, { phoneOffset: phoneSlice.end });
    }

    const agentSlice = readDurableMonitorSlice(state.record, state.agentReadOffset);
    if (agentSlice.end > state.agentReadOffset) {
      const lines = agentSlice.content.split("\n").filter((line) => line.length > 0);
      state.agentReadOffset = agentSlice.end;
      state.agentPendingEnd = agentSlice.end;
      state.outputBuffer.push(...lines);
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        void flushMonitorBuffer(taskId);
      }, 5000);
    }
  } catch (err: unknown) {
    console.error(`[AppMonitor] Reader error for ${taskId}: ${errorMessage(err)}`);
  }
}

function startMonitorReader(taskId: string): void {
  const state = appMonitors.get(taskId);
  if (!state) return;
  stopMonitorReader(taskId);
  state.readerInterval = setInterval(() => {
    readMonitorOutput(taskId);
    const latest = getDurableMonitorRecord(taskId);
    if (!latest || state.completing || (latest.status !== "completed" && latest.status !== "failed")) return;
    state.completing = true;
    stopMonitorReader(taskId);
    readMonitorOutput(taskId);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
    const finalStatus = latest.status;
    void flushMonitorBuffer(taskId).then((delivered) => {
      if (delivered) {
        const exitCode = latest.exitCode ?? "unknown";
        finishAppMonitor(taskId, finalStatus, `Process exited with code ${exitCode}`);
      } else if (appMonitors.get(taskId) === state) {
        state.completing = false;
        startMonitorReader(taskId);
      }
    });
  }, 500);
}

function stopMonitorReader(taskId: string): void {
  const state = appMonitors.get(taskId);
  if (!state) return;
  if (state.readerInterval) clearInterval(state.readerInterval);
  state.readerInterval = null;
}

async function deliverMonitorBuffer(taskId: string, state: AppMonitorState): Promise<boolean> {
  if (state.outputBuffer.length === 0) return true;
  const deliveredLines = state.outputBuffer.length;
  const deliveredEnd = state.agentPendingEnd;
  const content = state.outputBuffer.slice(0, deliveredLines).join("\n");
  const text = `[Monitor: "${state.description}" (${taskId})]\n${content}`;

  if (state.ctx.isRunning?.() && state.ctx.injectMessage) {
    try {
      await state.ctx.injectMessage(text, "next");
      state.outputBuffer.splice(0, deliveredLines);
      updateDurableMonitorRecord(taskId, { agentOffset: deliveredEnd });
      return true;
    } catch (err: unknown) {
      state.agentReadOffset = getDurableMonitorRecord(taskId)?.agentOffset || 0;
      state.outputBuffer = [];
      console.error(`[AppMonitor] Inject error for ${taskId}: ${errorMessage(err)}`);
      return false;
    }
  }

  if (state.ctx.onMonitorOutput?.(text) !== true) {
    // Keep the output in the durable record. It goes to the agent when the
    // session's next turn rebinds this Monitor, or after a restart.
    state.agentReadOffset = getDurableMonitorRecord(taskId)?.agentOffset || 0;
    state.outputBuffer = [];
    if (!undeliveredMonitorsLogged.has(taskId)) {
      undeliveredMonitorsLogged.add(taskId);
      console.error(`[AppMonitor] ${taskId} has output for idle session ${state.record.sessionId} and nothing to start its turn; keeping it`);
    }
    return false;
  }
  undeliveredMonitorsLogged.delete(taskId);
  state.outputBuffer.splice(0, deliveredLines);
  updateDurableMonitorRecord(taskId, { agentOffset: deliveredEnd });
  return true;
}

/** Monitors already reported as undeliverable, so the retry loop logs once. */
const undeliveredMonitorsLogged = new Set<string>();

async function flushMonitorBuffer(taskId: string): Promise<boolean> {
  const state = appMonitors.get(taskId);
  if (!state) return true;

  // A debounce flush can overlap the terminal flush. Serialize deliveries so
  // the completion path cannot remove the durable record while a newer chunk
  // is still waiting behind an in-flight agent injection.
  if (state.flushPromise) {
    const active = state.flushPromise;
    const delivered = await active;
    if (state.flushPromise === active) state.flushPromise = null;
    if (!delivered) return false;
    return flushMonitorBuffer(taskId);
  }

  if (state.outputBuffer.length === 0) return true;
  const delivery = deliverMonitorBuffer(taskId, state);
  state.flushPromise = delivery;
  const delivered = await delivery;
  if (state.flushPromise === delivery) state.flushPromise = null;
  if (!delivered) return false;
  return state.outputBuffer.length > 0 ? flushMonitorBuffer(taskId) : true;
}

function finishAppMonitor(taskId: string, status: "completed" | "failed", summary: string): void {
  const state = appMonitors.get(taskId);
  if (!state) return;
  stopMonitorReader(taskId);
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  if (state.timeoutTimer) clearTimeout(state.timeoutTimer);
  appMonitors.delete(taskId);
  removeDurableMonitorRecord(taskId);
  state.ctx.send({
    type: "monitor_started",
    taskId,
    description: state.description,
    monitoring: false,
    sessionId: state.record.sessionId,
  });
  state.ctx.send({
    type: "task_notification",
    taskId,
    status,
    summary,
    sessionId: state.record.sessionId,
  });
}

export function stopAppMonitor(taskId: string, flush = true, killProcess = false): boolean {
  const state = appMonitors.get(taskId);
  if (!state) return false;
  stopMonitorReader(taskId);
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  if (state.timeoutTimer) clearTimeout(state.timeoutTimer);
  if (flush) {
    readMonitorOutput(taskId);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
    void flushMonitorBuffer(taskId);
  }
  appMonitors.delete(taskId);
  stopDurableMonitor(taskId, killProcess);
  state.ctx.send({
    type: "monitor_started",
    taskId,
    description: state.description,
    monitoring: false,
    sessionId: state.record.sessionId,
  });
  return true;
}

/** Hard-stop every Monitor process owned by a SocketAgent session. */
export async function stopAppMonitorsForSession(sessionId: string): Promise<number> {
  const owned = [...appMonitors.entries()].filter(([, state]) =>
    state.record.sessionId === sessionId,
  );
  for (const [taskId, state] of owned) {
    stopMonitorReader(taskId);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    if (state.timeoutTimer) clearTimeout(state.timeoutTimer);
    appMonitors.delete(taskId);
    state.ctx.send({
      type: "monitor_started",
      taskId,
      description: state.description,
      monitoring: false,
      sessionId,
    });
  }
  await Promise.all(owned.map(([taskId]) => stopDurableMonitorAndWait(taskId, true)));
  return owned.length;
}

function scheduleMonitorTimeout(taskId: string, state: AppMonitorState): void {
  if (!state.record.timeoutAt) return;
  const remaining = new Date(state.record.timeoutAt).getTime() - Date.now();
  if (remaining <= 0) {
    stopAppMonitor(taskId, true, false);
    return;
  }
  state.timeoutTimer = setTimeout(() => {
    console.log(`[AppMonitor] Timeout reached for ${taskId}`);
    stopAppMonitor(taskId, true, false);
  }, remaining);
}

export function restoreAppMonitors(
  contextFor: (record: DurableMonitorRecord) => AppToolContext,
): number {
  let restored = 0;
  for (const record of listDurableMonitorRecords()) {
    if (appMonitors.has(record.taskId)) continue;
    const state: AppMonitorState = {
      ctx: contextFor(record),
      record,
      description: record.description,
      outputFile: record.outputFile,
      lastSize: record.phoneOffset || 0,
      agentReadOffset: record.agentOffset || 0,
      agentPendingEnd: record.agentOffset || 0,
      readerInterval: null,
      debounceTimer: null,
      timeoutTimer: null,
      flushPromise: null,
      outputBuffer: [],
      completing: false,
    };
    appMonitors.set(record.taskId, state);
    startMonitorReader(record.taskId);
    scheduleMonitorTimeout(record.taskId, state);
    state.ctx.send({
      type: "task_started",
      taskId: record.taskId,
      toolUseId: `monitor-${record.taskId}`,
      description: record.description,
      taskType: "monitor",
      sessionId: record.sessionId,
    });
    state.ctx.send({
      type: "monitor_started",
      taskId: record.taskId,
      description: record.description,
      monitoring: true,
      command: record.command,
      sessionId: record.sessionId,
    });
    restored++;
  }
  return restored;
}

export function activeAppMonitorRecords(): DurableMonitorRecord[] {
  return listDurableMonitorRecords();
}

/**
 * Detach live monitor delivery from a completed agent turn. Future output uses
 * the durable server router, which can resume the correct session even after
 * the original SDK object or phone connection has gone away.
 */
export function rebindAppMonitorsForSession(
  sessionId: string,
  contextFor: (record: DurableMonitorRecord) => AppToolContext,
): number {
  let rebound = 0;
  for (const state of appMonitors.values()) {
    if (state.record.sessionId !== sessionId) continue;
    state.ctx = contextFor(state.record);
    rebound++;
  }
  return rebound;
}

export async function handleMonitorTool(
  ctx: AppToolContext,
  args: MonitorArgs,
): Promise<McpTextResult> {
  try {
    if (args.taskId && !args.command) {
      const enabled = args.enabled !== false;
      if (!enabled) {
        return stopAppMonitor(args.taskId, true)
          ? { content: [{ type: "text", text: `Monitoring disabled for task ${args.taskId}. Process continues running.` }] }
          : { content: [{ type: "text", text: `Task ${args.taskId} is not being monitored.` }] };
      }
      return { content: [{ type: "text", text: "Codex can only toggle monitors that were started with the Monitor tool in this session." }], isError: true };
    }

    if (!args.command) {
      return { content: [{ type: "text", text: "Monitor requires either 'command' to start a monitored process or 'taskId' with enabled=false to stop monitoring." }], isError: true };
    }

    if (monitorCommandHasSelfMatchingPgrep(args.command)) {
      return {
        content: [{
          type: "text",
          text: "Monitor refused a self-matching `pgrep -f` command: the watcher shell contains the same pattern, so it would run forever. Monitor an exact PID/pidfile, or use a non-self-matching regex such as `pgrep -f '[f]etch_music.py --only'`.",
        }],
        isError: true,
      };
    }

    const sessionId = ctx.getSessionId();
    if (!sessionId) {
      return {
        content: [{
          type: "text",
          text: "Monitor could not start before the native session ID was available. Retry the Monitor call.",
        }],
        isError: true,
      };
    }
    const command = args.command;
    const description = args.description || command.slice(0, 60);
    const taskId = `monitor-${crypto.randomUUID().slice(0, 8)}`;
    const record = launchDurableMonitor(createDurableMonitorRecord({
      taskId,
      sessionId,
      backend: ctx.getBackend?.() || "codex",
      cwd: ctx.getCwd?.() || process.cwd(),
      command,
      description,
      timeoutSeconds: args.timeoutSeconds,
    }));

    const state: AppMonitorState = {
      ctx,
      record,
      description,
      outputFile: record.outputFile,
      lastSize: 0,
      agentReadOffset: 0,
      agentPendingEnd: 0,
      readerInterval: null,
      debounceTimer: null,
      timeoutTimer: null,
      flushPromise: null,
      outputBuffer: [],
      completing: false,
    };
    appMonitors.set(taskId, state);
    startMonitorReader(taskId);

    scheduleMonitorTimeout(taskId, state);

    ctx.send({ type: "task_started", taskId, toolUseId: `monitor-${taskId}`, description, taskType: "monitor", sessionId });
    ctx.send({ type: "monitor_started", taskId, description, monitoring: true, command, sessionId });

    let launched = record;
    for (let i = 0; i < 20 && !launched.processPid && launched.status === "starting"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      launched = getDurableMonitorRecord(taskId) || launched;
    }
    return { content: [{ type: "text", text: `Process started and monitoring enabled. Task ID: ${taskId}. PID: ${launched.processPid || "starting"}.${args.timeoutSeconds ? ` Monitoring timeout: ${args.timeoutSeconds}s.` : ""}` }] };
  } catch (e: unknown) {
    console.error(`[AppMonitor] Error: ${errorMessage(e)}`, e instanceof Error ? e.stack : undefined);
    return { content: [{ type: "text", text: `Monitor error: ${errorMessage(e)}` }], isError: true };
  }
}
