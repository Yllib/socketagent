import { z } from "zod";
import type { ComputerAccess, ComputerConfirm } from "./protocol";
import { errorMessage } from "./value-guards";
import type { McpTextResult } from "./app-tool-handlers";
import { TRANSCRIPT_ACCESS_DENIED } from "./transcript-access";

export const COMPUTERS_TOOL_DESCRIPTION =
  "Act on SocketAgent sessions and on the user's other computers that are linked to this one. list shows linked computers with online state and what each allows, plus known computers that are not linked yet. run executes a shell command on a computer and returns its output. sessions lists a computer's SocketAgent sessions. transcript and search read them; on this computer each asks the user with a card in this chat, except for this chat's own session and helpers it started. message sends text to an existing session, running or idle: a running one gets it at its next safe point, an idle one resumes with it, and the text names this chat as the sender so the agent does not take it for the user. Leave computer out of sessions, transcript, search and message to act on this computer's sessions. subscribe asks the user with a card, then makes every turn a session on this computer finishes report to this chat, including turns the user starts there, until unsubscribe. Each report starts a turn here, so subscribe only when the user asks you to follow a session or your work depends on what it does next. A session you started with AgentSession on this computer already reports this way, and unsubscribe stops that too. When you act on a known computer that is not linked, or whose link lacks the access the action needs, the user sees a card in this chat showing that action and the call waits for the answer. The user may allow that action alone, link until the end of the day, or link until removed. request_access asks for a link without a specific action. The target computer enforces access and may ask the user to approve each action; that card also appears here and the call waits for it. To run a full agent on another computer, use AgentSession with the computer argument.";

export const COMPUTERS_TOOL_INPUT = {
  action: z.enum(["list", "run", "sessions", "transcript", "search", "message", "subscribe", "unsubscribe", "request_access"]).describe("list linked computers; run a command; list sessions; read a transcript; search transcripts; message an existing session; subscribe to or unsubscribe from a session's finished turns; or ask the user to link a computer"),
  computer: z.string().optional().describe("Linked computer name (case-insensitive) or its public key. Required for run and request_access. Leave it out of sessions, transcript, search and message for this computer."),
  command: z.string().optional().describe("For run: the shell command. The computer's login shell runs it."),
  cwd: z.string().optional().describe("For run: working directory on that computer. Defaults to its home directory."),
  timeout_seconds: z.number().int().min(1).max(600).optional().describe("For run: seconds before the whole process tree is killed. Default 120."),
  session_id: z.string().optional().describe("For transcript, message, subscribe and unsubscribe: a session ID from sessions"),
  prompt: z.string().max(100_000).optional().describe("For message: the text to send that session's agent"),
  after_seq: z.number().int().nonnegative().optional().describe("For transcript: return entries after this sequence"),
  limit: z.number().int().min(1).max(50).optional().describe("For sessions, transcript and search: maximum entries"),
  query: z.string().optional().describe("For search: words to find in that computer's transcripts"),
  access: z.object({ read: z.boolean(), agents: z.boolean(), commands: z.boolean() }).optional().describe("For request_access: what you need"),
  reason: z.string().optional().describe("For request_access: one sentence the user sees explaining why"),
};

export interface ComputersToolArgs {
  action: "list" | "run" | "sessions" | "transcript" | "search" | "message" | "subscribe" | "unsubscribe" | "request_access";
  computer?: string;
  command?: string;
  cwd?: string;
  timeout_seconds?: number;
  session_id?: string;
  prompt?: string;
  after_seq?: number;
  limit?: number;
  query?: string;
  access?: ComputerAccess;
  reason?: string;
}

export interface ComputersToolListEntry {
  name: string;
  publicKey: string;
  linked: boolean;
  online?: boolean;
  offlineReason?: string;
  access?: ComputerAccess;
  confirm?: ComputerConfirm;
  platform?: string;
  shell?: string;
}

export const sessionMessageResultSchema = z.object({ sessionId: z.string(), delivery: z.enum(["queued", "started"]) });
export type SessionMessageResult = z.infer<typeof sessionMessageResultSchema>;

const LOCAL_SESSIONS_ACTIONS = ["sessions", "transcript", "search", "message"] as const;
type LocalSessionsAction = (typeof LOCAL_SESSIONS_ACTIONS)[number];

