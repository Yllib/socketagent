import * as crypto from "crypto";
import { isDeepStrictEqual } from "util";
import { z } from "zod";
import type { HistoryEntry, ServerMessage } from "./protocol";
import type { AppToolContext, McpMediaResult, McpTextResult } from "./app-tool-handlers";
import { cacheToolImage } from "./session-store";
import { socketAgentDataPath } from "./socket-agent-paths";
import { readStateFile, writeStateFile } from "./state-file";
import { errorMessage, isRecord } from "./value-guards";

/**
 * SocketAgent's own tool calls that are running in one session.
 *
 * Every backend waits for a tool to return before its agent goes on. A call
 * run through here can move to the background: the agent gets a note at once
 * and carries on, the handler keeps working, and its result reaches the
 * agent later in a message with a <socketagent_tool_result> block.
 */

/** The block that carries the result of a call that was moved. */
const RESULT_TAG = "socketagent_tool_result";
const INTERRUPTED_TAG = "socketagent_tool_interrupted";
const MOVED_TAG = "socketagent_tool_moved";
/** The most of one late result an agent is sent. The card keeps all of it. */
const MAX_RESULT_CHARS = 40_000;
/** How long a finished call waits for the agent's CLI to report the note it got instead. */
const NOTE_WAIT_MS = 10_000;

export interface AppToolCallOwner {
  sessionId(): string;
  send(message: ServerMessage): void;
  appendHistory(entry: HistoryEntry): void;
  /** Work moved to the background, or background work ended. */
  changed(): void;
}

interface RunningCall {
  key: string;
  tool: string;
  input: Record<string, unknown>;
  /** The tool card's ID. Unset while the backend has not told us which card this call is. */
  toolUseId?: string;
  controller: AbortController;
  moved: boolean;
  move(): void;
  /** Resolves once the session recorded the note as this call's first result. */
  noted: Promise<void>;
  note(): void;
}

type Reporter = (sessionId: string, text: string, messageId: string, reason: string) => void;
let report: Reporter = () => {};
/** index.ts hands over the route that delivers a message to a session, running or idle. */
export function setAppToolReporter(reporter: Reporter): void {
  report = reporter;
}

const savedCallsSchema = z.array(z.object({
  sessionId: z.string(),
  toolUseId: z.string(),
  tool: z.string(),
  input: z.string(),
}));
type SavedCall = z.infer<typeof savedCallsSchema>[number];

/** Calls in the background across all sessions, saved so a restart can tell their agents. */
const saved = new Map<string, SavedCall>();
let keepForRestart = false;
/** The server is stopping: calls cut off from here on stay saved for [recoverBackgroundAppTools]. */
export function keepBackgroundAppTools(): void {
  keepForRestart = true;
}
const stateFile = (): string => socketAgentDataPath("recovery", "background-tools.json");

function save(): void {
  try {
    writeStateFile(stateFile(), JSON.stringify([...saved.values()]));
  } catch (error: unknown) {
    console.warn(`[AppTools] Could not save the background calls: ${errorMessage(error)}`);
  }
}

/** After a restart, settles the cards of calls it cut off and tells their agents. */
export function recoverBackgroundAppTools(appendHistory: (sessionId: string, entry: HistoryEntry) => void): void {
  const read = readStateFile(stateFile(), (text) => savedCallsSchema.parse(JSON.parse(text)));
  if (read.status !== "ok" || read.value.length === 0) return;
  saved.clear();
  save();
  for (const call of read.value) {
    const output = "SocketAgent restarted before this finished.";
    appendHistory(call.sessionId, {
      role: "tool_result", content: "", toolUseId: call.toolUseId, toolOutput: output, timestamp: new Date().toISOString(),
    });
    report(
      call.sessionId,
      resultMessage(call.tool, call.input, "SocketAgent restarted while it ran in the background, so its result is lost. It may have finished or partly finished. Check the actual state before you repeat it."),
      `${call.toolUseId}:result`,
      "background tool call",
    );
  }
}

function shortInput(input: Record<string, unknown>): string {
  const json = JSON.stringify(input);
  return json.length > 300 ? `${json.slice(0, 300)}...` : json;
}

/**
 * A message about [tool] for the agent only. Its card already shows the user
 * all of this, and apps released before background calls hide a message only
 * when it starts with "[Monitor: ".
 */
function agentNote(tag: string, tool: string, body: string): string {
  return `[Monitor: ${tool} call]\n<${tag} tool="${tool}">\n${body}\n</${tag}>`;
}

function resultMessage(tool: string, input: string, body: string): string {
  const cut = body.length > MAX_RESULT_CHARS
    ? `${body.slice(0, MAX_RESULT_CHARS)}\n\n(${body.length - MAX_RESULT_CHARS} more characters are left out.)`
    : body;
  return agentNote(RESULT_TAG, tool, `Your ${tool} call that moved to the background is done. This is not a message from the user.\nInput: ${input}\n\n${cut}`);
}

