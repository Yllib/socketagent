import * as fs from "node:fs";
import { z } from "zod";
import { CodexAppServerClient, type CodexAppServerRequestResponder } from "./codex-app-server-client";
import { buildCodexSpawn } from "./codex-env";
import { CodexRealtimeBridge } from "./codex-realtime";
import type { DynamicToolSpec } from "./generated/codex/types/v2/DynamicToolSpec";
import type { CodexRealtimeEvent, CodexRealtimeTranscriptRole } from "./protocol";
import { socketAgentDataPath } from "./socket-agent-paths";
import { errorMessage } from "./value-guards";

/**
 * The voice side of an agent's call. Whatever backend placed the call, the
 * talking is done by a throwaway Codex thread that knows only the briefing. It
 * has no shell, files, network or MCP servers. Its two tools ask the agent
 * that placed the call and hang up, so that agent stays in charge.
 */

export interface VoiceCallBrief {
  agent: string;
  project: string;
  reason: string;
  context?: string;
  urgent: boolean;
}

export interface VoiceCallHandlers {
  /** Everything the phone needs: the SDP answer, transcripts, errors and the close. */
  onEvent(event: CodexRealtimeEvent): void;
  onTranscript(role: CodexRealtimeTranscriptRole, text: string): void;
  /** A question or instruction for the agent. Resolves with what to tell the user. */
  onQuestion(question: string): Promise<string>;
  /** The voice agent is done. Its goodbye may still be playing. */
  onDone(summary: string): void;
  onClosed(): void;
}

export interface VoiceCallRelay {
  /** Joins the phone that answered. The SDP answer arrives through onEvent. */
  connect(offer: { sdp: string; voice?: string }): Promise<void>;
  /** Gives the voice agent something from the calling agent to pass on. */
  tell(text: string): Promise<void>;
  /** Text the user typed during the call. */
  type(text: string): Promise<void>;
  close(): Promise<void>;
}

const threadStartedSchema = z.object({ thread: z.object({ id: z.string() }) });
const accountSchema = z.object({ account: z.object({ type: z.string() }).nullable() });
const configSchema = z.object({ config: z.object({ mcp_servers: z.record(z.string(), z.unknown()).nullish() }) });
const toolCallSchema = z.object({ threadId: z.string(), tool: z.string(), arguments: z.unknown() });
const serverRequestSchema = z.object({ method: z.string(), params: z.unknown() });
const askSchema = z.object({ message: z.string().min(1) });
const endSchema = z.object({ summary: z.string() });

/** Codex features that would give the voice thread tools or context of its own. */
const DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "apps", "plugins", "memories", "multi_agent", "multi_agent_v2",
  "browser_use", "computer_use", "image_generation", "hooks", "tool_search", "goals", "view_image",
];

const TOOLS: DynamicToolSpec[] = [
  {
    type: "function",
    name: "ask_agent",
    description: "Pass a question or an instruction from the user to the agent that placed this call, and wait for its answer.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "What the user asked or said, with any detail the agent needs" } },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "end_call",
    description: "Hang up once the user is done.",
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string", description: "What the user decided, answered or asked for, in a few sentences" } },
      required: ["summary"],
      additionalProperties: false,
    },
  },
];

export function voiceBriefing(brief: VoiceCallBrief): string {
  return [
    `You are on a phone call with the user, calling for a coding agent named "${brief.agent}"${brief.project ? ` that works on the project "${brief.project}"` : ""}.`,
    "Speak first: say which agent is calling and why in one short sentence, then ask what you need to know. You speak for that agent, so never call yourself ChatGPT.",
    `Reason for the call: ${brief.reason}`,
    ...(brief.context ? [`Background from the agent: ${brief.context}`] : []),
    ...(brief.urgent ? ["The agent marked this call urgent."] : []),
    "You know nothing beyond this. Never guess. When the user asks something this does not answer, or gives an instruction, delegate it to the agent and tell the user you are checking.",
    "Do not claim that the agent has done something unless the agent said so.",
    "Keep every turn short. When the user is done or says goodbye, say goodbye and delegate ending the call.",
  ].join("\n");
}

/** Lets the phone's audio connect, so the first words are not cut off. */
const PICKUP_DELAY_MS = 1_500;

const DEVELOPER_INSTRUCTIONS = [
  "You are the back office of a phone call placed for a coding agent. You know nothing except what is said on the call.",
  "When the user asks something the call notes do not answer, or gives an instruction, call ask_agent and return its answer word for word.",
  "When the user is done or says goodbye, call end_call with a summary of what they decided, answered or asked for.",
].join(" ");