/** Actions that act on this computer's sessions when computer is left out. */
export function isLocalSessionsAction(action: ComputersToolArgs["action"]): action is LocalSessionsAction {
  return LOCAL_SESSIONS_ACTIONS.some((candidate) => candidate === action);
}

/** This computer's sessions, as index.ts reaches them. */
export interface LocalSessionsHost {
  /** The calling chat, named as the sender of a message. */
  sessionId: string;
  title?: string;
  listSessions(limit: number): unknown[];
  /**
   * Whether this chat may read that session's transcript now: its own, a
   * helper it supervises, one the user always allows, or one the user just
   * allowed on a card. Throws when there is no such session.
   */
  allowTranscriptRead(sessionId: string): Promise<boolean>;
  /** The same for a search of every transcript on this computer. */
  allowTranscriptSearch(query: string): Promise<boolean>;
  readTranscript(sessionId: string, afterSeq: number | undefined, limit: number | undefined): unknown;
  searchTranscripts(query: string, limit: number): Promise<unknown[]>;
  messageSession(sessionId: string, prompt: string, from: string): Promise<SessionMessageResult>;
}

/** sessions, transcript, search and message on this computer's sessions. */
export async function localSessionsAction(
  args: ComputersToolArgs & { action: LocalSessionsAction },
  host: LocalSessionsHost,
): Promise<unknown> {
  switch (args.action) {
    case "sessions":
      return { sessions: host.listSessions(Math.min(200, args.limit ?? 30)) };
    case "transcript": {
      const target = args.session_id?.trim();
      if (!target) throw new Error("transcript requires session_id");
      if (!await host.allowTranscriptRead(target)) throw new Error(TRANSCRIPT_ACCESS_DENIED);
      return host.readTranscript(target, args.after_seq, args.limit);
    }
    case "search": {
      const query = args.query?.trim();
      if (!query) throw new Error("search requires query");
      if (!await host.allowTranscriptSearch(query)) throw new Error(TRANSCRIPT_ACCESS_DENIED);
      return { hits: await host.searchTranscripts(query, args.limit ?? 20) };
    }
    case "message": {
      const { target, prompt } = messageArgs(args);
      if (target === host.sessionId) throw new Error("That is this chat's own session");
      const title = host.title?.trim();
      const from = `the agent in ${title ? `"${title}" ` : ""}(session ${host.sessionId}) on this computer`;
      const reply = `\n\nTo answer, use Computers action=message session_id=${host.sessionId}.`;
      return messageSentText(await host.messageSession(target, prompt + reply, from));
    }
  }
}

export function messageArgs(args: ComputersToolArgs): { target: string; prompt: string } {
  const target = args.session_id?.trim();
  const prompt = args.prompt?.trim();
  if (!target) throw new Error("message requires session_id. Use Computers action=sessions to find it.");
  if (!prompt) throw new Error("message requires prompt");
  return { target, prompt };
}

/** What the agent hears back once a session took a message. */
export function messageSentText(sent: SessionMessageResult, computer?: string): string {
  const where = computer ? ` on ${computer}` : "";
  return sent.delivery === "queued"
    ? `Queued for session ${sent.sessionId}${where}. Its running turn reads it at the next safe point.`
    : `Session ${sent.sessionId}${where} was idle and started a new turn with the message.`;
}

/** Index.ts supplies this; it owns the links, the cards and the session. */
export type ComputersToolExecutor = (args: ComputersToolArgs, signal?: AbortSignal) => Promise<unknown>;

export async function handleComputersTool(
  ctx: { manageComputers?: ComputersToolExecutor; getAbortSignal?(): AbortSignal | undefined },
  args: ComputersToolArgs,
): Promise<McpTextResult> {
  if (!ctx.manageComputers) {
    return { content: [{ type: "text", text: "Computers is unavailable because this SocketAgent session is not attached to the link runtime." }], isError: true };
  }
  try {
    const result = await ctx.manageComputers(args, ctx.getAbortSignal?.());
    return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }] };
  } catch (err: unknown) {
    return { content: [{ type: "text", text: `Computers error: ${errorMessage(err) || String(err)}` }], isError: true };
  }
}
