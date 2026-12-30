import { BACKENDS } from "./protocol";
import { randomBytes } from "crypto";
import { IncomingMessage, ServerResponse } from "http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errorMessage } from "./value-guards";
import { isLoopbackRequest } from "./loopback-request";
import { LIFETIME_GUIDANCE } from "./fleeting-sessions";
import {
  AppToolContext,
  handleBrowserSessionTool,
  handleHtmlPlanTool,
  handleAgentSessionTool,
  handleMonitorTool,
  handleNotifyUserTool,
  handlePrivateIntegrationAuthTool,
  handleRememberTool,
  handleSessionMemoryTool,
  handleRequestSecureInputTool,
  handleReadSkillTool,
  handleReportSubagentAssignmentTool,
  handleScheduleReminderTool,
  handleScheduleTaskTool,
  handleSearchSkillsTool,
  handleSendFileTool,
  handleSpeakTool,
  handleTaskBatchTool,
  BROWSER_SESSION_DESCRIPTION,
  BROWSER_SESSION_INPUT,
  type McpMediaResult,
  type McpTextResult,
} from "./app-tool-handlers";
import { CALL_USER_TOOL_DESCRIPTION, CALL_USER_TOOL_INPUT, handleCallUserTool } from "./call-user-tool";
import { COMPUTERS_TOOL_DESCRIPTION, COMPUTERS_TOOL_INPUT, handleComputersTool } from "./computers-tool";
import {
  handleProjectBoardTool,
  PROJECT_BOARD_TOOL_DESCRIPTION,
  PROJECT_BOARD_TOOL_INPUT,
  type ChatToolset,
} from "./project-board-tool";
import {
  AGENT_SESSION_TOOL_DESCRIPTION,
  HTML_PLAN_TOOL_DESCRIPTION,
  REMEMBER_TOOL_DESCRIPTION,
  SESSION_MEMORY_TOOL_DESCRIPTION,
} from "./socketagent-instructions";

export interface SocketAgentAppToolManifest {
  name: string;
  description: string;
}

export const SOCKETAGENT_APP_TOOLS: SocketAgentAppToolManifest[] = [
  {
    name: "HtmlPlan",
    description: HTML_PLAN_TOOL_DESCRIPTION,
  },
  {
    name: "SendFile",
    description: "Send a file to the user's mobile device for download.",
  },
  {
    name: "RequestSecureInput",
    description: "Ask the user for a credential/API key/token through a secure app card. Returns at once; a later message gives only a local secret file path.",
  },
  {
    name: "PrivateIntegrationAuth",
    description: "Open a protected, plugin-owned sign-in card for an installed private integration.",
  },
  {
    name: "BrowserSession",
    description: "Open and control a persistent remote browser while sensitive input stays on the user's phone.",
  },
  {
    name: "Speak",
    description: "Speak concise text aloud to the user through app text-to-speech.",
  },
  {
    name: "ScheduleReminder",
    description: "Schedule a reminder notification on the user's mobile device.",
  },
  {
    name: "NotifyUser",
    description: "Send an immediate push notification to the user's mobile device.",
  },
  {
    name: "CallUser",
    description: "Ring the user's phone for a live voice conversation, answer their questions during it, and get the outcome back.",
  },
  {
    name: "ScheduleTask",
    description: "Schedule a Claude or Codex prompt to run later or recur.",
  },
  {
    name: "TaskBatch",
    description: "Create, update, delete, clear, or list many session working tasks in one call.",
  },
  {
    name: "ProjectBoard",
    description: "List, read, create, update, move or delete cards on this chat's project board, or propose new board rules.",
  },
  {
    name: "ReportSubagentAssignment",
    description: "Internal SocketAgent metadata handshake for spawned Codex subagents.",
  },
  {
    name: "Monitor",
    description: "Start or stop a background shell command monitor.",
  },
  {
    name: "AgentSession",
    description: AGENT_SESSION_TOOL_DESCRIPTION,
  },
  {
    name: "Computers",
    description: COMPUTERS_TOOL_DESCRIPTION,
  },
  {
    name: "Remember",
    description: REMEMBER_TOOL_DESCRIPTION,
  },
  {
    name: "SessionMemory",
    description: SESSION_MEMORY_TOOL_DESCRIPTION,
  },
  {
    name: "SearchSkills",
    description: "Search SocketAgent-managed Codex skills.",
  },
  {
    name: "ReadSkill",
    description: "Read a SocketAgent-managed Codex skill's instructions.",
  },
];