/** Runs in an empty folder, so there is no project for Codex to read. */
function emptyWorkingDirectory(): string {
  const dir = socketAgentDataPath("voice-call");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Starts the voice thread before the phone rings, so a computer that can't
 * place calls says so at once and picking up is quick. No voice session runs,
 * and nothing is used, until [VoiceCallRelay.connect].
 */
export async function openVoiceCallRelay(brief: VoiceCallBrief, handlers: VoiceCallHandlers): Promise<VoiceCallRelay> {
  const cwd = emptyWorkingDirectory();
  const codex = buildCodexSpawn(["app-server", "--listen", "stdio://"]);
  const client = new CodexAppServerClient({ cwd, ...codex, requestTimeoutMs: 30_000, startupTimeoutMs: 30_000 });
  // The request that failed rejects with the same error.
  client.on("error", (error: unknown) => console.warn(`[Call] Codex process error: ${errorMessage(error)}`));
  let threadId: string;
  try {
    await client.initialize({
      clientInfo: { name: "socketagent", title: "SocketAgent", version: "1.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    if (!accountSchema.parse(await client.readAccount()).account) {
      throw new Error("Codex is not signed in on this computer");
    }
    const servers = configSchema.parse(await client.readConfig(cwd)).config.mcp_servers ?? {};
    const started = await client.startThread({
      cwd,
      ephemeral: true,
      environments: [],
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: "You answer for a coding agent during a phone call.",
      developerInstructions: DEVELOPER_INSTRUCTIONS,
      dynamicTools: TOOLS,
      config: {
        project_doc_max_bytes: 0,
        model_reasoning_effort: "low",
        include_apps_instructions: false,
        include_environment_context: false,
        include_permissions_instructions: false,
        web_search: "disabled",
        features: Object.fromEntries(DISABLED_FEATURES.map((name) => [name, false])),
        mcp_servers: Object.fromEntries(Object.keys(servers).map((name) => [name, { enabled: false }])),
      },
    });
    threadId = threadStartedSchema.parse(started).thread.id;
  } catch (error) {
    await client.stop().catch(() => {});
    throw error;
  }

  client.on("serverRequest", (request: unknown, respond: CodexAppServerRequestResponder) => {
    const parsed = serverRequestSchema.safeParse(request);
    const call = parsed.success && parsed.data.method === "item/tool/call"
      ? toolCallSchema.safeParse(parsed.data.params)
      : undefined;
    if (!call?.success) {
      respond({ error: { code: -32601, message: "Not available during a call" } });
      return;
    }
    const reply = (text: string, success = true) =>
      respond({ result: { success, contentItems: [{ type: "inputText", text }] } });
    const ask = call.data.tool === "ask_agent" ? askSchema.safeParse(call.data.arguments) : undefined;
    const end = call.data.tool === "end_call" ? endSchema.safeParse(call.data.arguments) : undefined;
    if (ask?.success) {
      handlers.onQuestion(ask.data.message).then(
        (answer) => reply(answer),
        (error: unknown) => reply(errorMessage(error), false),
      );
    } else if (end?.success) {
      reply("The call is ending.");
      handlers.onDone(end.data.summary);
    } else {
      reply("That tool call was not valid.", false);
    }
  });

  let closing: Promise<void> | undefined;
  // The voice model waits for the user to speak unless it is told to open.
  const openConversation = () => {
    if (!bridge.isActive) return;
    bridge.appendText("The user has just picked up. Open the call now, as briefed.", "developer")
      .catch((error: unknown) => console.warn(`[Call] Could not open the conversation: ${errorMessage(error)}`));
  };
  const bridge = new CodexRealtimeBridge({
    client,
    threadId,
    sessionId: threadId,
    send: (message) => {
      if (message.type !== "codex_realtime_event") return;
      handlers.onEvent(message.event);
      if (message.event.kind === "answer") setTimeout(openConversation, PICKUP_DELAY_MS);
    },
    recordTranscript: handlers.onTranscript,
    onClosed: handlers.onClosed,
  });

  return {
    connect: ({ sdp, voice }) => bridge.start({ sdp, voice, briefing: voiceBriefing(brief) }),
    tell: (text) => bridge.appendText(text, "developer"),
    type: (text) => bridge.appendText(text),
    close: () => {
      closing ??= (async () => {
        await bridge.stop().catch((error: unknown) => console.warn(`[Call] Stop failed: ${errorMessage(error)}`));
        await client.stop().catch(() => {});
      })();
      return closing;
    },
  };
}