/**
 * What the agent hears when the user interrupts a running call from its card.
 * Claude Code drops some interrupted calls and moves others to the background,
 * and says which in the call's result, so this defers to that.
 */
export function interruptedToolMessage(tool: string): string {
  return agentNote(INTERRUPTED_TAG, tool, `The user interrupted your ${tool} call so you can carry on. Unless its result says it moved to the background, it was dropped and may have partly finished. Do not repeat it unless the user asks.`);
}

/** What the agent hears when the user moves one of its CLI's own commands to the background. */
export function movedCommandMessage(tool: string): string {
  return agentNote(MOVED_TAG, tool, `The user moved your ${tool} command to the background so you can carry on. It is still running. Its output arrives in this chat in a <${RESULT_TAG}> block. Do not run it again, and do not wait or poll for it.`);
}

/** The tool card's ID, as Claude and Codex send it with each call. Gemini sends none. */
function cardId(extra: unknown): string | undefined {
  const meta = isRecord(extra) && isRecord(extra._meta) ? extra._meta : {};
  const id = meta["claudecode/toolUseId"] ?? meta.callId;
  return typeof id === "string" && id ? id : undefined;
}

export class AppToolCalls {
  private readonly calls = new Map<string, RunningCall>();
  /** Commands of the agent's CLI that the user moved to the background, by card ID. */
  private readonly commands = new Set<string>();

  constructor(private readonly owner: AppToolCallOwner) {}

  /** Runs [handler] for the agent, and returns early with a note when the call moves to the background. */
  async run<Result extends McpMediaResult>(
    tool: string,
    input: Record<string, unknown>,
    extra: unknown,
    context: AppToolContext,
    handler: (context: AppToolContext) => Promise<Result>,
  ): Promise<Result | McpTextResult> {
    const controller = new AbortController();
    let move = (): void => {};
    let note = (): void => {};
    const movedAway = new Promise<"moved">((resolve) => { move = () => resolve("moved"); });
    const noted = new Promise<void>((resolve) => { note = resolve; });
    const call: RunningCall = {
      key: crypto.randomUUID(), tool, input, toolUseId: cardId(extra), controller, moved: false, move, noted, note,
    };
    this.calls.set(call.key, call);
    // The agent's CLI cancels the request when its turn is interrupted. A
    // call in the background no longer belongs to that turn.
    const requestSignal = isRecord(extra) && extra.signal instanceof AbortSignal ? extra.signal : undefined;
    const sessionSignal = context.getAbortSignal?.();
    const cancel = (): void => { if (!call.moved) controller.abort(); };
    requestSignal?.addEventListener("abort", cancel, { once: true });
    sessionSignal?.addEventListener("abort", cancel, { once: true });
    try {
      const work = handler({ ...context, getAbortSignal: () => controller.signal });
      const first = await Promise.race([work, movedAway]);
      if (first !== "moved") return first;
      void work.then(
        (result) => this.finish(call, result),
        (error: unknown) => this.finish(call, { content: [{ type: "text", text: `Error: ${errorMessage(error)}` }], isError: true }),
      );
      return {
        content: [{
          type: "text",
          text: `This ${tool} call moved to the background so you can carry on, usually because the user wrote to you. It is still running. Its result arrives in this chat in a <${RESULT_TAG}> block. Do not repeat the call, and do not wait or poll for it.`,
        }],
      };
    } finally {
      requestSignal?.removeEventListener("abort", cancel);
      sessionSignal?.removeEventListener("abort", cancel);
      if (!call.moved) this.calls.delete(call.key);
    }
  }

  /**
   * Moves the call behind a tool card to the background. [card] finds it by
   * tool and input for a backend that sends no card ID. False when no such
   * call is running.
   */
  background(toolUseId: string, card?: { tool: string; input: Record<string, unknown> }): boolean {
    const call = this.find(toolUseId, card);
    if (!call || call.controller.signal.aborted) return false;
    if (call.moved) return true;
    call.toolUseId = toolUseId;
    call.moved = true;
    const sessionId = this.owner.sessionId();
    saved.set(call.key, { sessionId, toolUseId, tool: call.tool, input: shortInput(call.input) });
    save();
    console.log(`[AppTools] ${call.tool} moved to the background (session ${sessionId}, ${toolUseId})`);
    call.move();
    this.owner.changed();
    return true;
  }

  /**
   * Called for each tool result the agent's CLI reports. True when it is the
   * note a moved call returned early, so the card has to stay open.
   */
  isNote(toolUseId: string): boolean {
    const call = [...this.calls.values()].find((candidate) => candidate.toolUseId === toolUseId);
    if (!call) return false;
    if (!call.moved) {
      // The agent already has a result while our handler still runs: its CLI dropped the call.
      call.controller.abort();
      return false;
    }
    call.note();
    return true;
  }