/** The tool names a chat with [toolset] gets (see chatToolset). */
export function socketAgentAppToolNames(toolset: ChatToolset): string[] {
  return SOCKETAGENT_APP_TOOLS.map((tool) => tool.name).filter((name) =>
    (name !== "TaskBatch" || toolset.taskBatch)
    && (name !== "ProjectBoard" || toolset.projectBoard)
    && (name !== "CallUser" || toolset.callUser));
}

interface CodexMcpRegistration {
  token: string;
  context: AppToolContext;
  toolset: ChatToolset;
  transports: Map<string, StreamableHTTPServerTransport>;
}

const registrations = new Map<string, CodexMcpRegistration>();

/**
 * Registers a per-process MCP endpoint for [context]. [toolset] fixes which
 * of the optional tools it offers; the session registers again (with a new
 * app-server) when that changes.
 */
export function registerCodexAppMcp(
  context: AppToolContext,
  toolset: ChatToolset,
): { token: string; unregister: () => void } {
  const token = randomBytes(32).toString("base64url");
  const registration: CodexMcpRegistration = {
    token,
    context,
    toolset,
    transports: new Map<string, StreamableHTTPServerTransport>(),
  };
  registrations.set(token, registration);
  return {
    token,
    unregister: () => unregisterCodexAppMcp(token),
  };
}

function unregisterCodexAppMcp(token: string): void {
  const registration = registrations.get(token);
  if (!registration) return;
  registrations.delete(token);
  for (const transport of registration.transports.values()) {
    void transport.close().catch((err: unknown) => {
      console.warn(`[Codex MCP] Failed to close transport: ${errorMessage(err)}`);
    });
  }
  registration.transports.clear();
}

function createServer(context: AppToolContext, toolset: ChatToolset): McpServer {
  const server = new McpServer({
    name: "socketagent-app",
    version: "1.0.0",
  });
  /** Every tool runs through the session's call list, so any of them can move to the background. */
  const run = <Result extends McpMediaResult>(
    tool: string,
    args: Record<string, unknown>,
    extra: unknown,
    handler: (context: AppToolContext) => Promise<Result>,
  ): Promise<Result | McpTextResult> => context.calls
    ? context.calls.run(tool, args, extra, context, handler)
    : handler(context);

  server.registerTool(
    "HtmlPlan",
    {
      title: "HTML Plan",
      description: HTML_PLAN_TOOL_DESCRIPTION,
      inputSchema: {
        title: z.string().describe("Short descriptive plan title"),
        html: z.string().describe("Complete polished HTML document for the detailed implementation/design plan. SocketAgent preserves and displays this value exactly. Inline assets and HTTPS resources are supported; viewer JavaScript is disabled."),
        plan_id: z.string().optional().describe("Existing plan ID to update. Omit to create a new plan."),
      },
    },
    async (args, extra) => run("HtmlPlan", args, extra, (ctx) => handleHtmlPlanTool(ctx, args)),
  );

  server.registerTool(
    "PrivateIntegrationAuth",
    {
      title: "Private Integration Sign-In",
      description: "Open the protected SocketAgent sign-in card for an installed private integration. Use the exact integration name supplied by that integration's instructions. Never request its cookies, tokens, passwords, or MFA values in chat.",
      inputSchema: {
        integration: z.string().min(1).max(100).describe("Installed private integration name, for example outlook-auth or ibs-auth"),
      },
    },
    async (args, extra) => run("PrivateIntegrationAuth", args, extra, (ctx) => handlePrivateIntegrationAuthTool(ctx, args.integration)),
  );

  server.registerTool(
    "BrowserSession",
    {
      title: "Remote Browser Session",
      description: BROWSER_SESSION_DESCRIPTION,
      inputSchema: BROWSER_SESSION_INPUT,
    },
    async (args, extra) => run("BrowserSession", args, extra, (ctx) => handleBrowserSessionTool(ctx, args)),
  );

  server.registerTool(
    "SearchSkills",
    {
      title: "Search Skills",
      description: "Search SocketAgent-managed Codex skills by name, description, or body. Use this when a user asks for behavior that may match a reusable skill.",
      inputSchema: {
        query: z.string().optional().describe("Search text. Leave empty to list available Codex skills."),
        limit: z.number().optional().describe("Maximum number of skills to return, 1-25"),
      },
    },
    async (args, extra) => run("SearchSkills", args, extra, (ctx) => handleSearchSkillsTool(ctx, args)),
  );

  server.registerTool(
    "ReadSkill",
    {
      title: "Read Skill",
      description: "Read a SocketAgent-managed Codex skill's SKILL.md instructions after finding it with SearchSkills.",
      inputSchema: {
        name: z.string().optional().describe("Skill name to read"),
        filePath: z.string().optional().describe("Exact skill file path returned by SearchSkills"),
      },
    },
    async (args, extra) => run("ReadSkill", args, extra, (ctx) => handleReadSkillTool(ctx, args)),
  );

  server.registerTool(
    "Speak",
    {
      title: "Speak",
      description: "Speak text aloud to the user via text-to-speech. Use this for concise spoken summaries only.",
      inputSchema: {
        text: z.string().describe("The text to speak aloud to the user"),
      },
    },
    async (args, extra) => run("Speak", args, extra, (ctx) => handleSpeakTool(ctx, args)),
  );

  server.registerTool(
    "SendFile",
    {
      title: "Send File",
      description: "Send a file to the user's mobile device for download. Use this when the user asks you to send, share, or transfer a file to their phone.",
      inputSchema: {
        file_path: z.string().describe("Absolute path to the file to send"),
      },
    },
    async (args, extra) => run("SendFile", args, extra, (ctx) => handleSendFileTool(ctx, args)),
  );

  server.registerTool(
    "RequestSecureInput",
    {
      title: "Request Secure Input",
      description: "Ask the user to enter a credential, API key, token, or other secret through a secure app card. Returns at once without waiting: keep working, and the outcome arrives later in this session as a message starting with [Secure input]. A saved secret goes to a local 0600 file on the server and the message holds only its file path and metadata. Use this instead of asking the user to paste secrets into chat. Not for plain identifiers such as email addresses or usernames; keep those in normal config.",
      inputSchema: {
        label: z.string().describe("Short label for the secret, e.g. OPENAI_API_KEY or GitHub token"),
        reason: z.string().optional().describe("Why you need this secret, shown to the user"),
        envHint: z.string().optional().describe("Suggested environment variable name"),
        scope: z.enum(["session", "project", "global"]).optional().describe("Where to store it. Default: session"),
        timeoutSeconds: z.number().optional().describe("How long the card stays open, 30-86400 seconds. Default: 3600"),
      },
    },
    async (args, extra) => run("RequestSecureInput", args, extra, (ctx) => handleRequestSecureInputTool(ctx, args)),
  );

  server.registerTool(
    "ScheduleReminder",
    {
      title: "Schedule Reminder",
      description: "Schedule a reminder notification on the user's mobile device.",
      inputSchema: {
        title: z.string().describe("Short title for the reminder notification"),
        body: z.string().optional().describe("Optional longer description for the notification body"),
        scheduledTime: z.string().describe("When to fire the reminder, in ISO 8601 format"),
      },
    },
    async (args, extra) => run("ScheduleReminder", args, extra, (ctx) => handleScheduleReminderTool(ctx, args)),
  );

  server.registerTool(
    "NotifyUser",
    {
      title: "Notify User",
      description: "Send an immediate notification to the user's mobile device. Use this for important results, especially from quiet scheduled tasks.",
      inputSchema: {
        title: z.string().describe("Short notification title"),
        body: z.string().optional().describe("Optional notification body"),
      },
    },
    async (args, extra) => run("NotifyUser", args, extra, (ctx) => handleNotifyUserTool(ctx, args)),
  );

  if (toolset.callUser) {
    server.registerTool(
      "CallUser",
      { title: "Call User", description: CALL_USER_TOOL_DESCRIPTION, inputSchema: CALL_USER_TOOL_INPUT },
      async (args, extra) => run("CallUser", args, extra, (ctx) => handleCallUserTool(ctx, args)),
    );
  }

  server.registerTool(
    "ScheduleTask",
    {
      title: "Schedule Task",
      description: "Schedule a Codex/Claude prompt to run automatically at a future time. Use this when the user wants to defer work until later. With inSession, the prompt instead arrives in this session as a message when due, so this agent follows up itself with its full context and no separate run.",
      inputSchema: {
        name: z.string().optional().describe("Short human-readable label for the task, used in task lists and notifications"),
        prompt: z.string().describe("The prompt/instructions to execute at the scheduled time"),
        cwd: z.string().optional().describe("Working directory for the scheduled run (absolute path). Required unless inSession."),
        backend: z.enum(BACKENDS).optional().describe("Agent provider. Defaults to the current provider."),
        model: z.string().optional().describe("Provider model ID. Omit to use the provider default."),
        effort: z.enum(["minimal", "low", "medium", "high", "max", "xhigh", "ultra"]).optional().describe("Reasoning effort for the scheduled run."),
        permissionMode: z.enum(["plan", "default", "auto", "acceptEdits", "bypassPermissions", "superYolo"]).optional().describe("Sandbox/permission mode for the scheduled run. It cannot be above your own."),
        scheduledTime: z.string().describe("When to run the task, in ISO 8601 format"),
        recurrenceType: z.enum(["once", "daily", "weekly", "monthly", "custom"]).optional().describe("How often to repeat. Default: once"),
        customIntervalMs: z.number().optional().describe("Custom interval in milliseconds when recurrenceType is custom, at least 60000"),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().describe("Weekly only: weekdays to run on, 0=Sunday to 6=Saturday. Default: the scheduled time's weekday"),
        reuseSession: z.boolean().optional().describe("If true and recurring, start each occurrence in a fresh session with summaries from the two most recent runs"),
        linkToSession: z.boolean().optional().describe("If true, link to this session and automatically return each run result here so this agent can continue. The task still runs independently. Omit or false for a standalone task."),
        inSession: z.boolean().optional().describe("If true, start no run: when due, send the prompt into this session as a message so this agent handles it here, for example a follow-up to check a reply. Backend, model, effort, permission and reuseSession are ignored."),
        notificationMode: z.enum(["completion", "quiet"]).optional().describe("completion sends the normal completion notification. quiet sends no automatic notifications; the scheduled agent must call NotifyUser if the user should be alerted."),
      },
    },
    async (args, extra) => run("ScheduleTask", args, extra, (ctx) => handleScheduleTaskTool(ctx, args)),
  );

  if (toolset.taskBatch) {
    server.registerTool(
      "TaskBatch",
      {
        title: "Task Batch",
        description: "Manage SocketAgent session working tasks in bulk. Use one call for two or more task changes instead of repeatedly calling single-task tools. Native Claude tasks remain untouched.",
        inputSchema: {
          mode: z.enum(["replace", "upsert", "delete", "clear_completed", "list"]).describe("replace the managed set; create/update several tasks; delete several IDs; clear completed tasks; or inspect the managed set"),
          tasks: z.array(z.object({
            task_id: z.string().optional().describe("Existing SocketAgent task ID for updates; omit when creating"),
            subject: z.string().optional().describe("Short imperative task title; required when creating"),
            description: z.string().optional().describe("Detailed task description"),
            active_form: z.string().optional().describe("Present-continuous label shown while in progress"),
            status: z.enum(["pending", "in_progress", "completed"]).optional(),
            owner: z.string().optional(),
            blocked_by: z.array(z.string()).optional(),
            blocks: z.array(z.string()).optional(),
          })).max(200).optional().describe("Tasks for replace or upsert"),
          task_ids: z.array(z.string()).max(200).optional().describe("Task IDs for delete"),
        },
      },
      async (args, extra) => run("TaskBatch", args, extra, (ctx) => handleTaskBatchTool(ctx, args)),
    );
  }

  if (toolset.projectBoard) {
    server.registerTool(
      "ProjectBoard",
      {
        title: "Project Board",
        description: PROJECT_BOARD_TOOL_DESCRIPTION,
        inputSchema: PROJECT_BOARD_TOOL_INPUT,
      },
      async (args, extra) => run("ProjectBoard", args, extra, (ctx) => handleProjectBoardTool(ctx, args)),
    );
  }

  server.registerTool(
    "ReportSubagentAssignment",
    {
      title: "Report Subagent Assignment",
      description: "Internal SocketAgent UI metadata tool. Spawned Codex subagents must call this once, before any visible response or other tool, with their canonical agent path and complete assigned prompt. Root agents must not call it.",
      inputSchema: {
        agent_path: z.string().describe("Canonical task path from the NEW_TASK envelope, for example /root/reviewer"),
        prompt: z.string().describe("The complete readable assignment from the NEW_TASK payload"),
      },
    },
    async (args, extra) => run("ReportSubagentAssignment", args, extra, (ctx) => handleReportSubagentAssignmentTool(ctx, args)),
  );

  server.registerTool(
    "AgentSession",
    {
      title: "Agent Session",
      description: AGENT_SESSION_TOOL_DESCRIPTION,
      inputSchema: {
        action: z.enum(["start", "message", "status", "tail", "list", "stop", "answer"]).describe("start a child; message an existing child; optionally inspect status or interim activity; list children; stop one; or answer a question or permission prompt the child is blocked on. Completion and child questions are delivered automatically; do not poll merely to wait"),
        prompt: z.string().optional().describe("Required for start and message. A message to a running child is queued at its next safe boundary."),
        session_id: z.string().optional().describe("Child session ID returned by start; required for message/status/tail/stop unless delegation_id is used"),
        delegation_id: z.string().optional().describe("Stable delegation ID returned by start; alternative to session_id"),
        after_session_seq: z.number().int().nonnegative().optional().describe("For tail, return durable activity after this cursor. Omit for the newest page."),
        limit: z.number().int().min(1).max(50).optional().describe("For tail, maximum durable activity entries to return. Default 20."),
        backend: z.enum(BACKENDS).optional().describe("Backend for start. Defaults to the supervising agent's backend."),
        cwd: z.string().optional().describe("Absolute working directory for start. Defaults to the supervisor's directory."),
        label: z.string().optional().describe("Short human-readable label for the delegated work"),
        model: z.string().optional().describe("Optional provider model ID for start"),
        effort: z.enum(["minimal", "low", "medium", "high", "max", "xhigh", "ultra"]).optional().describe("Optional reasoning effort for start"),
        permissionMode: z.enum(["plan", "default", "auto", "acceptEdits", "bypassPermissions", "superYolo"]).optional().describe("Optional child permission mode. It cannot be above your own; left out, the child gets its usual mode or yours, whichever is lower."),
        lifetime: z.enum(["fleeting", "permanent"]).optional().describe(`Required for start. Use ${LIFETIME_GUIDANCE}`),
        standalone: z.boolean().optional().describe("For start, true when the user asked you to create a session for them to use, not a helper for your own work. It is a normal permanent chat at the top level of their list, its questions go to them, and lifetime is not needed. You hear back about every turn it finishes until you unsubscribe with Computers."),
        computer: z.string().optional().describe("Run this action on a linked computer, by name or public key. See the Computers tool."),
        question_id: z.string().optional().describe("For answer, the question_id from the child's question report"),
        answers: z.array(z.string()).optional().describe("For answer, one answer per question in order: an option label such as Approve, or your own text"),
      },
    },
    async (args, extra) => run("AgentSession", args, extra, (ctx) => handleAgentSessionTool(ctx, args)),
  );

  server.registerTool(
    "Computers",
    {
      title: "Computers",
      description: COMPUTERS_TOOL_DESCRIPTION,
      inputSchema: COMPUTERS_TOOL_INPUT,
    },
    async (args, extra) => run("Computers", args, extra, (ctx) => handleComputersTool(ctx, args)),
  );

  server.registerTool(
    "Remember",
    {
      title: "Remember",
      description: REMEMBER_TOOL_DESCRIPTION,
      inputSchema: {
        action: z.enum(["search", "search_all", "list", "get", "context", "runs"]),
        source_id: z.string().optional().describe("For get/context, source_id returned by search_all. Each global search or read requires approval in the app."),
        query: z.string().optional().describe("Keyword or phrase for search"),
        session_seq: z.number().int().positive().optional().describe("Stable sequence returned by search/runs; required for context or usable for get"),
        entry_id: z.string().optional().describe("Stable entry ID returned by search; alternative selector for get"),
        before: z.number().int().min(0).max(20).optional().describe("Context entries before session_seq. Default 3"),
        after: z.number().int().min(0).max(20).optional().describe("Context entries after session_seq. Default 3"),
        direction: z.enum(["before", "after"]).optional().describe("For list, page before or after session_seq. Default before; omit session_seq for the latest page"),
        roles: z.array(z.enum(["user", "assistant", "tool_call", "tool_result", "thinking", "task_state", "run_boundary", "monitor", "question", "secure_input", "html_plan"])).optional().describe("Search role filters. Defaults to user and assistant"),
        tool_name: z.string().optional().describe("Search only calls/results for this tool name"),
        since: z.string().optional().describe("Optional ISO timestamp lower bound for search"),
        until: z.string().optional().describe("Optional ISO timestamp upper bound for search"),
        limit: z.number().int().min(1).max(50).optional().describe("Search result or run count. Default 10"),
        offset: z.number().int().nonnegative().optional().describe("Search pagination offset"),
        max_chars: z.number().int().min(2000).max(200000).optional().describe("Maximum returned text size. Default 60000"),
      },
    },
    async (args, extra) => run("Remember", args, extra, (ctx) => handleRememberTool(ctx, args)),
  );

  server.registerTool(
    "SessionMemory",
    {
      title: "Session Memory",
      description: SESSION_MEMORY_TOOL_DESCRIPTION,
      inputSchema: {
        action: z.enum(["list", "upsert", "delete"]),
        entry_id: z.string().optional().describe("Existing memory entry ID for update or delete"),
        kind: z.enum(["active_work", "decision", "constraint", "preference", "project_fact", "open_question"]).optional().describe("Required for upsert"),
        text: z.string().max(20000).optional().describe("Concise confirmed memory text. Required for upsert"),
        pinned: z.boolean().optional().describe("Keep this item at the top of rollover context"),
        status: z.enum(["active", "superseded"]).optional(),
        source_session_seq: z.number().int().positive().optional().describe("Optional supporting transcript sequence"),
        source_entry_id: z.string().optional().describe("Optional supporting transcript entry ID"),
      },
    },
    async (args, extra) => run("SessionMemory", args, extra, (ctx) => handleSessionMemoryTool(ctx, args)),
  );

  server.registerTool(
    "Monitor",
    {
      title: "Monitor",
      description: "Start a background shell command and monitor its output. Output is batched and delivered back into the session. For Codex, toggling is limited to Monitor-started task IDs.",
      inputSchema: {
        command: z.string().optional().describe("Shell command to run in background with monitoring enabled"),
        description: z.string().optional().describe("Human-readable description of the process"),
        timeoutSeconds: z.number().optional().describe("Auto-stop monitoring after N seconds; the process may continue"),
        taskId: z.string().optional().describe("Monitor-started task ID to stop/toggle"),
        enabled: z.boolean().optional().describe("Set false to stop monitoring a Monitor-started task"),
      },
    },
    async (args, extra) => run("Monitor", args, extra, (ctx) => handleMonitorTool(ctx, args)),
  );

  return server;
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function getHeaderValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === "GET" || req.method === "DELETE") return undefined;
  const chunks: Buffer[] = [];
  const input: AsyncIterable<unknown, unknown, unknown> = req;
  for await (const chunk of input) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    else if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
    else throw new Error("Invalid HTTP body chunk");
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  return text.trim() ? JSON.parse(text) : undefined;
}