  /** Remembers a command the CLI keeps running, so [finishCommand] can hand its output to the agent. */
  moveCommand(tool: string, input: Record<string, unknown>, toolUseId: string): void {
    this.commands.add(toolUseId);
    saved.set(toolUseId, { sessionId: this.owner.sessionId(), toolUseId, tool, input: shortInput(input) });
    save();
  }

  /** The CLI closed the card of a command. The agent hears its output if the user had moved it. */
  finishCommand(toolUseId: string, output: string): void {
    const command = saved.get(toolUseId);
    if (!this.commands.delete(toolUseId) || !command) return;
    saved.delete(toolUseId);
    save();
    report(command.sessionId, resultMessage(command.tool, command.input, output || "(no output)"), `${toolUseId}:result`, "background command");
  }

  /** Ends one background call. Its agent hears that the user stopped it. */
  stop(toolUseId: string): boolean {
    const call = [...this.calls.values()].find((candidate) => candidate.moved && candidate.toolUseId === toolUseId);
    if (!call) return false;
    call.controller.abort();
    this.settle(call, "(stopped)", "The user stopped this call, so there is no result.");
    return true;
  }

  /** The session was stopped: every call ends and no agent hears about it. */
  stopAll(): void {
    if (keepForRestart) return;
    for (const call of [...this.calls.values()]) {
      call.controller.abort();
      if (call.moved) this.settle(call, "(stopped)");
    }
    for (const toolUseId of this.commands) saved.delete(toolUseId);
    if (this.commands.size > 0) save();
    this.commands.clear();
  }

  get backgroundCount(): number {
    return this.backgroundCalls.length;
  }

  /** Background calls as entries of a background_tasks_changed snapshot. */
  get backgroundTasks(): { taskId: string; taskType: string; description: string; toolUseId: string }[] {
    return this.backgroundCalls.map((call) => {
      const id = call.toolUseId ?? call.key;
      const detail = call.input.command ?? call.input.action;
      return {
        taskId: id,
        taskType: "app_tool",
        description: typeof detail === "string" ? `${call.tool}: ${detail.slice(0, 200)}` : call.tool,
        toolUseId: id,
      };
    });
  }

  private get backgroundCalls(): RunningCall[] {
    return [...this.calls.values()].filter((call) => call.moved);
  }

  private find(toolUseId: string, card?: { tool: string; input: Record<string, unknown> }): RunningCall | undefined {
    const calls = [...this.calls.values()];
    const known = calls.find((call) => call.toolUseId === toolUseId);
    if (known || !card) return known;
    // The card may carry fields the CLI added for display, so the call's own arguments decide.
    return calls.find((call) => call.toolUseId === undefined
      && call.tool === card.tool
      && Object.entries(call.input).every(([key, value]) => card.input[key] === undefined || isDeepStrictEqual(card.input[key], value)));
  }

  private async finish(call: RunningCall, result: McpMediaResult): Promise<void> {
    if (keepForRestart || !this.calls.has(call.key)) return;
    // The card must see the note before the result, or it would stay open.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([call.noted, new Promise<void>((resolve) => { timer = setTimeout(resolve, NOTE_WAIT_MS); })]);
    clearTimeout(timer);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!this.calls.has(call.key)) return;
    const sessionId = this.owner.sessionId();
    const toolUseId = call.toolUseId ?? call.key;
    const text: string[] = [];
    const agentText: string[] = [];
    for (const part of result.content) {
      if (part.type === "text") {
        text.push(part.text);
        agentText.push(part.text);
        continue;
      }
      try {
        const filePath = cacheToolImage(sessionId, toolUseId, Buffer.from(part.data, "base64"), part.mimeType);
        this.owner.send({ type: "tool_image", toolUseId, imageData: part.data, mimeType: part.mimeType, filePath, sessionId });
        this.owner.appendHistory({ role: "tool_image", content: "", toolUseId, filePath, mimeType: part.mimeType, timestamp: new Date().toISOString() });
        agentText.push(`(Image saved at ${filePath})`);
      } catch (error: unknown) {
        agentText.push(`(An image could not be saved: ${errorMessage(error)})`);
      }
    }
    this.settle(call, text.join("\n"), agentText.join("\n"));
  }

  /** Closes the card with [output] and sends the agent [message], if any. */
  private settle(call: RunningCall, output: string, message?: string): void {
    const sessionId = this.owner.sessionId();
    const toolUseId = call.toolUseId ?? call.key;
    this.calls.delete(call.key);
    saved.delete(call.key);
    save();
    this.owner.send({ type: "tool_result", toolUseId, output, backgroundPending: false, sessionId });
    this.owner.appendHistory({
      role: "tool_result", content: "", toolUseId, toolOutput: output, backgroundPending: false, timestamp: new Date().toISOString(),
    });
    this.owner.changed();
    if (message !== undefined) {
      report(sessionId, resultMessage(call.tool, shortInput(call.input), message), `${toolUseId}:result`, "background tool call");
    }
  }
}