export function isCodexAppMcpRequest(req: IncomingMessage): boolean {
  return !!req.url?.startsWith("/codex-mcp/");
}

export async function handleCodexAppMcpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Codex on this computer is the only caller. A proxy in front is not this computer.
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "SocketAgent MCP is only available from loopback" },
      id: null,
    });
    return;
  }

  const url = new URL(req.url || "/", "http://127.0.0.1");
  const token = decodeURIComponent(url.pathname.slice("/codex-mcp/".length));
  const registration = registrations.get(token);
  if (!registration) {
    writeJson(res, 404, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Unknown SocketAgent MCP session" },
      id: null,
    });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: `Invalid JSON: ${errorMessage(err)}` },
      id: null,
    });
    return;
  }

  const mcpSessionId = getHeaderValue(req, "mcp-session-id");
  let transport: StreamableHTTPServerTransport | undefined;

  if (mcpSessionId) {
    transport = registration.transports.get(mcpSessionId);
  } else if (isInitializeRequest(body)) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomBytes(16).toString("hex"),
      onsessioninitialized: (sessionId) => {
        if (transport) registration.transports.set(sessionId, transport);
      },
    });
    transport.onclose = () => {
      const sid = transport?.sessionId;
      if (sid) registration.transports.delete(sid);
    };
    await createServer(registration.context, registration.toolset).connect(transport);
  }

  if (!transport) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: no valid MCP session" },
      id: null,
    });
    return;
  }

  try {
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error(`[Codex MCP] Request failed: ${errorMessage(err)}`, err instanceof Error ? err.stack : undefined);
    if (!res.headersSent) {
      writeJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null,
      });
    }
  }
}
