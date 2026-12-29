import { AppToolCalls, interruptedToolMessage, movedCommandMessage } from "./app-tool-calls";
import { serviceState } from "./windows-service-env";
import type { ComputersToolExecutor } from "./computers-tool";
import type { ClientTransport } from "./client-transport";
import { isCodexRewinding, rewindCodexConversation } from "./codex-conversation-rewind";
import { isRecordedCodexConfigWarning, peekClaudeAvailability, peekCodexAvailability, probeCodexAvailability, recordCodexConfigWarning, type CodexAvailability } from "./server-settings";
import type { JsonValue } from "./generated/codex/types/serde_json/JsonValue";
import type { CollaborationMode } from "./generated/codex/types/CollaborationMode";
import type { ModeKind } from "./generated/codex/types/ModeKind";
import type { MessagePhase } from "./generated/codex/types/MessagePhase";
import type { ThreadBackgroundTerminal } from "./generated/codex/types/v2/ThreadBackgroundTerminal";
import type { SkillMetadata } from "./generated/codex/types/v2/SkillMetadata";
import type { McpServerStatus } from "./generated/codex/types/v2/McpServerStatus";
import type { SkillSummary } from "./generated/codex/types/v2/SkillSummary";
import { parseCodexResponse } from "./codex-contracts";
import { isRecord as isCodexRecord, unknownArray } from "./value-guards";
import { promptTitle } from "./prompt-title";
import { deliverCodexInstructions, invalidateCodexInstructions } from "./codex-instruction-delivery";
import { CodexRealtimeBridge, parseRealtimeVoices, type CodexRealtimeVoices } from "./codex-realtime";
import { requestTranscriptAccess } from "./transcript-access-approval";
import type { TranscriptAccessChoice, TranscriptAccessRequest } from "./transcript-access";
/**
 * Codex backend mirroring claude-session.ts. Drives the OpenAI Codex app-server
 * protocol under the user's ChatGPT subscription (auth_mode: "chatgpt" in
 * ~/.codex/auth.json — no API key required).
 */

import { spawnSync } from "child_process";
import { WebSocket } from "ws";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CodexSubagentStatus, normalizeCodexSubagentStatus, codexSubagentIsActive } from "./codex-subagent-state";
import {
  AgentSessionSettings,
  AgentEffort,
  ServerMessage,
  Backend,
  SessionInfo,
  SessionLifetime,
  HistoryEntry,
  CodexDriver,
  CodexGoal,
  CodexGoalStatus,
  QuestionItem,
  QuestionServerMessage,
  SupportedModelsServerMessage,
  ActiveSubagentsServerMessage,
  SessionSubagent,
  BackgroundTasksChangedServerMessage,
  SupportedCommandsServerMessage,
  SdkEventServerMessage,
  McpServerConnectionState,
  McpServerStatusEntry,
  ErrorServerMessage,
} from "./protocol";
import { ConnectionFailureReporter, isBackendConnectionError } from "./backend-connection";
import { SessionContext, SocketAgentPlugin } from "./plugin-api";
import {
  saveSession,
  getSession,
  appendHistory,
  recordUserPrompt,
  appendHistoryBulk,
  appendSdkEvent,
  updateSessionActivity,
  updateSessionContextUsage,
  updateSessionAgentSettings,
  remapSession,
  cacheToolImage,
  markQuestionAnswered,
  positionSessionMessage,
  recordSessionError,
  clearSessionPendingHandoffContext,
} from "./session-store";
import { describeMcpStartupFailure } from "./codex-mcp-errors";
import { AppToolContext, stopAppMonitor, stopAppMonitorsForSession } from "./app-tool-handlers";
import type {
  AgentSessionToolExecutor,
  DelegatedAgentLiveActivity,
} from "./delegated-agent-types";
import { registerCodexAppMcp, SOCKETAGENT_APP_TOOLS, socketAgentAppToolNames } from "./codex-app-mcp";
import {
  boardToolset,
  commitBoardTurn,
  forgetBoardDelivery,
  prepareBoardTurn,
  type BoardToolset,
  type BoardTurn,
} from "./project-board-tool";
import { buildSocketAgentIntegrationInstructions } from "./socketagent-instructions";
import { pendingSecureInputMessagesForSession, redactSecretsDeep, secureInputInventoryForAgent } from "./secure-input-store";
import { SessionEventDelivery } from "./session-event-delivery";
import { getCachedModelCatalog, modelCatalogIsFresh, saveCachedModelCatalog } from "./model-catalog-store";
import { recordModelChange } from "./model-change";
import {
  CodexAppServerApprovalPolicy,
  CodexAppServerApprovalsReviewer,
  CodexAppServerClient,
  CodexAppServerProtocolError,
  CodexAppServerRequestTimeoutError,
  CodexAppServerNotification,
  CodexAppServerRequestResponder,
  CodexAppServerUserInput,
  type CodexAppServerTurnStartParams,
} from "./codex-app-server-client";
import { buildCodexSpawn } from "./codex-env";
import { listSkills } from "./skills-manager";
import { ClaudeSession } from "./claude-session";
import { GeminiSession } from "./gemini-session";
import { maybeSendAgentAttentionPush } from "./push-notifications";
import { LatestSnapshotDispatcher } from "./latest-snapshot-dispatcher";
import { createInteractiveRequestId } from "./interactive-request-id";
import {
  oldestOpenedAt, USER_ONLY_APPROVAL, waitForInteractiveAnswer,
  type PendingInteractiveAnswer, type PermissionRequest, type QuestionNotice,
} from "./interactive-answer";
import { buildCodexRateLimitEvents } from "./rate-limit-events";
import { recordRateLimitEvent } from "./rate-limit-cache";
import { codexCaptureHookArgs } from "./codex-capture-hook-config";
import { commandCapturePath, followCaptureFile } from "./bash-capture";
import { stripCaptureStages } from "./command-capture";
import { toolApprovalMarkdown } from "./tool-approval";
import { saveFullOutput } from "./full-output-store";
import {
  recordSessionMemoryCompaction,
  recordSessionMemoryContextUsage,
  remapSessionMemory,
} from "./session-memory-store";

const TRANSIENT_CODEX_RAW_EVENT_METHODS = new Set([
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "turn/diff/updated",
  "thread/tokenUsage/updated",
  "account/rateLimits/updated",
]);

function codexRecordArray(value: unknown): Record<string, unknown>[] {
  const entries: unknown[] = Array.isArray(value) ? value : [];
  return entries.filter(isCodexRecord);
}

// Older catalogs advertised effort strings; current catalogs include descriptions.
function codexReasoningOptions(value: unknown) {
  const entries: unknown[] = Array.isArray(value) ? value : [];
  return entries.flatMap((entry) => {
    const rawEffort = isCodexRecord(entry) ? entry.reasoningEffort || entry.effort : entry;
    if (typeof rawEffort !== "string" || !rawEffort.trim()) return [];
    return [{
      reasoningEffort: rawEffort.trim(),
      ...(isCodexRecord(entry) && typeof entry.description === "string" ? { description: entry.description } : {}),
    }];
  });
}

function codexModelId(model: Record<string, unknown>): string {
  return String(model?.id || model?.model || model?.value || "").trim();
}

/** Reads the model records out of a `model/list` response. */
function codexModelRecords(result: unknown): Array<Record<string, unknown>> {
  const response = isCodexRecord(result) ? result : {};
  return codexRecordArray(Array.isArray(response.data) ? response.data :
    Array.isArray(response.models) ? response.models : result);
}

function visibleCodexModels(records: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return records.filter((model) => model.hidden !== true).slice(0, 50);
}

/**
 * Turns Codex model records into the cached catalog entries the app lists.
 * `current` marks [currentModel]; `isDefault` keeps Codex's own default so a
 * catalog saved without a session still knows which model new chats get.
 */
function codexCatalogModels(records: Array<Record<string, unknown>>, currentModel: string | undefined) {
  return records
    .map((model) => {
      const id = codexModelId(model);
      if (!id) return null;
      const tiers = codexRecordArray(model.serviceTiers)
        .map((tier) => String(tier.name || tier.id || "")).filter(Boolean);
      const descriptionParts = [
        model.description ? String(model.description) : "",
        tiers.length > 0 ? `Tiers: ${tiers.join(", ")}` : "",
      ].filter(Boolean);
      const supportedReasoningEfforts = codexReasoningOptions(model.supportedReasoningEfforts);
      return {
        id,
        value: id,
        displayName: String(model.displayName || model.name || model.title || id),
        description: descriptionParts.join(" · "),
        current: id === currentModel,
        ...(model.isDefault === true ? { isDefault: true } : {}),
        ...(tiers.length > 0 ? { tiers } : {}),
        ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
        ...(model.defaultReasoningEffort ? { defaultReasoningEffort: String(model.defaultReasoningEffort) } : {}),
        ...(Array.isArray(model.inputModalities)
          ? { inputModalities: model.inputModalities.map(String) }
          : {}),
        ...(typeof model.supportsPersonality === "boolean"
          ? { supportsPersonality: model.supportsPersonality }
          : {}),
        ...(model.upgrade ? { upgrade: model.upgrade } : {}),
        ...(model.upgradeInfo ? { upgradeInfo: model.upgradeInfo } : {}),
      };
    })
    .filter((model) => model !== null);
}

function isSocketAgentEffort(value: unknown) {
  return value === "minimal" || value === "low" || value === "medium" || value === "high" ||
    value === "max" || value === "xhigh" || value === "ultra";
}

function playReviewModeEnabled(): boolean {
  return process.env.SOCKETAGENT_PLAY_REVIEW_MODE === "1";
}

export function codexThreadGitInfo(cwd: string): {
  sha?: string;
  branch?: string;
} | null {
  const read = (args: string[]): string => {
    const result = spawnSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    return result.status === 0 ? String(result.stdout || "").trim() : "";
  };
  const sha = read(["rev-parse", "HEAD"]);
  const branch = read(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!sha && !branch) return null;
  return {
    ...(sha ? { sha } : {}),
    ...(branch ? { branch } : {}),
  };
}

export function isTimedOutCodexThreadResume(
  error: unknown,
): error is CodexAppServerRequestTimeoutError {
  return error instanceof CodexAppServerRequestTimeoutError
    && error.method === "thread/resume";
}

export function isCodexActiveWriterError(error: unknown): boolean {
  const detail = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : JSON.stringify(error);
  return /thread\b.*already has an active writer/i.test(detail || "");
}

function normalizeCodexGoal(value: unknown): CodexGoal | null {
  if (!isCodexRecord(value)) return null;
  const raw = value;
  const threadId = typeof raw.threadId === "string" ? raw.threadId : "";
  const objective = typeof raw.objective === "string" ? raw.objective : "";
  const status = raw.status;
  if (!threadId || (status !== "active" && status !== "paused" && status !== "blocked"
      && status !== "usageLimited" && status !== "budgetLimited" && status !== "complete")) return null;
  const finiteInt = (candidate: unknown): number => {
    const number = Number(candidate);
    return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
  };
  const budget = raw.tokenBudget == null ? null : finiteInt(raw.tokenBudget);
  return {
    threadId,
    objective,
    status,
    tokenBudget: budget,
    tokensUsed: finiteInt(raw.tokensUsed),
    timeUsedSeconds: finiteInt(raw.timeUsedSeconds),
    createdAt: finiteInt(raw.createdAt),
    updatedAt: finiteInt(raw.updatedAt),
  };
}

function unwrapExecResultEnvelope(value: unknown): string | null {
  if (!isCodexRecord(value)) return null;
  const record = value;
  const isExecEnvelope = "output" in record && [
    "chunk_id",
    "session_id",
    "exit_code",
    "wall_time_seconds",
    "original_token_count",
  ].some((key) => key in record);
  if (!isExecEnvelope) return null;
  if (typeof record.output === "string") return record.output;
  return record.output == null ? "" : JSON.stringify(record.output, null, 2);
}

function dynamicToolContentText(value: unknown, depth = 0): string[] {
  if (value == null || depth > 4) return [];
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.flatMap((item) => dynamicToolContentText(item, depth + 1));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}"))
      || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const execOutput = unwrapExecResultEnvelope(parsed);
        if (execOutput !== null) return execOutput ? [execOutput] : [];
        if (Array.isArray(parsed)
          || (isCodexRecord(parsed)
            && ["input_text", "output_text", "text"].includes(String(parsed.type || "")))) {
          return dynamicToolContentText(parsed, depth + 1);
        }
      } catch {
        // This is ordinary text that happens to begin with a JSON delimiter.
      }
    }
    return value ? [value] : [];
  }
  if (!isCodexRecord(value)) return [String(value)];
  const record = value;
  const execOutput = unwrapExecResultEnvelope(record);
  if (execOutput !== null) return execOutput ? [execOutput] : [];
  if (typeof record.text === "string") {
    return dynamicToolContentText(record.text, depth + 1);
  }
  if (record.content != null) {
    const content = dynamicToolContentText(record.content, depth + 1);
    if (content.length > 0) return content;
  }
  const type = String(record.type || "").toLowerCase();
  if (type.includes("image")) return ["[image]"];
  if (typeof record.url === "string") return [record.url];
  return [JSON.stringify(record, null, 2)];
}

function formatDynamicToolOutput(value: unknown): string {
  const item = isCodexRecord(value) ? value : undefined;
  const blocks = dynamicToolContentText(item?.contentItems)
    .map((block) => block.trimEnd())
    .filter((block) => block.trim().length > 0);
  if (blocks.length > 0) return blocks.join("\n");
  if (item?.success === false) {
    const errorBlocks = dynamicToolContentText(item?.error);
    return errorBlocks.length > 0 ? `Tool failed: ${errorBlocks.join("\n")}` : "Tool failed";
  }
  return "Tool completed";
}

function dynamicToolDisplayName(value: unknown): string {
  const item = isCodexRecord(value) ? value : undefined;
  const tool = String(item?.tool || "tool");
  const namespace = String(item?.namespace || "");
  if (tool.toLowerCase() === "exec" && (!namespace || namespace === "functions")) {
    return "Exec";
  }
  return namespace ? `${namespace}/${tool}` : tool;
}

function shortPath(value: unknown): string {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const home = os.homedir().replace(/\/+$/, "");
  return raw === home ? "~" : raw.startsWith(`${home}/`) ? `~/${raw.slice(home.length + 1)}` : raw;
}

export function summarizeCodexCommandActions(
  actions: unknown,
  command: unknown,
): string {
  const actionList: unknown[] = Array.isArray(actions) ? actions : [];
  const summaries = actionList
    .map((raw): string => {
      const action = isCodexRecord(raw) ? raw : {};
      const type = String(action.type || "");
      if (type === "read") {
        const name = String(action.name || "").trim()
          || path.basename(String(action.path || ""));
        return name ? `Read ${name}` : "Read a file";
      }
      if (type === "listFiles") {
        const target = shortPath(action.path);
        return target ? `List files in ${target}` : "List files";
      }
      if (type === "search") {
        const query = String(action.query || "").trim();
        const target = shortPath(action.path);
        if (query && target) return `Search ${target} for ${query}`;
        if (query) return `Search for ${query}`;
        return target ? `Search ${target}` : "Search files";
      }
      return "";
    })
    .filter(Boolean);
  if (summaries.length > 0) {
    const visible = summaries.slice(0, 2).join(" · ");
    return summaries.length > 2 ? `${visible} · +${summaries.length - 2} more` : visible;
  }

  const rawCommand = String(command || "").trim();
  if (!rawCommand) return "Run command";
  const firstLine = rawCommand.split(/\r?\n/, 1)[0]
    .split(/\s*(?:&&|;|\|\|)\s*/, 1)[0]
    .trim();
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}…` : firstLine;
}
import {
  prepareCodexMcpElicitation,
  resolveCodexMcpElicitation,
} from "./codex-elicitation";

const now = (): string => new Date().toISOString();

const DEFAULT_CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS = (() => {
  const raw = process.env.CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS;
  if (!raw) return DEFAULT_CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS;
  return Math.floor(parsed);
})();

type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

type QueuedPrompt = {
  text: string;
  priority: "now" | "next" | "later";
  messageId?: string;
  fastMode?: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
};

type PendingAppServerSteer = QueuedPrompt & {
  uuid: string;
  steerSent?: boolean;
  steerAttempts?: number;
};

function authoritativeTurnIdFromSteerError(error: unknown): string | null {
  const candidate = isCodexRecord(error) ? error : {};
  const data = isCodexRecord(candidate.data) ? candidate.data : {};
  const nestedError = isCodexRecord(candidate.error) ? candidate.error : {};
  const nestedData = isCodexRecord(nestedError.data) ? nestedError.data : {};
  const structured = data.activeTurnId || data.currentTurnId || nestedData.activeTurnId || nestedData.currentTurnId;
  if (typeof structured === "string" && structured.trim()) return structured.trim();
  const message = String(candidate.message || error || "");
  const match = message.match(/expected active turn id [`'"]?[^`'"\s]+[`'"]? but found [`'"]?([^`'"\s}]+)[`'"]?/i);
  return match?.[1]?.trim() || null;
}

export function codexAgentMessagePhase(value: unknown): MessagePhase | undefined {
  return value === "commentary" || value === "partial_answer" || value === "final_answer" ? value : undefined;
}

type PendingQuestion = PendingInteractiveAnswer;

interface ConnectedAppConfirmation {
  appKey: string;
  appLabel: string;
  approveLabel: string;
  sessionLabel: string;
}

function connectedAppConfirmation(
  question: string,
  options: Array<{ label?: string }> = [],
): ConnectedAppConfirmation | null {
  const match = question.trim().match(/^Allow\s+(.+?)\s+to\b/i);
  if (!match) return null;
  const approve = options.find((option) => /^(?:approve|allow|yes)$/i.test(String(option.label || "").trim()));
  const decline = options.find((option) => /^(?:decline|deny|reject|cancel|no)$/i.test(String(option.label || "").trim()));
  if (!approve || !decline) return null;
  const appLabel = match[1].trim();
  const appKey = appLabel.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!appKey) return null;
  return {
    appKey,
    appLabel,
    approveLabel: String(approve.label).trim(),
    sessionLabel: `Allow ${appLabel} for this session`,
  };
}

export type CodexSlashCommand = {
  name: string;
  description: string;
  argumentHint?: string;
  availability?: "app-server" | "any";
};

/** The Codex turn that caused a turn in another thread, such as a delegated child's. */
export interface CodexTurnLineage {
  parentTurnId: string;
  rootTurnId: string;
}

type CodexRunOptions = {
  fastMode?: boolean;
  messageId?: string;
  /** Set when a Codex supervisor's turn starts this one so Codex can attribute the work. */
  parentTurn?: CodexTurnLineage;
};

/** One entry in a Codex session's slash command picker. */
export interface CodexSupportedCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind: "command" | "skill";
  agent: "codex";
  /** SKILL.md path for a skill Codex found on disk; absent for a remote plugin skill. */
  path?: string;
  scope?: string;
  displayName?: string;
  /** Owning plugin's display name for a plugin skill. */
  pluginName?: string;
}

/** A plugin's skills as plugin/read reports them, with the plugin's display name. */
export interface CodexPluginSkills {
  pluginName: string;
  skills: SkillSummary[];
}

const CODEX_SKILL_SCOPE_RANK: Record<string, number> = { repo: 0, user: 1, admin: 2, system: 3, plugin: 4 };

/**
 * Folds Codex's runtime and auth status for one MCP server into the states the
 * app already renders for Claude. A server Codex can sign in to but has not is
 * needs-auth whatever its runtime says, since that is the fix the user can apply.
 */
export function codexMcpConnectionState(server: McpServerStatus): McpServerConnectionState {
  if (server.authStatus === "notLoggedIn" || server.runtimeStatus === "authenticationRequired") return "needs-auth";
  switch (server.runtimeStatus) {
    case "connected": return "connected";
    case "failed":
    case "cancelled": return "failed";
    case "disabled": return "disabled";
    case "starting":
    case "notStarted": return "pending";
    case null:
      // Without a thread Codex still dials the server to list its tools.
      return server.toolsError ? "failed" : "connected";
  }
}

/** The mcp_status entry for one Codex MCP server. */
export function codexMcpStatusEntry(server: McpServerStatus): McpServerStatusEntry {
  const status = codexMcpConnectionState(server);
  return {
    name: server.name,
    status,
    enabled: status !== "disabled",
    ...(server.toolsError ? { error: server.toolsError } : {}),
    authStatus: server.authStatus,
    ...(server.httpOrigin ? { httpOrigin: server.httpOrigin } : {}),
    ...(server.pluginId ? { pluginId: server.pluginId } : {}),
    tools: Object.keys(server.tools).map((name) => ({ name })),
    // Every needs-auth Codex server takes mcpServer/oauth/login, including an expired OAuth token.
    signIn: status === "needs-auth",
    // Codex enables servers in config.toml, not per thread.
    toggleable: false,
  };
}

/**
 * Builds the picker entries for a Codex session: SocketAgent's native
 * commands, then every enabled skill Codex reports. Codex resolves a `$name`
 * mention to one skill, so a name appearing in several scopes keeps the
 * entry the mention would reach: repo over user, then admin, system, plugin.
 */
export function buildCodexSupportedCommands(
  skills: SkillMetadata[],
  plugins: CodexPluginSkills[],
): CodexSupportedCommand[] {
  const commands: CodexSupportedCommand[] = CODEX_NATIVE_SLASH_COMMANDS.map((command) => ({
    name: command.name,
    description: command.description,
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    kind: "command",
    agent: "codex",
  }));
  const taken = new Set(commands.map((command) => command.name.toLowerCase()));
  const candidates: CodexSupportedCommand[] = [];
  for (const skill of skills) {
    if (!skill.enabled || !skill.name.trim()) continue;
    candidates.push({
      name: skill.name,
      description: skill.interface?.shortDescription || skill.shortDescription || skill.description,
      kind: "skill",
      agent: "codex",
      path: skill.path,
      scope: skill.pluginId ? "plugin" : skill.scope,
      ...(skill.interface?.displayName ? { displayName: skill.interface.displayName } : {}),
    });
  }
  for (const plugin of plugins) {
    for (const skill of plugin.skills) {
      if (!skill.enabled || !skill.name.trim()) continue;
      candidates.push({
        name: skill.name,
        description: skill.interface?.shortDescription || skill.shortDescription || skill.description,
        kind: "skill",
        agent: "codex",
        ...(skill.path ? { path: skill.path } : {}),
        scope: "plugin",
        ...(skill.interface?.displayName ? { displayName: skill.interface.displayName } : {}),
        pluginName: plugin.pluginName,
      });
    }
  }
  candidates.sort((a, b) => (CODEX_SKILL_SCOPE_RANK[a.scope ?? ""] ?? 99) - (CODEX_SKILL_SCOPE_RANK[b.scope ?? ""] ?? 99)
    || a.name.localeCompare(b.name));
  for (const candidate of candidates) {
    const key = candidate.name.toLowerCase();
    if (taken.has(key)) continue;
    taken.add(key);
    commands.push(candidate);
  }
  return commands;
}

export const CODEX_NATIVE_SLASH_COMMANDS: CodexSlashCommand[] = [
  {
    name: "status",
    description: "Show Codex session status.",
    availability: "any",
  },
  {
    name: "compact",
    description: "Compact the current Codex thread.",
    availability: "app-server",
  },
  {
    name: "goal",
    description: "View, set, pause, resume, or clear the current goal.",
    argumentHint: "[text|pause|resume|clear]",
    availability: "app-server",
  },
  {
    name: "review",
    description: "Review uncommitted changes, or review with custom instructions.",
    argumentHint: "[instructions]",
    availability: "app-server",
  },
  {
    name: "mcp",
    description: "Show configured Codex MCP server status.",
    availability: "app-server",
  },
  {
    name: "model",
    description: "Show available models or set the active model.",
    argumentHint: "[model]",
    availability: "app-server",
  },
  {
    name: "permissions",
    description: "Show or set Codex permission mode.",
    argumentHint: "[ask|yolo|super-yolo|read-only]",
    availability: "any",
  },
  {
    name: "archive",
    description: "Archive the current Codex thread.",
    availability: "app-server",
  },
  {
    name: "fork",
    description: "Fork the current Codex thread.",
    availability: "app-server",
  },
];

export function isCodexAuthError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : (() => {
          try {
            return JSON.stringify(error);
          } catch {
            return String(error);
          }
        })();

  return /\b(token_invalidated|invalidated|signing in again|sign in again|signed out)\b/i.test(message)
    || /\b(auth|authentication|authorize|authorization|login|sign[- ]?in|credential|token)\b.*\b(invalid|invalidated|expired|required|missing|failed|denied|unauthorized)\b/i.test(message)
    || /\b(invalid|invalidated|expired|required|missing|failed|denied|unauthorized)\b.*\b(auth|authentication|authorization|login|sign[- ]?in|credential|token)\b/i.test(message)
    || /\bnot authenticated\b/i.test(message)
    || /\bunauthorized\b/i.test(message)
    || /\b401\b/.test(message);
}

type CodexAuthScope = "openai" | "mcp" | "unknown";

export function isMcpAuthSignal(value: unknown): boolean {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return /\bmcp(?:Server)?\b|mcp client|codex_apps|reauthenticationRequired/i.test(text)
    && isCodexAuthError(text);
}

export function codexAuthScopeFromAccountRead(
  raw: unknown,
  hintedMcp: boolean,
): CodexAuthScope {
  const result = isCodexRecord(raw) ? raw : {};
  if (result.requiresOpenaiAuth === true && result.account == null) {
    return "openai";
  }
  if (result.account != null) return hintedMcp ? "mcp" : "unknown";
  return hintedMcp ? "mcp" : "unknown";
}

function codexAppServerErrorMessage(value: unknown, fallback: string): string {
  const params = isCodexRecord(value) ? value : {};
  const error = isCodexRecord(params.error) ? params.error : {};
  const status = isCodexRecord(params.status) ? params.status : {};
  const statusError = isCodexRecord(status.error) ? status.error : {};
  return [error.message, statusError.message, status.message, params.message]
    .find((message): message is string => typeof message === "string" && message.length > 0) || fallback;
}

/**
 * Codex reports response-stream reconnect attempts through its generic error
 * notification channel even though the turn is still alive. They are progress
 * events, not terminal failures; rejecting the turn here races Codex's own
 * successful retry and leaves late activity attached to a falsely closed run.
 */
export function isRecoverableCodexAppServerError(value: unknown): boolean {
  const params = isCodexRecord(value) ? value : {};
  const error = isCodexRecord(params.error) ? params.error : params;
  const message = String(error.message || params.message || "");
  const errorInfo = error.codexErrorInfo || params.codexErrorInfo;
  return /^reconnecting(?:\.{3}|…)?\s*(?:\d+\s*\/\s*\d+)?$/i.test(message.trim())
    && isCodexRecord(errorInfo) && errorInfo.responseStreamDisconnected != null;
}

/** Errors that leave the app-server process unsafe to reuse for another turn. */
export function isCodexAppServerProcessFailure(value: unknown): boolean {
  let detail: string;
  if (value instanceof Error) {
    detail = `${value.name}: ${value.message}`;
  } else if (typeof value === "string") {
    detail = value;
  } else {
    try {
      detail = JSON.stringify(value);
    } catch {
      detail = String(value);
    }
  }
  return /\bsystemError\b|\bspawn E(?:IO|PERM|ACCES)\b|app-server exited|broken pipe|transport (?:closed|failed)|request .*timed out/i.test(detail);
}

type CodexSubagentState = {
  agentId: string;
  toolUseId: string;
  description: string;
  subagentType: string;
  startedAt: string;
  status: CodexSubagentStatus;
  prompt?: string;
  model?: string;
  reasoningEffort?: string;
  agentPath?: string;
  parentToolUseId?: string;
  everActive: boolean;
  activeTurnId?: string;
  completedTurnIds: Set<string>;
  revision: number;
};

// Codex can complete one app-server turn and immediately start another when
// an active goal auto-continues. Treat that short boundary as one SocketAgent
// run so the app never loses its running state or Stop control between turns.
const CODEX_TURN_COMPLETION_GRACE_MS = 500;
/** Codex sends no change notification for background terminals, so the list is polled while any exist. */
const CODEX_BACKGROUND_TERMINAL_POLL_MS = 15_000;

// ─── CodexSession ─────────────────────────────────────────────────────────

export class CodexSession {
  public _delegationSupervisorSessionId?: string;
  /** A new child's parent board project, used until the child has a session ID. */
  public projectBoardHint: string | null = null;
  /** Board tools of the current MCP registration; Codex reads a server's tools once per process. */
  private appServerBoardTools: BoardToolset | null = null;
  private sessionId: string | null = null; // SocketAgent session id (= codex thread_id)
  private threadId: string | null = null;  // codex thread_id (for resume)
  private appServer: CodexAppServerClient | null = null;
  private appServerStopPromise: Promise<void> | null = null;
  private appServerInitialized = false;
  private appServerInitializePromise: Promise<void> | null = null;
  private appServerIdleStopTimer: ReturnType<typeof setTimeout> | null = null;
  private appServerSystemErrorTimer: ReturnType<typeof setTimeout> | null = null;
  private appServerTerminalFailureHandled = false;
  private appServerStopExpected = false;
  private appServerAuthenticationInvalidated = false;
  private appServerMcpRegistration: ReturnType<typeof registerCodexAppMcp> | null = null;
  private realtime: CodexRealtimeBridge | null = null;
  private activeAppServerTurnId: string | null = null;
  /**
   * Unified exec commands Codex left running after their turn, keyed by
   * process id. The app lists and stops them like Claude's background tasks.
   */
  private backgroundTerminals = new Map<string, { itemId: string; command: string }>();
  /** Picker entries from Codex's skills/list and installed plugins; replayed to a client that attaches. */
  private _lastSupportedCommands: SupportedCommandsServerMessage | null = null;
  /** Skills Codex reports, by lowercase name, for resolving a /name prompt. */
  private codexSkillIndex = new Map<string, CodexSupportedCommand>();
  private supportedCommandsRefresh: Promise<void> | null = null;
  private skillsChangedTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundTerminalRefresh: Promise<void> | null = null;
  private backgroundTerminalPoll: ReturnType<typeof setTimeout> | null = null;
  /** rootTurnId Codex reported for the active turn; a turn without one is its own root. */
  private activeAppServerRootTurnId: string | null = null;
  private _currentParentTurn: CodexTurnLineage | null = null;
  private appServerTurnSettler: { resolve: () => void; reject: (err: Error) => void } | null = null;
  private pendingAppServerTurnCompletion: ReturnType<typeof setTimeout> | null = null;
  private appServerAgentText = new Map<string, string>();
  private appServerReasoningText = new Map<string, string>();
  private appServerReasoningParents = new Map<string, string>();
  private appServerReasoningStartedAt = new Map<string, number>();
  private appServerPlanText = new Map<string, string>();
  private appServerToolOutput = new Map<string, string>();
  // Commands the capture hook rewrote, by item id: their capture file and its follower.
  private commandCaptures = new Map<string, { path: string; stop: () => void }>();
  private appServerActiveToolCalls = new Map<string, {
    tool: string;
    input: Record<string, unknown>;
    parentToolUseId?: string;
  }>();
  private appServerFileChangeDiff = new Map<string, string>();
  private appServerFileChangePaths = new Map<string, string[]>();
  private appServerSeenUserMessageItems = new Set<string>();
  /**
   * Root reply and reasoning items a steer cut off. Codex drops a reply it was
   * streaming when a steer arrives and never completes it, so these were
   * closed here; later events for them are ignored.
   */
  private appServerCutOffItems = new Set<string>();
  private appServerStreamParents = new Map<string, string>();
  private appServerAgentPhases = new Map<string, MessagePhase>();
  private codexSubagents = new Map<string, CodexSubagentState>();
  private lastSubagentSnapshotFingerprint: string | null = null;
  private _isCompacting = false;
  private _manualCompactionPending = false;
  private _rewindPending = false;
  private _compactStartedAt: string | null = null;
  private _compactBoundaryEmitted = false;
  private _compactBoundaryTrigger: "auto" | "manual" = "auto";
  private _isRunning = false;
  private _runStartedAt: string | null = null;
  private _model: string | null = null;
  private _effort: AgentEffort = "high";
  private _fastMode = false;
  private _sandbox: SandboxMode = "danger-full-access";
  private _approvalPolicy: CodexAppServerApprovalPolicy = "never";
  private _approvalsReviewer: CodexAppServerApprovalsReviewer = "user";
  private _permissionMode = "bypassPermissions";
  private _appendSystemPrompt = "";
  private _systemPromptOverride: string | undefined;
  private _pendingTransferContext: string | null = null;
  private _preparedRolloverSessionId: string | null = null;
  private _disallowedTools: string[] = [];
  private _collaborationMode: ModeKind = "default";
  private _ttsEnabled = false;
  private _ttsEngine: "system" | "kokoro_server" | "kokoro_device" = "system";
  private _kokoroVoice = "af_heart";
  private _kokoroSpeed = 1.0;
  private _stderrBuffer: string[] = [];
  private _abortRequested = false;
  // Persistence state — see runQuery/handleEvent for the buffer-then-flush
  // dance for the user prompt (prompt arrives before sessionId on first turn).
  private _sessionInfoSaved = false;
  /** Set before the first turn; stored on the record that turn creates. */
  sessionLifetime: SessionLifetime | undefined;
  private _pendingUserPrompt: { text: string; uuid: string; messageId?: string } | null = null;
  private _currentClientMessageId: string | null = null;
  private _currentPrompt = "";   // for SessionInfo.title on first save
  private _lastAssistantText = ""; // for messagePreview on turn.completed
  private _lastUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
    contextWindow: number;
  } | null = null;
  private _lastSupportedModels: SupportedModelsServerMessage | null = null;
  /** A model change made before a new thread had an ID, recorded once it does. */
  private pendingModelChange: { previous: string; next: string; reason: string; models: Array<Record<string, unknown>> } | null = null;
  private _queuedPrompts: QueuedPrompt[] = [];
  private _pendingAppServerSteers: PendingAppServerSteer[] = [];
  /** SocketAgent's own tool calls, which can move to the background mid-call. */
  private readonly appToolCalls = new AppToolCalls({
    sessionId: () => this.sessionId || "",
    send: (message) => this.send(message),
    appendHistory: (entry) => { if (this.sessionId) appendHistory(this.sessionId, entry); },
    changed: () => { this.sendBackgroundTerminals(); this.onActivity?.(); },
  });
  private pendingQuestions = new Map<string, PendingQuestion>();

  /** When the oldest card this session is waiting on opened, if any. */
  get oldestOpenCardAt(): number | undefined {
    return oldestOpenedAt(this.pendingQuestions);
  }
  private appServerQuestionByRequestId = new Map<string, string>();
  private connectedAppApprovals = new Set<string>();
  private clientSockets = new Set<ClientTransport>();
  private sessionEventDelivery = new SessionEventDelivery<ServerMessage>((message) => {
    this.dispatchToClients(message);
  });
  private streamSnapshots = new LatestSnapshotDispatcher<ServerMessage>((message) => {
    this.sendImmediately(message);
  });
  private appServerAuthCheck: Promise<CodexAuthScope> | null = null;
  private lastPrimaryAuthRequiredAt = 0;
  private surfacedMcpAuth = new Set<string>();
  /** Shows one card with the cause when this computer cannot reach the provider. */
  readonly connectionFailures = new ConnectionFailureReporter("codex", (message) => {
    const card: ErrorServerMessage = { type: "error", message, retryable: true, sessionId: this.sessionId || undefined };
    this.connectionChecked.add(card);
    this.send(card);
  });
  /** Error messages the connection check has already seen, so `send` passes them through. */
  private readonly connectionChecked = new WeakSet<ErrorServerMessage>();

  public onActivity?: () => void;
  public onBeforeRun?: (resumeSessionId?: string) => void;
  public onClose?: () => void;
  public onSessionIdChanged?: (previousSessionId: string, nextSessionId: string) => void;
  public onMonitorOutput?: (text: string) => void;
  public onAgentSessionRequest?: AgentSessionToolExecutor;
  /** Called for each question card this session sends, permission prompts included. */
  /** Called as a card is sent. "silent" keeps this card off the phone's notifications. */
  public onQuestionAsked?: (question: QuestionServerMessage) => QuestionNotice;
  public onComputersRequest?: ComputersToolExecutor;
  public replacesSessionId?: string;
  // Mirrors the cast-accessed private on ClaudeSession; used by index.ts to
  // tell us "this is a resume of session X" before runQuery is called.
  public _resumeSessionId?: string;

  constructor(
    private ws: ClientTransport,
    private cwd: string,
    private _plugins: SocketAgentPlugin[] = [],
  ) {
    this.attachWebSocket(ws);
  }

  // ─── Public API (subset of ClaudeSession) ────────────────────────────

  get isRunning(): boolean { return this._isRunning; }
  get isCompacting(): boolean { return this._isCompacting; }
  getDelegatedLiveActivity(): DelegatedAgentLiveActivity {
    const assistantText = [...this.appServerAgentText.entries()]
      .slice(-5)
      .map(([streamId, content]) => ({
        stream_id: streamId,
        content: content.slice(-6_000),
        ...(this.appServerStreamParents.get(streamId)
          ? {
              parent_tool_use_id:
                this.appServerStreamParents.get(streamId),
            }
          : {}),
      }));
    const activeTools = [...this.appServerActiveToolCalls.entries()]
      .slice(-10)
      .map(([toolUseId, call]) => ({
        tool_use_id: toolUseId,
        tool: call.tool,
        input: call.input,
        ...(call.parentToolUseId
          ? { parent_tool_use_id: call.parentToolUseId }
          : {}),
      }));
    return {
      running: this.isBusy,
      ...(assistantText.length > 0 ? { assistant_text: assistantText } : {}),
      ...(activeTools.length > 0 ? { active_tools: activeTools } : {}),
      ...(this.appServerReasoningText.size > 0
        ? { reasoning: { in_progress: true } }
        : {}),
    };
  }
  get isWarmIdle(): boolean {
    return !!this.appServer && !this.isBusy;
  }
  get hasLiveBackend(): boolean {
    return this.appServer !== null;
  }
  private get hasRunningSubagents(): boolean {
    return [...this.codexSubagents.values()].some(
      (agent) => agent.status === "pending" || agent.status === "running",
    );
  }
  get isBusy(): boolean {
    return this._isRunning
      || this.pendingAppServerTurnCompletion !== null
      || this._isCompacting
      || this._manualCompactionPending
      || this._rewindPending
      || this.appServerTurnSettler !== null
      || this._pendingUserPrompt !== null
      || this._queuedPrompts.length > 0
      || this._pendingAppServerSteers.length > 0
      || this.pendingQuestions.size > 0
      || this.hasRunningSubagents
      || this.backgroundTerminals.size > 0
      || this.appToolCalls.backgroundCount > 0;
  }

  private cancelPendingAppServerTurnCompletion(): boolean {
    if (!this.pendingAppServerTurnCompletion) return false;
    clearTimeout(this.pendingAppServerTurnCompletion);
    this.pendingAppServerTurnCompletion = null;
    return true;
  }

  /**
   * A completed root turn cannot still own an active foreground tool. Codex
   * occasionally omits item/completed after interruption or process trouble;
   * settle those calls once so pooled-session replay cannot resurrect them.
   */
  private settleActiveAppServerToolCalls(output: string): void {
    const sid = this.sessionId;
    if (!sid || this.appServerActiveToolCalls.size === 0) return;
    const historyEntries: HistoryEntry[] = [];
    // A command still running in a background terminal settles when Codex
    // reports its exit, not when the turn that started it ends.
    const backgroundItemIds = new Set([...this.backgroundTerminals.values()].map((terminal) => terminal.itemId));
    const kept = new Map([...this.appServerActiveToolCalls].filter(([toolUseId]) => backgroundItemIds.has(toolUseId)));
    for (const [toolUseId, call] of this.appServerActiveToolCalls.entries()) {
      if (kept.has(toolUseId)) continue;
      this.send({
        type: "tool_result",
        toolUseId,
        output,
        sessionId: sid,
        ...(call.parentToolUseId ? { parentToolUseId: call.parentToolUseId } : {}),
      });
      historyEntries.push({
        role: "tool_result",
        content: output,
        toolUseId,
        toolOutput: output,
        ...(call.parentToolUseId ? { parentToolUseId: call.parentToolUseId } : {}),
        timestamp: now(),
      });
      this.appServerToolOutput.delete(toolUseId);
    }
    appendHistoryBulk(sid, historyEntries);
    this.appServerActiveToolCalls = kept;
  }

  /**
   * Reads Codex's background terminals for this thread and tells the app
   * about any change. Codex has no change notification, so this runs when a
   * turn or command settles and on a timer while terminals remain.
   */
  refreshBackgroundTerminals(): Promise<void> {
    if (this.backgroundTerminalRefresh) return this.backgroundTerminalRefresh;
    const refresh = (async () => {
      const client = this.appServer;
      const threadId = this.threadId;
      if (!client || !threadId || !this.appServerInitialized) {
        this.applyBackgroundTerminals([]);
        return;
      }
      const terminals: ThreadBackgroundTerminal[] = [];
      let cursor: string | null = null;
      do {
        const response: unknown = await client.request("thread/backgroundTerminals/list", { threadId, cursor, limit: 50 });
        const page = parseCodexResponse("thread/backgroundTerminals/list", response);
        terminals.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      this.applyBackgroundTerminals(terminals);
    })().catch((error: unknown) => {
      // An older CLI has no terminal list; nothing is tracked then.
      if (error instanceof CodexAppServerProtocolError && error.unsupportedMethod) {
        this.applyBackgroundTerminals([]);
        return;
      }
      console.warn(`[codex app-server] Could not list background terminals: ${codexAppServerErrorMessage(error, String(error))}`);
    }).finally(() => {
      this.backgroundTerminalRefresh = null;
    });
    this.backgroundTerminalRefresh = refresh;
    return refresh;
  }

  private applyBackgroundTerminals(terminals: ThreadBackgroundTerminal[]): void {
    const next = new Map(terminals.map((terminal) => [terminal.processId, { itemId: terminal.itemId, command: terminal.command }]));
    const changed = next.size !== this.backgroundTerminals.size
      || [...next.keys()].some((processId) => !this.backgroundTerminals.has(processId));
    this.backgroundTerminals = next;
    if (this.backgroundTerminalPoll) {
      clearTimeout(this.backgroundTerminalPoll);
      this.backgroundTerminalPoll = null;
    }
    if (next.size > 0) {
      this.backgroundTerminalPoll = setTimeout(() => {
        this.backgroundTerminalPoll = null;
        void this.refreshBackgroundTerminals();
      }, CODEX_BACKGROUND_TERMINAL_POLL_MS);
      this.backgroundTerminalPoll.unref?.();
    }
    if (!changed) return;
    this.sendBackgroundTerminals();
    this.onActivity?.();
    // The last terminal ending may leave the session idle.
    if (next.size === 0) {
      if (!this.isBusy) void this.releaseAppServerThreadWriter();
      this.scheduleAppServerIdleStop();
    }
  }

  private sendBackgroundTerminals(ws?: ClientTransport): void {
    const sid = this.sessionId;
    if (!sid) return;
    const message: BackgroundTasksChangedServerMessage = {
      type: "background_tasks_changed",
      tasks: [
        ...[...this.backgroundTerminals].map(([processId, terminal]) => ({
          taskId: processId,
          taskType: "codex_terminal",
          description: terminal.command,
          toolUseId: terminal.itemId,
        })),
        ...this.appToolCalls.backgroundTasks,
      ],
      sessionId: sid,
    };
    if (ws) this.sendTo(ws, message);
    else this.send(message);
  }

  private scheduleAppServerTurnCompletion(status = "completed"): void {
    this.cancelPendingAppServerTurnCompletion();
    this.pendingAppServerTurnCompletion = setTimeout(() => {
      this.pendingAppServerTurnCompletion = null;
      this.settleActiveAppServerToolCalls("");
      const sid = this.sessionId;
      if (sid) {
        const usage = this._lastUsage ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          contextWindow: 0,
        };
        this.send({
          type: "result",
          content: this._lastAssistantText,
          sessionId: sid,
          usage,
          resultSubtype: status === "interrupted" ? "interrupted" : "success",
          stopReason: status === "interrupted" ? "interrupted" : undefined,
        });
        updateSessionActivity(sid, this._lastAssistantText, usage);
      }
      this._isRunning = false;
      this._runStartedAt = null;
      this.onActivity?.();
      const settler = this.appServerTurnSettler;
      this.appServerTurnSettler = null;
      settler?.resolve();
      void this.reconcileCodexSubagents();
    }, CODEX_TURN_COMPLETION_GRACE_MS);
    this.pendingAppServerTurnCompletion.unref?.();
  }
  get activeStartedAt(): string | null {
    if (this._isCompacting) return this._compactStartedAt || this._runStartedAt;
    if (this.isBusy) {
      return this._runStartedAt
        || [...this.codexSubagents.values()]
          .filter((agent) => agent.status === "pending" || agent.status === "running")
          .map((agent) => agent.startedAt)
          .sort()[0]
        || null;
    }
    return null;
  }
  get driver(): CodexDriver { return "app-server"; }
  get permissionMode(): string {
    return this._permissionMode;
  }
  get sessionModel(): string | null { return this._model; }
  get lastUsage(): NonNullable<CodexSession["_lastUsage"]> | null { return this._lastUsage; }
  /** Background terminal process ids, and SocketAgent calls in the background, mapped to their item ids. */
  get activeBackgroundTasks(): Map<string, string> {
    return new Map([
      ...[...this.backgroundTerminals].map(([processId, terminal]): [string, string] => [processId, terminal.itemId]),
      ...this.appToolCalls.backgroundTasks.map((task): [string, string] => [task.taskId, task.toolUseId]),
    ]);
  }
  get lastPreview(): string { return this._lastAssistantText; }
  getSessionId(): string | null { return this.sessionId; }
  getCwd(): string { return this.cwd; }
  getActiveToolCall(): { toolUseId: string; name: string } | null {
    if (!this._isRunning && !this.pendingAppServerTurnCompletion) return null;
    const activeCalls = [...this.appServerActiveToolCalls.entries()];
    const active = activeCalls.length > 0
      ? activeCalls[activeCalls.length - 1]
      : undefined;
    return active ? { toolUseId: active[0], name: active[1].tool } : null;
  }
  getAccumulatedBashOutput(): string | null { return null; }
  setSandbox(mode: SandboxMode): void {
    this._sandbox = mode;
    this._permissionMode = mode === "read-only"
      ? "plan"
      : mode === "danger-full-access"
        ? "bypassPermissions"
        : "default";
  }

  /** Mirrors ClaudeSession.setModel — async to match signature. Records a model-change card. */
  async setModel(model?: string): Promise<void> {
    const previous = this._model;
    this.applyModel(model);
    const change = recordModelChange(this.sessionId || this._resumeSessionId, previous, model, this._lastSupportedModels?.models ?? []);
    if (change) this.send(change);
  }

  private applyModel(model?: string): void {
    this._model = model ?? null;
    this.normalizeEffortForModel(this._model);
    this.persistAgentSettings({ model: this._model || undefined, effort: this._effort });
    this.updateCachedSupportedModelSelection();
    if (this._lastSupportedModels) this.send(this._lastSupportedModels);
  }

  private flushPendingModelChange(): void {
    const pending = this.pendingModelChange;
    if (!pending || !this.sessionId) return;
    this.pendingModelChange = null;
    const change = recordModelChange(this.sessionId, pending.previous, pending.next, pending.models, pending.reason);
    if (change) this.send(change);
  }

  /**
   * Maps SocketAgent permission modes onto Codex sandbox + approval policy.
   * Regular Yolo keeps approval callbacks enabled so SocketAgent can still
   * enforce protected-file rules while auto-approving everything else.
   */
  async setPermissionMode(mode: string, options: { recordHistory?: boolean } = {}): Promise<void> {
    const previousMode = this._permissionMode;
    if (mode !== previousMode && (this._isRunning || this._isCompacting)) {
      this.send({ type: "permission_mode_changed", permissionMode: previousMode, sessionId: this.sessionId || "" });
      throw new Error("Stop the current Codex run before changing its permissions. The current permission mode has not changed.");
    }
    this._permissionMode = mode;
    this._approvalsReviewer = "user";
    switch (mode) {
      case "plan":
        this._sandbox = "read-only";
        this._approvalPolicy = "untrusted";
        break;
      case "bypassPermissions":
        this._sandbox = "danger-full-access";
        this._approvalPolicy = "untrusted";
        break;
      case "superYolo":
        this._sandbox = "danger-full-access";
        this._approvalPolicy = "never";
        break;
      default:
        this._sandbox = "workspace-write";
        this._approvalPolicy = "untrusted";
        break;
    }
    this.persistPermissionMode();
    if (options.recordHistory !== false && previousMode !== this._permissionMode) {
      this.appendPermissionModeHistory();
    }
    if (mode === "superYolo") this.resolvePendingSuperYoloGitHubConfirmations();
  }

  private currentConnectedAppApprovals(): Set<string> {
    const approvals = new Set(this.connectedAppApprovals);
    const sid = this.sessionId || this._resumeSessionId;
    const stored = sid ? getSession(sid)?.agentSettings?.connectedAppApprovals : undefined;
    for (const app of stored || []) {
      const normalized = String(app || "").trim().toLowerCase();
      if (normalized) approvals.add(normalized);
    }
    return approvals;
  }

  private rememberConnectedAppApproval(appKey: string): void {
    this.connectedAppApprovals.add(appKey);
    const sid = this.sessionId || this._resumeSessionId;
    if (!sid) return;
    updateSessionAgentSettings(sid, {
      connectedAppApprovals: [...this.currentConnectedAppApprovals()].sort(),
    });
  }

  private shouldAutoApproveConnectedApp(appKey: string): boolean {
    return this.currentConnectedAppApprovals().has(appKey)
      || (this._permissionMode === "superYolo" && appKey === "github");
  }

  private resolvePendingSuperYoloGitHubConfirmations(): void {
    for (const [questionId, pending] of [...this.pendingQuestions]) {
      if (pending.questionData?.type !== "question") continue;
      const questions = pending.questionData.questions;
      if (questions.length === 0) continue;
      const confirmations = questions.map((question) =>
        connectedAppConfirmation(String(question?.question || ""), question?.options || []),
      );
      if (confirmations.some((confirmation: ConnectedAppConfirmation | null) => confirmation?.appKey !== "github")) {
        continue;
      }
      const answers: Record<string, string> = {};
      questions.forEach((question, index) => {
        answers[String(question.question)] = confirmations[index]!.approveLabel;
      });
      this.pendingQuestions.delete(questionId);
      this.clearAppServerQuestionMapping(questionId);
      pending.resolve(answers);
      const sid = this.sessionId || this._resumeSessionId || "";
      if (sid) markQuestionAnswered(sid, questionId, answers);
      this.send({ type: "question_answered", questionId, sessionId: sid, answers });
    }
  }

  private persistPermissionMode(): void {
    if (!this.sessionId) return;
    const session = getSession(this.sessionId);
    if (!session) return;
    session.permissionMode = this._permissionMode;
    saveSession(session);
  }

  private appendPermissionModeHistory(): void {
    if (!this.sessionId) return;
    appendHistory(this.sessionId, {
      role: "permission_mode",
      content: "",
      permissionMode: this._permissionMode,
      timestamp: now(),
    });
  }

  setWebSocket(ws: ClientTransport, deferLiveReplay = false): void {
    this.attachWebSocket(ws);
    if (this._lastSupportedModels) this.sendTo(ws, this._lastSupportedModels);
    if (!deferLiveReplay) {
      this.sessionEventDelivery.replayTo((message) => {
        this.sendTo(ws, message);
      });
    }
  }

  acknowledgeSessionEvent(deliveryId: string): boolean {
    return this.sessionEventDelivery.acknowledge(deliveryId);
  }
  replayLiveState(ws: ClientTransport = this.ws): void {
    const sid = this.sessionId || "";
    if (!sid) return;

    if (!this._isRunning && !this.pendingAppServerTurnCompletion) {
      this.settleActiveAppServerToolCalls("");
    }

    this.sessionEventDelivery.replayTo((message) => {
      this.sendTo(ws, message);
    });

    for (const [toolUseId, call] of this.appServerActiveToolCalls.entries()) {
      if (this.sessionEventDelivery.hasPending("tool_call", toolUseId)) continue;
      this.sendTo(ws, {
        type: "tool_call",
        tool: call.tool,
        input: call.input,
        toolUseId,
        sessionId: sid,
        replay: true,
        ...(call.parentToolUseId ? { parentToolUseId: call.parentToolUseId } : {}),
      });
    }

    for (const [itemId, content] of this.appServerReasoningText.entries()) {
      if (content) {
        const parentToolUseId = this.appServerReasoningParents.get(itemId);
        this.sendTo(ws, {
          type: "thinking",
          content,
          sessionId: sid,
          streamId: itemId,
          replay: true,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
      }
    }

    for (const [streamId, content] of this.appServerAgentText.entries()) {
      if (content) {
        const parentToolUseId = this.appServerStreamParents.get(streamId);
        this.sendTo(ws, {
          type: "text",
          content,
          sessionId: sid,
          streamId,
          replay: true,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
      }
    }
    for (const pendingSecureInput of pendingSecureInputMessagesForSession(sid)) {
      this.sendTo(ws, pendingSecureInput);
    }
    for (const pending of this.pendingQuestions.values()) {
      if (pending.questionData) this.sendTo(ws, pending.questionData);
    }
    this.sendSubagentSnapshot(ws);
    if (this.activeBackgroundTasks.size > 0) this.sendBackgroundTerminals(ws);
    if (this._lastSupportedCommands) this.sendTo(ws, this._lastSupportedCommands);
    void this.reconcileCodexSubagents();
  }

  private codexSubagentToolUseId(agentId: string): string {
    return `codex-subagent:${agentId}`;
  }

  private subagentDescription(agentPath: string, agentId: string): string {
    const leaf = agentPath.split(/[\\/]/).filter(Boolean).pop() || "Codex agent";
    const readable = leaf.replace(/[_-]+/g, " ").trim();
    return readable || `Codex agent ${agentId.slice(0, 8)}`;
  }

  /** Codex subagents at work, for the session list. */
  runningSubagents(): SessionSubagent[] {
    return [...this.codexSubagents.values()]
      .filter((agent) => codexSubagentIsActive(agent.status))
      .map(({ toolUseId, description, model, parentToolUseId }) => ({
        toolUseId,
        description,
        ...(model ? { model } : {}),
        ...(parentToolUseId ? { parentToolUseId } : {}),
      }));
  }

  private sendSubagentSnapshot(ws?: ClientTransport): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    // Terminal children carry their outcome through reconnects too.
    const tasks = [...this.codexSubagents.values()].map((agent) => ({
      agentId: agent.agentId,
      toolUseId: agent.toolUseId,
      description: agent.description,
      subagentType: agent.subagentType,
      startedAt: agent.startedAt,
      status: agent.status,
      ...(agent.prompt ? { prompt: agent.prompt } : {}),
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
      ...(agent.agentPath ? { agentPath: agent.agentPath } : {}),
      ...(agent.parentToolUseId ? { parentToolUseId: agent.parentToolUseId } : {}),
    }));
    const fingerprint = JSON.stringify(tasks);
    if (!ws && fingerprint === this.lastSubagentSnapshotFingerprint) return;
    if (!ws) this.lastSubagentSnapshotFingerprint = fingerprint;
    const message: ActiveSubagentsServerMessage = {
      type: "active_subagents",
      sessionId,
      backend: "codex",
      replace: true,
      tasks,
    };
    if (ws) this.sendTo(ws, message);
    else this.send(message);
  }

  private registerCodexSubagent(
    agentId: string,
    options: {
      agentPath?: string;
      prompt?: string;
      model?: string;
      reasoningEffort?: string;
      startedAt?: string;
      parentToolUseId?: string;
    } = {},
  ): CodexSubagentState | null {
    const sessionId = this.sessionId;
    if (!sessionId || !agentId || agentId === this.threadId) return null;
    const existing = this.codexSubagents.get(agentId);
    if (existing) {
      let changed = false;
      if (options.agentPath && options.agentPath !== existing.agentPath) {
        existing.agentPath = options.agentPath;
        existing.subagentType = options.agentPath.split(/[\\/]/).filter(Boolean).pop() || existing.subagentType;
        if (!existing.prompt) {
          existing.description = this.subagentDescription(options.agentPath, agentId);
        }
        changed = true;
      }
      if (options.prompt && options.prompt !== existing.prompt) {
        existing.prompt = options.prompt;
        existing.description = options.prompt.trim().slice(0, 160);
        changed = true;
      }
      if (options.model && options.model !== existing.model) {
        existing.model = options.model;
        changed = true;
      }
      if (options.reasoningEffort && options.reasoningEffort !== existing.reasoningEffort) {
        existing.reasoningEffort = options.reasoningEffort;
        changed = true;
      }
      if (options.parentToolUseId && options.parentToolUseId !== existing.parentToolUseId) {
        existing.parentToolUseId = options.parentToolUseId;
        changed = true;
      }
      if (changed) this.publishCodexSubagent(existing);
      return existing;
    }

    const agentPath = options.agentPath || "";
    const description = options.prompt?.trim().slice(0, 160)
      || this.subagentDescription(agentPath, agentId);
    const state: CodexSubagentState = {
      agentId,
      toolUseId: this.codexSubagentToolUseId(agentId),
      description,
      subagentType: agentPath.split(/[\\/]/).filter(Boolean).pop() || "codex",
      startedAt: options.startedAt || now(),
      status: "pending",
      ...(options.prompt ? { prompt: options.prompt } : {}),
      model: options.model || this.codexModel(),
      reasoningEffort: options.reasoningEffort || this.codexReasoningEffort(),
      ...(agentPath ? { agentPath } : {}),
      ...(options.parentToolUseId ? { parentToolUseId: options.parentToolUseId } : {}),
      everActive: false,
      completedTurnIds: new Set(),
      revision: 0,
    };
    this.codexSubagents.set(agentId, state);
    this.onActivity?.();

    this.publishCodexSubagent(state);
    return state;
  }

  private codexSubagentInput(state: CodexSubagentState): Record<string, unknown> {
    return {
      description: state.description,
      prompt: state.prompt || "",
      subagent_type: state.subagentType,
      agentId: state.agentId,
      ...(state.model ? { model: state.model } : {}),
      ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
      ...(state.agentPath ? { agentPath: state.agentPath } : {}),
    };
  }

  private publishCodexSubagent(state: CodexSubagentState): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const input = this.codexSubagentInput(state);
    this.send({
      type: "tool_call",
      tool: "Agent",
      input,
      toolUseId: state.toolUseId,
      sessionId,
      ...(state.parentToolUseId ? { parentToolUseId: state.parentToolUseId } : {}),
    });
    appendHistory(sessionId, {
      role: "tool_call",
      content: state.description,
      toolName: "Agent",
      toolInput: input,
      toolUseId: state.toolUseId,
      ...(state.parentToolUseId ? { parentToolUseId: state.parentToolUseId } : {}),
      timestamp: state.startedAt,
    });
    this.sendSubagentSnapshot();
  }

  private reportCodexSubagentAssignment(agentPath: string, prompt: string): boolean {
    const normalizedPath = agentPath.trim().replace(/\/+$/, "");
    const normalizedPrompt = prompt.trim();
    if (!normalizedPath || !normalizedPrompt) return false;
    const agent = [...this.codexSubagents.values()].find(
      (candidate) => candidate.agentPath?.trim().replace(/\/+$/, "") === normalizedPath,
    );
    if (!agent) return false;
    this.registerCodexSubagent(agent.agentId, {
      agentPath: normalizedPath,
      prompt: normalizedPrompt,
    });
    return true;
  }

  private updateCodexSubagentStatus(agentId: string, rawStatus: string, message?: string): void {
    const agent = this.codexSubagents.get(agentId);
    if (!agent) return;
    const status = normalizeCodexSubagentStatus(rawStatus);
    if (!status) return;
    // Idle precedes turn/completed, whose payload owns failed/interrupted state.
    if (rawStatus === "idle" && (!agent.everActive || agent.activeTurnId)) return;
    if (rawStatus === "idle" && !codexSubagentIsActive(agent.status)) return;
    if (["notLoaded", "notFound", "shutdown"].includes(rawStatus) && !codexSubagentIsActive(agent.status)) return;
    agent.revision++;
    if (codexSubagentIsActive(status)) {
      agent.everActive = true;
    }
    if (agent.status === status) return;
    agent.status = status;
    this.onActivity?.();

    if (!codexSubagentIsActive(status) && this.sessionId) {
      agent.activeTurnId = undefined;
      const output = message || `Codex subagent ${status}`;
      this.send({
        type: "tool_result",
        toolUseId: agent.toolUseId,
        output,
        subagentStatus: status,
        sessionId: this.sessionId,
      });
      this.send({
        type: "subagent_result",
        parentToolUseId: agent.toolUseId,
        content: output,
        subagentStatus: status,
        sessionId: this.sessionId,
      });
      appendHistory(this.sessionId, {
        role: "tool_result",
        content: output,
        toolUseId: agent.toolUseId,
        toolOutput: output,
        subagentStatus: status,
        timestamp: now(),
      });
    }
    this.sendSubagentSnapshot();
    if (!this.hasRunningSubagents && !this._isRunning) {
      this.scheduleAppServerIdleStop();
    }
  }

  private subagentReconciliation: Promise<void> | null = null;

  private reconcileCodexSubagents(): Promise<void> {
    if (this.subagentReconciliation) return this.subagentReconciliation;
    const client = this.appServer;
    if (!client) return Promise.resolve();
    const reconcile = async () => {
      for (const agent of this.codexSubagents.values()) {
        if (!codexSubagentIsActive(agent.status)) continue;
        const revision = agent.revision;
        try {
          const response = await client.readThread({ threadId: agent.agentId, includeTurns: false });
          if (this.appServer !== client || agent.revision !== revision) continue;
          const thread = isCodexRecord(response) && isCodexRecord(response.thread) ? response.thread : undefined;
          const runtimeStatus = isCodexRecord(thread?.status) ? thread.status.type : undefined;
          if (runtimeStatus === "idle") {
            // Fetch terminal details only when the runtime says work has ended.
            const terminalResponse = await client.readThread({ threadId: agent.agentId, includeTurns: true });
            if (this.appServer !== client || agent.revision !== revision) continue;
            if (!isCodexRecord(terminalResponse) || !isCodexRecord(terminalResponse.thread)) continue;
            const terminalThread = terminalResponse.thread;
            if (!isCodexRecord(terminalThread.status) || terminalThread.status.type !== "idle") continue;
            const lastTurn = codexRecordArray(terminalThread.turns).at(-1);
            const terminalStatus = normalizeCodexSubagentStatus(lastTurn?.status);
            if (!terminalStatus || codexSubagentIsActive(terminalStatus)) continue;
            agent.activeTurnId = undefined;
            if (typeof lastTurn?.id === "string" && lastTurn.id) agent.completedTurnIds.add(lastTurn.id);
            const errorMessage = isCodexRecord(lastTurn?.error) && typeof lastTurn.error.message === "string"
              ? lastTurn.error.message : undefined;
            this.updateCodexSubagentStatus(agent.agentId, terminalStatus, errorMessage);
          } else if (typeof runtimeStatus === "string" && runtimeStatus) {
            this.updateCodexSubagentStatus(agent.agentId, runtimeStatus);
          }
        } catch {
          // A failed read is not evidence that the child finished.
        }
      }
    };
    this.subagentReconciliation = reconcile().finally(() => { this.subagentReconciliation = null; });
    return this.subagentReconciliation;
  }

  private parentToolUseIdForThread(threadId: unknown): string | undefined {
    const id = String(threadId || "");
    if (!id || id === this.threadId) return undefined;
    return this.codexSubagents.get(id)?.toolUseId
      || this.registerCodexSubagent(id)?.toolUseId;
  }
  detachWebSocket(): void {
    // Keep attached sockets until they close so a second resume cannot steal
    // the live stream from an existing app view. The app filters by sessionId.
  }

  // ─── Shims for ClaudeSession surface area ────────────────────────────
  // Some are meaningful for Codex, others remain no-ops where Codex has no
  // matching runtime control.
  setEffort(e: string): void {
    if (isSocketAgentEffort(e)) {
      this._effort = e;
      this.persistAgentSettings({ effort: e });
    }
  }
  setCodexFastMode(enabled: boolean): void {
    this._fastMode = enabled;
    this.persistAgentSettings({ codexFastMode: enabled });
  }
  setThinking(_t: unknown): void {}
  setDisallowedTools(tools: string[]): void {
    this._disallowedTools = [...tools];
    this.persistAgentSettings({ disallowedTools: this._disallowedTools });
  }
  setAppendSystemPrompt(s: string, options: { inherited?: boolean; clearOverride?: boolean } = {}): void {
    this._appendSystemPrompt = s;
    if (options.clearOverride) {
      this._systemPromptOverride = undefined;
      this.persistAgentSettings({ systemPrompt: undefined });
    } else if (!options.inherited) {
      this._systemPromptOverride = s;
      this.persistAgentSettings({ systemPrompt: s });
    }
  }
  setPendingTransferContext(context: string): void {
    this._pendingTransferContext = context.trim() || null;
  }
  prepareContextRollover(previousSessionId: string, context: string): void {
    if (this.isBusy) throw new Error("Cannot roll over a running Codex session");
    this._preparedRolloverSessionId = previousSessionId;
    this.replacesSessionId = previousSessionId;
    this.sessionId = null;
    this.threadId = null;
    this._resumeSessionId = undefined;
    this._sessionInfoSaved = false;
    this._lastUsage = null;
    this.setPendingTransferContext(context);
  }
  setCodexCollaborationMode(mode: string): void {
    const trimmed = mode.trim() || "default";
    if (trimmed !== "default" && trimmed !== "plan") throw new Error(`Unsupported Codex collaboration mode: ${trimmed}`);
    this._collaborationMode = trimmed;
    this.persistAgentSettings({ codexCollaborationMode: this._collaborationMode });
  }
  getCodexCollaborationMode(): string {
    return this._collaborationMode;
  }
  getCodexFastMode(): boolean {
    return this._fastMode;
  }
  getAgentSettings(): AgentSessionSettings {
    return {
      ...(this._model ? { model: this._model } : {}),
      effort: this._effort,
      codexFastMode: this._fastMode,
      codexCollaborationMode: this._collaborationMode,
      disallowedTools: [...this._disallowedTools],
      ...(this._systemPromptOverride !== undefined ? { systemPrompt: this._systemPromptOverride } : {}),
    };
  }

  private persistAgentSettings(patch: Partial<AgentSessionSettings>): void {
    const sid = this.sessionId || this._resumeSessionId;
    if (sid) updateSessionAgentSettings(sid, patch);
  }
  setResumeSessionAt(_uuid: string): void {}
  setTtsEnabled(b: boolean): void { this._ttsEnabled = b; }
  setTtsEngine(e: string): void {
    if (e === "system" || e === "kokoro_server" || e === "kokoro_device") {
      this._ttsEngine = e;
    }
  }
  setKokoroVoice(v: string): void { this._kokoroVoice = v; }
  setKokoroSpeed(s: number): void { this._kokoroSpeed = s; }
  /** Shows the Transcript access card to this chat's user and waits, whatever the permission mode. */
  askTranscriptAccess(request: TranscriptAccessRequest, signal?: AbortSignal): Promise<TranscriptAccessChoice> {
    if (this._abortRequested) return Promise.resolve("deny");
    return requestTranscriptAccess(this.getSessionContext(), request, signal);
  }

  /** The waiting card with this ID: what permission it asks for, and where to hear that it settled. */
  pendingCard(questionId: string): PendingInteractiveAnswer | undefined {
    return this.pendingQuestions.get(questionId);
  }

  /** The question with this ID while it still waits for an answer. */
  pendingQuestion(questionId: string): QuestionServerMessage | undefined {
    const data = this.pendingQuestions.get(questionId)?.questionData;
    return data?.type === "question" ? data : undefined;
  }

  resolveQuestion(questionId: string, answers: Record<string, string>): boolean {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return false;
    this.pendingQuestions.delete(questionId);
    this.clearAppServerQuestionMapping(questionId);
    pending.resolve(answers);
    const sid = this.sessionId || this._resumeSessionId;
    if (sid) markQuestionAnswered(sid, questionId, answers);
    return true;
  }

  private clearAppServerQuestionMapping(questionId: string): void {
    for (const [requestId, mappedQuestionId] of this.appServerQuestionByRequestId) {
      if (mappedQuestionId === questionId) this.appServerQuestionByRequestId.delete(requestId);
    }
  }

  private resolveAppServerRequest(requestId: unknown): void {
    const key = String(requestId ?? "");
    const questionId = this.appServerQuestionByRequestId.get(key);
    if (!questionId) return;
    this.appServerQuestionByRequestId.delete(key);
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return;
    this.pendingQuestions.delete(questionId);
    if (pending.cancel) { pending.cancel(); return; }
    pending.resolve({});
    const sid = this.sessionId || this._resumeSessionId || "";
    if (sid) markQuestionAnswered(sid, questionId, {});
    this.send({ type: "question_answered", questionId, sessionId: sid, answers: {} });
  }
  submitAuthCode(_code: string): void {}
  interrupt(): void { this.abort(); }
  stopMonitoring(taskId: string): void {
    // The app's stop button is a process stop, not merely an unsubscribe.
    // The Monitor tool's enabled=false path still leaves the process running.
    stopAppMonitor(taskId, true, true);
  }

  /**
   * Moves the SocketAgent tool call or shell command behind [toolUseId] to
   * the background. Codex reads messages while a tool runs, so this only frees
   * the turn. The result goes to the main agent, so a subagent's own calls
   * stay put.
   */
  async backgroundTask(toolUseId: string): Promise<boolean> {
    const card = this.appServerActiveToolCalls.get(toolUseId);
    if (card?.parentToolUseId) return false;
    if (this.appToolCalls.background(toolUseId)) return true;
    if (card?.tool !== "Bash" || !this.activeAppServerTurnId) return false;
    // Interrupting a turn leaves its commands running in background terminals.
    this.appToolCalls.moveCommand(card.tool, card.input, toolUseId);
    await this.interruptAndCarryOn(movedCommandMessage(card.tool));
    return true;
  }

  /** Cancels the turn with its running [tool] call, then carries on in a new one. */
  async interruptTool(tool: string): Promise<void> {
    await this.interruptAndCarryOn(interruptedToolMessage(tool));
  }

  private async interruptAndCarryOn(text: string): Promise<void> {
    const turnId = this.activeAppServerTurnId;
    if (!this._isRunning || !this.appServer || !this.threadId || !turnId) return;
    const carriedOn = new Promise<void>((resolve, reject) => {
      this._queuedPrompts.push({ text, priority: "now", resolve, reject });
    });
    await this.appServer.interruptTurn({ threadId: this.threadId, turnId });
    await carriedOn;
  }

  /** Stops a background terminal by process id or by its command item id. */
  async stopTask(taskId: string): Promise<void> {
    if (this.appToolCalls.stop(taskId)) return;
    const processId = this.backgroundTerminals.has(taskId)
      ? taskId
      : [...this.backgroundTerminals].find(([, terminal]) => terminal.itemId === taskId)?.[0];
    const client = this.appServer;
    const threadId = this.threadId;
    if (!processId || !client || !threadId) return;
    const result = parseCodexResponse("thread/backgroundTerminals/terminate",
      await client.request("thread/backgroundTerminals/terminate", { threadId, processId }));
    if (!result.terminated) console.warn(`[codex app-server] Background terminal ${processId} was not terminated`);
    await this.refreshBackgroundTerminals();
  }
  async mcpServerStatus(): Promise<McpServerStatusEntry[]> {
    await this.ensureAppServer();
    try {
      return (await this.listMcpServers()).map(codexMcpStatusEntry);
    } finally {
      this.scheduleAppServerIdleStop();
    }
  }

  /** Every configured MCP server, with this thread's runtime state when a thread exists. */
  private async listMcpServers(): Promise<McpServerStatus[]> {
    const client = this.appServer;
    if (!client) return [];
    const servers: McpServerStatus[] = [];
    let cursor: string | null = null;
    do {
      const response: unknown = await client.request("mcpServerStatus/list", {
        threadId: this.threadId || undefined, cursor, limit: 50,
      });
      const page = parseCodexResponse("mcpServerStatus/list", response);
      servers.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return servers;
  }

  /** Codex has no per-server reconnect; a config reload restarts them all. */
  async reconnectMcpServer(_name: string): Promise<{ success: boolean; error?: string }> {
    await this.ensureAppServer();
    try {
      await this.appServer!.request("config/mcpServer/reload", undefined);
      return { success: true };
    } finally {
      this.scheduleAppServerIdleStop();
    }
  }

  async toggleMcpServer(name: string, _enabled: boolean): Promise<void> {
    throw new Error(`Codex enables ${name} in config.toml, not per session.`);
  }

  /**
   * Starts an OAuth sign-in for one MCP server. Codex answers with the
   * authorization URL and later reports the outcome through
   * mcpServer/oauthLogin/completed; both reach the app as their own messages.
   */
  async loginMcpServer(name: string): Promise<void> {
    await this.ensureAppServer();
    const response: unknown = await this.appServer!.request("mcpServer/oauth/login", {
      name, threadId: this.threadId || undefined,
    });
    const login = parseCodexResponse("mcpServer/oauth/login", response);
    this.send({
      type: "mcp_login_started",
      serverName: name,
      loginId: login.loginId,
      url: login.authorizationUrl,
      sessionId: this.sessionId || undefined,
    });
  }

  /** After a sign-in, the thread's connection to the server picks up the new token. */
  private async pushMcpStatusAfterLogin(): Promise<void> {
    try {
      await this.appServer?.request("config/mcpServer/reload", undefined);
      const servers = await this.mcpServerStatus();
      this.send({ type: "mcp_status", servers, sessionId: this.sessionId || undefined });
    } catch (error) {
      console.warn(`[Codex] MCP status refresh after sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async rewindFiles(_uuid: string, _dryRun = false): Promise<{ success: boolean; restored: string[] }> {
    return { success: false, restored: [] };
  }

  async forkAppServerThread(sourceThreadId: string): Promise<{ threadId: string }> {
    await this.ensureAppServer();
    const forked = await this.appServer!.forkThread({
      ...this.buildAppServerThreadParams(),
      threadId: sourceThreadId,
    });
    const threadId = this.extractThreadId(forked);
    if (!threadId) throw new Error("codex app-server did not return a forked thread id");
    this.threadId = threadId;
    this.sessionId = threadId;
    this._sessionInfoSaved = true;
    return { threadId };
  }

  async compactAppServerThread(threadId = this.threadId || this.sessionId || this._resumeSessionId): Promise<void> {
    if (!threadId) throw new Error("No Codex thread id to compact");
    if (this.isBusy) throw new Error("Wait for the current Codex operation to finish before compacting");
    await this.ensureAppServer();
    this._manualCompactionPending = true;
    this._isCompacting = true;
    this._compactStartedAt = new Date().toISOString();
    this._compactBoundaryEmitted = false;
    this._compactBoundaryTrigger = "manual";
    this.send({ type: "compacting", active: true, sessionId: threadId });
    try {
      await this.appServer!.resumeThread({ ...this.buildAppServerThreadParams(), threadId });
      await this.appServer!.compactThreadAndWait(threadId);
    } catch (error) {
      await this.stopAppServerClient(true);
      throw error;
    } finally {
      this._manualCompactionPending = false;
      this._isCompacting = false;
      this._compactStartedAt = null;
      this.send({ type: "compacting", active: false, sessionId: threadId });
      await this.releaseAppServerThreadWriter();
      this.scheduleAppServerIdleStop();
    }
  }

  async rewindConversationToMessage(uuid: string, dryRun = false, threadId = this.threadId || this.sessionId || this._resumeSessionId) {
    if (!threadId) throw new Error("No Codex thread selected");
    if (this.isBusy) throw new Error("Stop running work before rewinding this conversation");
    this._rewindPending = true;
    try {
      await this.ensureAppServer();
      this.threadId = threadId;
      const result = await rewindCodexConversation(this.appServer!, threadId, this.cwd, uuid, dryRun);
      if (!dryRun) {
        this.codexSubagents.clear();
        this.sendSubagentSnapshot();
        this.activeAppServerTurnId = null;
      }
      return result;
    } finally {
      await this.releaseAppServerThreadWriter();
      this._rewindPending = false;
      this.scheduleAppServerIdleStop();
    }
  }

  async rollbackAppServerThread(numTurns: number, threadId = this.threadId || this.sessionId || this._resumeSessionId): Promise<void> {
    if (!threadId) throw new Error("No Codex thread id to roll back");
    if (this.isBusy) throw new Error("Stop running work before rewinding this conversation");
    if (!Number.isFinite(numTurns) || numTurns < 1) throw new Error("Rollback must drop at least one turn");
    this._rewindPending = true;
    try {
      await this.ensureAppServer();
      await this.appServer!.rollbackThread(threadId, Math.floor(numTurns));
      invalidateCodexInstructions(threadId);
      forgetBoardDelivery(threadId);
    } finally {
      this._rewindPending = false;
      this.scheduleAppServerIdleStop();
    }
  }

  async getAppServerGoal(
    threadId = this.threadId || this.sessionId || this._resumeSessionId,
  ): Promise<CodexGoal | null> {
    if (!threadId) throw new Error("No Codex thread id for goal");
    await this.ensureAppServer();
    const result = await this.appServer!.getGoal(threadId);
    return normalizeCodexGoal(result?.goal);
  }

  /** Applies a goal change the user made through the app's goal controls. */
  async setAppServerGoal(
    update: { objective?: string; status?: CodexGoalStatus; tokenBudget?: number | null },
    threadId = this.threadId || this.sessionId || this._resumeSessionId,
  ): Promise<CodexGoal> {
    if (!threadId) throw new Error("No Codex thread id for goal");
    await this.ensureAppServer();
    const result = await this.appServer!.setGoal(threadId, "user", update);
    const goal = normalizeCodexGoal(result?.goal);
    if (!goal) throw new Error("Codex returned an invalid goal state");
    return goal;
  }

  async clearAppServerGoal(
    threadId = this.threadId || this.sessionId || this._resumeSessionId,
  ): Promise<void> {
    if (!threadId) throw new Error("No Codex thread id for goal");
    await this.ensureAppServer();
    await this.appServer!.clearGoal(threadId, "user");
  }

  /** True while a realtime voice call is attached to this session's thread. */
  get realtimeActive(): boolean {
    return this.realtime?.isActive === true;
  }

  async listRealtimeVoices(): Promise<CodexRealtimeVoices> {
    await this.ensureAppServer();
    try {
      return parseRealtimeVoices(await this.appServer!.request("thread/realtime/listVoices", {}));
    } finally {
      this.scheduleAppServerIdleStop();
    }
  }

  /**
   * Join this session's thread to a realtime voice call. The phone's SDP
   * offer goes to Codex, which answers through a `codex_realtime_event`.
   * A session that has no thread yet gets one, exactly like a first prompt.
   */
  async startRealtime(options: { sdp: string; voice?: string; requestId?: string }): Promise<void> {
    if (this.realtime?.isActive) throw new Error("A realtime voice call is already running");
    if (this.isBusy) throw new Error("Wait for the current Codex turn to finish before starting a voice call");
    const threadId = await this.ensureRealtimeThread();
    const sessionId = this.sessionId || threadId;
    const bridge = new CodexRealtimeBridge({
      client: this.appServer!,
      threadId,
      sessionId,
      send: (message) => this.send(message),
      recordTranscript: (role, text) => {
        appendHistory(sessionId, { role, content: text, timestamp: now() });
        updateSessionActivity(sessionId, text.slice(0, 100));
      },
      onClosed: () => {
        if (this.realtime === bridge) this.realtime = null;
        this.scheduleAppServerIdleStop();
      },
    });
    this.realtime = bridge;
    try {
      await bridge.start(options);
    } catch (error) {
      if (this.realtime === bridge) this.realtime = null;
      throw error;
    }
  }

  async stopRealtime(): Promise<void> {
    const bridge = this.realtime;
    if (!bridge) return;
    await bridge.stop();
  }

  async appendRealtimeText(text: string): Promise<void> {
    if (!this.realtime?.isActive) throw new Error("No realtime voice call is running");
    await this.realtime.appendText(text);
  }

  private async ensureRealtimeThread(): Promise<string> {
    await this.resetInvalidatedAppServerAuthentication();
    await this.ensureAppServer();
    await this.resolveTurnModel();
    const resumeTarget = this.threadId || this.sessionId || this._resumeSessionId || null;
    const threadConfig = this.buildAppServerThreadParams();
    let startedNewThread = false;
    if (resumeTarget) {
      if (!this.sessionId) {
        this.sessionId = resumeTarget;
        this.threadId = resumeTarget;
        this._sessionInfoSaved = true;
      }
      const resumed = await this.appServer!.resumeThread({ ...threadConfig, threadId: resumeTarget });
      this.adoptAppServerThread(this.extractThreadId(resumed) || resumeTarget, resumed);
    } else {
      this._currentPrompt = "Voice conversation";
      const started = await this.appServer!.startThread(threadConfig);
      startedNewThread = true;
      this.adoptAppServerThread(this.extractThreadId(started), started);
    }
    if (!this.threadId) throw new Error("codex app-server did not return a thread id");
    await deliverCodexInstructions(this.appServer!, this.threadId,
      threadConfig.developerInstructions, startedNewThread);
    return this.threadId;
  }

  async executeCodexSlashCommand(name: string, args = ""): Promise<void> {
    const command = name.trim().replace(/^\//, "").toLowerCase();
    const commandArgs = args.trim();
    const threadId = this.threadId || this.sessionId || this._resumeSessionId || "";
    const commandDef = CODEX_NATIVE_SLASH_COMMANDS.find((candidate) => candidate.name === command);
    if (!commandDef) {
      throw new Error(`Unsupported Codex slash command: /${command}`);
    }
    switch (command) {
      case "status": {
        const result = await this.buildStatusResult(threadId);
        this.emitSlashCommandResult(command, result.summary, "completed", result.payload);
        return;
      }

      case "compact": {
        await this.compactAppServerThread(threadId);
        this.emitSlashCommandResult(command, "Codex thread compaction started.");
        return;
      }

      case "goal": {
        if (!threadId) throw new Error("No Codex thread id for /goal");
        await this.ensureAppServer();
        if (!commandArgs) {
          const result = await this.appServer!.getGoal(threadId);
          const goal = result.goal;
          this.emitSlashCommandResult(
            command,
            goal
              ? `Goal: ${goal.objective || ""}\nStatus: ${goal.status || "unknown"}`
              : "No active goal.",
          );
          return;
        }
        const action = commandArgs.toLowerCase();
        if (action === "clear") {
          await this.appServer!.clearGoal(threadId, "user");
          this.emitSlashCommandResult(command, "Goal cleared.");
          return;
        }
        if (action === "pause" || action === "paused") {
          await this.appServer!.setGoal(threadId, "user", { status: "paused" });
          this.emitSlashCommandResult(command, "Goal paused.");
          return;
        }
        if (action === "resume" || action === "active") {
          await this.appServer!.setGoal(threadId, "user", { status: "active" });
          this.emitSlashCommandResult(command, "Goal resumed.");
          return;
        }
        await this.appServer!.setGoal(threadId, "user", { objective: commandArgs, status: "active" });
        this.emitSlashCommandResult(command, `Goal set: ${commandArgs}`);
        return;
      }

      case "review": {
        if (!threadId) throw new Error("No Codex thread id for /review");
        await this.ensureAppServer();
        await this.appServer!.startReview(threadId, commandArgs);
        this.emitSlashCommandResult(command, "Codex review started.");
        return;
      }

      case "mcp": {
        await this.ensureAppServer();
        this.appServerConfig();
        const result = await this.appServer!.listMcpServerStatus(undefined);
        const servers = codexRecordArray(isCodexRecord(result) ? result.data : undefined);
        const displayServers = servers.map((server) => ({
          name: String(server.name || server.serverName || "unnamed"),
          authStatus: this.formatMcpAuthStatus(server.authStatus || server.status || server.startupStatus || server.state || "unknown"),
          toolCount: server.tools && typeof server.tools === "object" ? Object.keys(server.tools).length : 0,
          resourceCount: Array.isArray(server.resources) ? server.resources.length : 0,
          templateCount: Array.isArray(server.resourceTemplates) ? server.resourceTemplates.length : 0,
          tools: server.tools && typeof server.tools === "object" ? Object.keys(server.tools) : [],
        }));
        if (!displayServers.some((server) => server.name === "socketagent_app")) {
          displayServers.unshift({
            name: "socketagent_app",
            authStatus: this.appServerMcpRegistration ? "registered" : "configured",
            toolCount: SOCKETAGENT_APP_TOOLS.length,
            resourceCount: 0,
            templateCount: 0,
            tools: SOCKETAGENT_APP_TOOLS.map((tool) => tool.name),
          });
        }
        const summary = displayServers.length === 0
          ? "No Codex MCP servers reported."
          : displayServers.map((server) => `${server.name}: ${server.authStatus} (${server.toolCount} tools, ${server.resourceCount} resources, ${server.templateCount} templates)`).join("\n");
        this.emitSlashCommandResult(command, summary, "completed", {
          servers: displayServers,
        });
        return;
      }

      case "model": {
        if (commandArgs) {
          await this.setModel(commandArgs.split(/\s+/)[0]);
          this.emitSlashCommandResult(command, `Model set to ${this._model}.`);
          return;
        }
        await this.ensureAppServer();
        const result = await this.appServer!.listModels();
        const models = codexRecordArray(isCodexRecord(result) ? result.data : undefined);
        const names = models
          .filter((model) => model && model.hidden !== true)
          .slice(0, 12)
          .map((model) => {
            const id = String(model.id || model.model || "unknown");
            const display = model.displayName ? ` (${model.displayName})` : "";
            const current = id === this._model || (!this._model && model.isDefault) ? " current" : "";
            const tier = Array.isArray(model.serviceTiers) && model.serviceTiers.length > 0
              ? `; tiers: ${codexRecordArray(model.serviceTiers).map((tier) => tier.name || tier.id).filter(Boolean).join(", ")}`
              : "";
            return `${id}${display}${current}${tier}`;
          });
        this.emitSlashCommandResult(command, names.length > 0 ? names.join("\n") : `Current model: ${this._model || "default"}`, "completed", {
          models: models
            .filter((model) => model && model.hidden !== true)
            .slice(0, 12)
            .map((model) => ({
              id: String(model.id || model.model || "unknown"),
              displayName: String(model.displayName || model.id || model.model || "unknown"),
              description: String(model.description || ""),
              current: String(model.id || model.model || "") === this._model || (!this._model && model.isDefault === true),
              tiers: Array.isArray(model.serviceTiers) ? codexRecordArray(model.serviceTiers).map((tier) => tier.name || tier.id).filter(Boolean) : [],
            })),
        });
        return;
      }

      case "permissions": {
        if (!commandArgs) {
          this.emitSlashCommandResult(command, `Current permission mode: ${this.formatPermissionMode(this._permissionMode)}`, "completed", {
            mode: this._permissionMode,
            label: this.formatPermissionMode(this._permissionMode),
          });
          return;
        }
        const normalized = this.normalizeSlashPermissionMode(commandArgs);
        await this.setPermissionMode(normalized);
        this.emitSlashCommandResult(command, `Permission mode set to ${this.formatPermissionMode(this._permissionMode)}.`, "completed", {
          mode: this._permissionMode,
          label: this.formatPermissionMode(this._permissionMode),
        });
        return;
      }

      case "archive": {
        if (!threadId) throw new Error("No Codex thread id for /archive");
        await this.ensureAppServer();
        await this.appServer!.archiveThread(threadId);
        this.emitSlashCommandResult(command, "Codex thread archived.");
        return;
      }

      default:
        throw new Error(`Unsupported Codex slash command: /${command}`);
    }
  }

  private normalizeSlashPermissionMode(value: string): string {
    const mode = value.trim().toLowerCase().replace(/[\s_]+/g, "-");
    switch (mode) {
      case "ask":
      case "default":
      case "workspace":
      case "workspace-write":
        return "default";
      case "read-only":
      case "readonly":
      case "plan":
        return "plan";
      case "yolo":
      case "auto":
      case "bypass":
      case "bypass-permissions":
        return "bypassPermissions";
      case "super-yolo":
      case "superyolo":
      case "never":
        return "superYolo";
      default:
        throw new Error(`Unknown permission mode '${value}'. Use ask, yolo, super-yolo, or read-only.`);
    }
  }

  async consumeAccountRateLimitReset(idempotencyKey: string) {
    await this.ensureAppServer();
    return this.appServer!.consumeAccountRateLimitReset(idempotencyKey);
  }

  async buildStatusResult(threadId: string): Promise<{ summary: string; payload: Record<string, unknown> }> {
    const lines: string[] = [];
    let config: Record<string, unknown> | undefined;
    let thread: Record<string, unknown> | undefined;
    let rateLimits: unknown;
    let usage: unknown;

    await this.ensureAppServer();
    const [configResult, threadResult, limitsResult, usageResult, accountResult] = await Promise.allSettled([
      this.appServer!.readConfig(this.cwd),
      threadId ? this.appServer!.readThread({ threadId, includeTurns: false }) : Promise.resolve(null),
      this.appServer!.readAccountRateLimits(),
      this.appServer!.readAccountUsage(),
      this.appServer!.readAccount(),
    ]);
    if (configResult.status === "fulfilled" && isCodexRecord(configResult.value) && isCodexRecord(configResult.value.config)) {
      config = configResult.value.config;
    }
    if (threadResult.status === "fulfilled" && isCodexRecord(threadResult.value) && isCodexRecord(threadResult.value.thread)) {
      thread = threadResult.value.thread;
    }
    if (limitsResult.status === "fulfilled") rateLimits = limitsResult.value;
    if (usageResult.status === "fulfilled") usage = usageResult.value;

    const threadStatus = (isCodexRecord(thread?.status) ? thread.status.type : undefined)
      || (this._isCompacting ? "compacting" : this._isRunning ? "running" : "idle");
    const model = this._model || config?.model || "default";
    const effort = config?.model_reasoning_effort || this._effort;

    lines.push(`Thread: ${threadId || "not started"}`);
    if (thread?.name) lines.push(`Title: ${thread.name}`);
    lines.push(`State: ${threadStatus}`);
    lines.push(`CWD: ${thread?.cwd || this.cwd}`);
    lines.push("Driver: app-server");
    lines.push(`Model: ${model}`);
    lines.push(`Effort: ${effort || "default"}`);
    lines.push(`Fast mode: ${this._fastMode ? "on" : "off"}`);
    if (config?.service_tier) lines.push(`Service tier: ${config.service_tier}`);
    lines.push(`Permissions: ${this.formatPermissionMode(this._permissionMode)}`);
    if (config?.sandbox_mode || config?.approval_policy) {
      lines.push(`Codex policy: sandbox=${this.formatScalar(config.sandbox_mode || "default")}, approvals=${this.formatScalar(config.approval_policy || "default")}`);
    }

    const limitPayload = this.buildRateLimitPayload(rateLimits);
    const limitLines = this.formatRateLimitSummary(rateLimits);
    if (limitLines.length > 0) {
      lines.push("");
      lines.push("Limits:");
      lines.push(...limitLines);
    }

    const usagePayload = this.buildUsagePayload(usage);
    const usageLines = this.formatUsageSummary(usage);
    if (usageLines.length > 0) {
      lines.push("");
      lines.push("Usage:");
      lines.push(...usageLines);
    }

    return {
      summary: lines.join("\n"),
      payload: {
        thread: {
          id: threadId || "",
          title: thread?.name || "",
          state: threadStatus,
          cwd: thread?.cwd || this.cwd,
        },
        config: {
          driver: "app-server",
          model,
          effort: effort || "default",
          serviceTier: this._fastMode ? "fast" : config?.service_tier || "",
          fastMode: this._fastMode,
          permissionMode: this._permissionMode,
          permissionLabel: this.formatPermissionMode(this._permissionMode),
          sandbox: config?.sandbox_mode || "default",
          approvals: config?.approval_policy || "default",
        },
        limits: limitPayload,
        usage: usagePayload,
        resetCredits: isCodexRecord(rateLimits) ? rateLimits.rateLimitResetCredits ?? null : null,
        account: accountResult.status === "fulfilled" ? this.buildAccountPayload(accountResult.value) : null,
      },
    };
  }

  /** Who Codex is signed in as: `{type, email, planType}`, where type is
   * chatgpt, apiKey or amazonBedrock. Null when signed out. */
  private buildAccountPayload(value: unknown): Record<string, string | null> | null {
    if (!isCodexRecord(value) || !isCodexRecord(value.account)) return null;
    const account = value.account;
    return {
      type: typeof account.type === "string" ? account.type : "unknown",
      email: typeof account.email === "string" ? account.email : null,
      planType: typeof account.planType === "string" ? account.planType : null,
    };
  }

  private buildRateLimitPayload(value: unknown): Array<Record<string, unknown>> {
    if (!isCodexRecord(value)) return [];
    const byId = isCodexRecord(value.rateLimitsByLimitId)
      ? Object.values(value.rateLimitsByLimitId)
      : [];
    const limits = (byId.length > 0 ? byId : [value.rateLimits]).filter(isCodexRecord);
    return limits.map((limit) => ({
      id: String(limit.limitId || limit.limitName || "codex"),
      label: String(limit.limitName || (limit.limitId === "codex" ? "Codex" : limit.limitId) || "Codex"),
      plan: limit.planType ? String(limit.planType) : "",
      credits: isCodexRecord(limit.credits)
        ? (limit.credits.unlimited ? "unlimited" : String(limit.credits.balance ?? "0"))
        : "",
      reached: limit.rateLimitReachedType ? this.formatScalar(limit.rateLimitReachedType) : "",
      primary: this.buildRateLimitWindowPayload(limit.primary),
      secondary: this.buildRateLimitWindowPayload(limit.secondary),
    }));
  }

  private buildRateLimitWindowPayload(window: unknown): Record<string, unknown> | null {
    if (!isCodexRecord(window)) return null;
    const usedPercent = Number(window.usedPercent);
    return {
      usedPercent: Number.isFinite(usedPercent) ? usedPercent : null,
      window: this.formatWindowDuration(window.windowDurationMins),
      windowDurationMins: window.windowDurationMins ?? null,
      resetsAt: Number.isFinite(Number(window.resetsAt)) ? Number(window.resetsAt) : null,
      resetLabel: this.formatResetTime(window.resetsAt),
    };
  }

  private buildUsagePayload(value: unknown): Record<string, unknown> {
    if (!isCodexRecord(value) || !isCodexRecord(value.summary)) return {};
    const summary = value.summary;
    const today = this.localDateKey();
    const metric = (value: unknown) => value == null || !Number.isFinite(Number(value)) ? null : Number(value);
    const rawBuckets: unknown[] = Array.isArray(value.dailyUsageBuckets) ? value.dailyUsageBuckets : [];
    const buckets = rawBuckets.flatMap((bucket) => {
      if (!isCodexRecord(bucket) || typeof bucket.startDate !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(bucket.startDate) || bucket.startDate > today) return [];
      const tokens = metric(bucket.tokens);
      return tokens === null ? [] : [{ startDate: bucket.startDate, tokens }];
    });
    const todayBucket = buckets.find((bucket) => bucket.startDate === today);
    const latestBucket = buckets.reduce<(typeof buckets)[number] | undefined>((latest, bucket) =>
      !latest || bucket.startDate > latest.startDate ? bucket : latest, undefined);
    return {
      lifetimeTokens: metric(summary.lifetimeTokens),
      todayTokens: todayBucket ? metric(todayBucket.tokens) : null,
      latestUsageDate: latestBucket?.startDate ?? null,
      latestDailyTokens: latestBucket ? metric(latestBucket.tokens) : null,
      peakDailyTokens: metric(summary.peakDailyTokens),
      currentStreakDays: metric(summary.currentStreakDays),
      longestStreakDays: metric(summary.longestStreakDays),
    };
  }

  private formatRateLimitSummary(value: unknown): string[] {
    if (!isCodexRecord(value)) return [];
    const byId = isCodexRecord(value.rateLimitsByLimitId)
      ? Object.values(value.rateLimitsByLimitId)
      : [];
    const limits = (byId.length > 0 ? byId : [value.rateLimits]).filter(isCodexRecord);
    return limits.slice(0, 4).map((limit) => {
      const label = limit.limitName || limit.limitId || "Codex";
      const plan = limit.planType ? `; plan ${limit.planType}` : "";
      const primary = this.formatRateLimitWindow("primary", limit.primary);
      const secondary = this.formatRateLimitWindow("secondary", limit.secondary);
      const credits = isCodexRecord(limit.credits)
        ? `; credits ${limit.credits.unlimited ? "unlimited" : String(limit.credits.balance ?? "0")}`
        : "";
      const reached = limit.rateLimitReachedType ? `; reached ${this.formatScalar(limit.rateLimitReachedType)}` : "";
      return `- ${label}: ${[primary, secondary].filter(Boolean).join("; ")}${plan}${credits}${reached}`;
    });
  }

  private formatRateLimitWindow(label: string, window: unknown): string {
    if (!isCodexRecord(window)) return "";
    const used = Number.isFinite(Number(window.usedPercent)) ? `${Math.round(Number(window.usedPercent))}%` : "unknown";
    const duration = this.formatWindowDuration(window.windowDurationMins);
    const reset = this.formatResetTime(window.resetsAt);
    return `${label} ${used}${duration ? `/${duration}` : ""}${reset ? `, resets ${reset}` : ""}`;
  }

  private formatUsageSummary(value: unknown): string[] {
    if (!isCodexRecord(value) || !isCodexRecord(value.summary)) return [];
    const summary = value.summary;
    const lines = [
      `- Lifetime tokens: ${this.formatNumber(summary.lifetimeTokens)}`,
      `- Peak daily tokens: ${this.formatNumber(summary.peakDailyTokens)}`,
      `- Current streak: ${this.formatNumber(summary.currentStreakDays)} days`,
      `- Longest streak: ${this.formatNumber(summary.longestStreakDays)} days`,
    ];
    const today = this.localDateKey();
    const buckets: unknown[] = Array.isArray(value.dailyUsageBuckets) ? value.dailyUsageBuckets : [];
    const todayBucket = buckets.filter(isCodexRecord).find((bucket) => bucket.startDate === today);
    if (todayBucket) {
      lines.splice(1, 0, `- Today: ${this.formatNumber(todayBucket.tokens)} tokens`);
    }
    return lines;
  }

  private formatWindowDuration(minutes: unknown): string {
    const mins = Number(minutes);
    if (!Number.isFinite(mins) || mins <= 0) return "";
    if (mins % 1440 === 0) return `${mins / 1440}d`;
    if (mins % 60 === 0) return `${mins / 60}h`;
    return `${mins}m`;
  }

  private formatResetTime(epochSeconds: unknown): string {
    const seconds = Number(epochSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    const date = new Date(seconds * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  private formatNumber(value: unknown): string {
    const n = Number(value);
    if (!Number.isFinite(n)) return "unknown";
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(n);
  }

  private formatScalar(value: unknown): string {
    if (value === null || value === undefined) return "default";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
    return JSON.stringify(value);
  }

  private formatPermissionMode(mode: unknown): string {
    switch (mode) {
      case "plan":
        return "Read Only";
      case "default":
        return "Ask";
      case "bypassPermissions":
        return "Yolo";
      case "superYolo":
        return "Super Yolo";
      default:
        return this.formatScalar(mode);
    }
  }

  private formatMcpAuthStatus(status: unknown): string {
    switch (status) {
      case "bearerToken":
        return "authenticated";
      case "oauth":
        return "OAuth";
      case "none":
        return "no auth";
      default:
        return this.formatScalar(status);
    }
  }

  private localDateKey(): string {
    const date = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  private emitSlashCommandResult(
    command: string,
    summary: string,
    status: "completed" | "failed" | "stopped" = "completed",
    payload: Record<string, unknown> = {},
  ): void {
    const sid = this.threadId || this.sessionId || this._resumeSessionId || "";
    const taskId = `codex_slash_${command}_${crypto.randomUUID()}`;
    const content = `/${command}\n${summary}`;
    if (sid) {
      appendHistory(sid, {
        role: "notification",
        content,
        status,
        originToolUseId: `codex_slash_${command}`,
        commandName: command,
        commandPayload: payload,
        timestamp: now(),
      });
    }
    this.send({
      type: "codex_command_result",
      taskId,
      command,
      status,
      summary: content,
      payload,
      sessionId: sid,
      parentToolUseId: `codex_slash_${command}`,
    });
  }

  async listCodexCollaborationModes(): Promise<Array<Record<string, unknown>>> {
    if (playReviewModeEnabled()) return [{ id: "default", name: "Review demo" }];
    await this.ensureAppServer();
    const result = await this.appServer!.listCollaborationModes();
    void this.refreshSupportedModels();
    const response = isCodexRecord(result) ? result : {};
    const rawModes = codexRecordArray(Array.isArray(response.modes) ? response.modes :
      Array.isArray(response.data) ? response.data : result);
    const modes: Array<Record<string, unknown>> = rawModes
      .map((mode) => ({
        id: String(mode.id || mode.mode || mode.name || "default"),
        name: String(mode.name || mode.title || mode.id || "Default"),
        ...(mode.description ? { description: String(mode.description) } : {}),
      }))
      .filter((mode: Record<string, unknown>) => typeof mode.id === "string" && mode.id.length > 0);
    if (!modes.some((mode) => mode.id === "default")) {
      modes.unshift({ id: "default", name: "Default" });
    }
    return modes;
  }

  /**
   * Reads Codex's skills and installed plugins and sends the picker list as
   * supported_commands, the message Claude sessions use. Runs after the thread
   * starts and again when Codex reports skills/changed.
   */
  refreshSupportedCommands(): Promise<void> {
    if (this.supportedCommandsRefresh) return this.supportedCommandsRefresh;
    const refresh = (async () => {
      const client = this.appServer;
      if (!client || !this.appServerInitialized) return;
      const skills = (await client.listSkills([this.cwd])).data.flatMap((entry) => entry.skills);
      const plugins = await this.readInstalledPluginSkills();
      const commands = buildCodexSupportedCommands(skills, plugins);
      this.codexSkillIndex = new Map(commands.filter((command) => command.kind === "skill")
        .map((command) => [command.name.toLowerCase(), command]));
      const sid = this.sessionId;
      if (!sid) return;
      const message: SupportedCommandsServerMessage = {
        type: "supported_commands",
        commands: commands.map((command) => ({ ...command })),
        sessionId: sid,
      };
      if (JSON.stringify(message) === JSON.stringify(this._lastSupportedCommands)) return;
      this._lastSupportedCommands = message;
      this.send(message);
    })().catch((error: unknown) => {
      console.warn(`[codex app-server] Could not list skills: ${codexAppServerErrorMessage(error, String(error))}`);
    }).finally(() => {
      this.supportedCommandsRefresh = null;
    });
    this.supportedCommandsRefresh = refresh;
    return refresh;
  }

  /** Skills of every enabled installed plugin. A plugin Codex cannot read is skipped. */
  private async readInstalledPluginSkills(): Promise<CodexPluginSkills[]> {
    const client = this.appServer;
    if (!client) return [];
    const installed = await client.listInstalledPlugins([this.cwd]).catch((error: unknown) => {
      console.warn(`[codex app-server] Could not list installed plugins: ${codexAppServerErrorMessage(error, String(error))}`);
      return null;
    });
    if (!installed) return [];
    const reads = installed.marketplaces.flatMap((marketplace) => marketplace.plugins
      .filter((plugin) => plugin.installed && plugin.enabled)
      .map(async (plugin): Promise<CodexPluginSkills | null> => {
        try {
          const detail = await client.readPlugin(marketplace.path
            ? { marketplacePath: marketplace.path, pluginName: plugin.name }
            : { remoteMarketplaceName: marketplace.name, pluginName: plugin.name });
          return { pluginName: plugin.interface?.displayName || plugin.name, skills: detail.plugin.skills };
        } catch (error) {
          console.warn(`[codex app-server] Could not read plugin ${plugin.name}: ${codexAppServerErrorMessage(error, String(error))}`);
          return null;
        }
      }));
    return (await Promise.all(reads)).filter((plugin): plugin is CodexPluginSkills => plugin !== null);
  }

  async refreshSupportedModels(): Promise<void> {
    if (playReviewModeEnabled()) {
      this.publishSupportedModels([{
        value: "play-review-demo",
        displayName: "Review demo",
        description: "Deterministic review responses. No live AI model is used.",
        isDefault: true,
      }]);
      return;
    }
    const cachedCatalog = getCachedModelCatalog("codex");
    if (cachedCatalog) {
      this.publishSupportedModels(cachedCatalog.models, {
        cached: true,
        updatedAt: cachedCatalog.updatedAt,
      });
      if (modelCatalogIsFresh(cachedCatalog)) return;
    }
    try {
      const visible = visibleCodexModels(await this.listCodexModelRecords());
      const configuredModel = this.configuredCodexModel();
      const defaultModel = visible
        .map((model) => ({ model, id: codexModelId(model) }))
        .find((entry) => entry.id && entry.model.isDefault === true)?.id;
      const currentModel = this._model || configuredModel || defaultModel || this.codexModel();
      if (!this._model && currentModel) {
        this._model = currentModel;
        this.persistAgentSettings({ model: currentModel });
      }
      const models = codexCatalogModels(visible, currentModel);
      this.normalizeEffortForModel(currentModel);
      const saved = saveCachedModelCatalog("codex", models);
      this.publishSupportedModels(saved.models, { updatedAt: saved.updatedAt });
    } catch (e) {
      console.warn(`[CodexModels] Failed to list models: ${codexAppServerErrorMessage(e, String(e))}`);
    }
  }

  /** Lists Codex's model catalog for this account, hidden models included. */
  private async listCodexModelRecords(): Promise<Array<Record<string, unknown>>> {
    await this.ensureAppServer();
    return codexModelRecords(await this.appServer!.listModels());
  }

  /**
   * Picks the model for the next turn. A saved model Codex no longer lists,
   * such as a retired one, fails every turn, so it is replaced with the
   * catalog default and the user is told.
   */
  private async resolveTurnModel(): Promise<string | undefined> {
    if (!this.codexModel()) await this.refreshSupportedModels();
    const model = this.codexModel();
    if (!model || playReviewModeEnabled()) return model;
    // The cached catalog holds only visible models, so a miss is checked live.
    if (getCachedModelCatalog("codex")?.models.some((entry) => entry.value === model)) return model;
    let catalog: Array<Record<string, unknown>>;
    try {
      catalog = await this.listCodexModelRecords();
    } catch {
      return model;
    }
    if (catalog.length === 0 || catalog.some((entry) => codexModelId(entry) === model)) return model;
    const visible = catalog.filter((entry) => entry.hidden !== true);
    const replacement = visible.find((entry) => entry.isDefault === true) || visible[0];
    const replacementId = replacement ? codexModelId(replacement) : "";
    if (!replacement || !replacementId) return model;
    console.warn(`[CodexModels] ${model} is no longer offered; session now uses ${replacementId}`);
    this.applyModel(replacementId);
    // The model may have come from config.toml, so the change is recorded
    // from `model` rather than through setModel.
    this.pendingModelChange = { previous: model, next: replacementId, reason: `Codex no longer offers ${model}.`, models: catalog };
    this.flushPendingModelChange();
    return replacementId;
  }

  private publishSupportedModels(
    models: Array<Record<string, unknown>>,
    options: { cached?: boolean; updatedAt?: string } = {},
  ): void {
    if (models.length === 0) return;
    if (!this._model) {
      const configuredModel = this.configuredCodexModel();
      const catalogDefault = models.find((model) => model.current === true)
        || models.find((model) => model.isDefault === true)
        || models[0];
      const catalogDefaultId = String(catalogDefault?.value || catalogDefault?.id || "").trim();
      this._model = configuredModel || catalogDefaultId || null;
      if (this._model) {
        this.normalizeEffortForModel(this._model);
        this.persistAgentSettings({ model: this._model, effort: this._effort });
      }
    }
    const currentModel = this._model || "";
    const selectedModels = models.map((model) => {
      const id = String(model.value || model.id || "");
      return { ...model, current: id === currentModel };
    });
    const message: SupportedModelsServerMessage = {
      type: "supported_models",
      models: selectedModels,
      ...(currentModel ? { currentModel } : {}),
      sessionId: this.sessionId || this._resumeSessionId || "",
      backend: "codex",
      ...options,
    };
    this._lastSupportedModels = message;
    this.send(message);
  }

  private normalizeEffortForModel(modelId?: string | null): void {
    const cached = this._lastSupportedModels;
    if (!modelId || !cached || !Array.isArray(cached.models)) return;
    const model = cached.models.find((entry) => String(entry.value || entry.id || "") === modelId);
    if (!model || !Array.isArray(model.supportedReasoningEfforts)) return;
    const supported = codexReasoningOptions(model.supportedReasoningEfforts)
      .map((entry) => entry.reasoningEffort);
    if (supported.length === 0 || supported.includes(this._effort)) return;
    const defaultEffort = String(model.defaultReasoningEffort || "").trim();
    this._effort = supported.includes(defaultEffort) ? defaultEffort : supported[0];
  }

  private updateCachedSupportedModelSelection(): void {
    const cached = this._lastSupportedModels;
    if (!cached || !Array.isArray(cached.models)) return;
    const currentModel = this._model || this.configuredCodexModel() || cached.currentModel || this.codexModel() || "";
    cached.currentModel = currentModel;
    cached.models = cached.models.map((model) => {
      const id = String(model?.value || model?.id || "");
      return { ...model, current: id === currentModel };
    });
  }

  /**
   * Mid-turn messages use app-server `turn/steer` when a turn is active.
   * Otherwise they queue as follow-up turns and resolve when run.
   */
  async injectMessage(text: string, priority: 'now' | 'next' | 'later' = 'now', messageId?: string, options: CodexRunOptions = {}): Promise<void> {
    if (!this._isRunning) {
      // Race: turn finished between the client deciding to queue and us
      // receiving the message. Just run it directly.
      return this.runQueryWithOptions(text, undefined, {
        ...options,
        messageId,
      });
    }

    try {
      await this.ensureAppServer();
      return new Promise<void>((resolve, reject) => {
        const pending: PendingAppServerSteer = {
          text,
          priority,
          messageId,
          fastMode: options.fastMode,
          resolve,
          reject,
          uuid: crypto.randomUUID(),
        };
        this._pendingAppServerSteers.push(pending);
        this.flushPendingAppServerSteers();
      });
    } catch (err) {
      console.warn(`[codex app-server] turn/steer failed; queueing follow-up: ${codexAppServerErrorMessage(err, String(err))}`);
    }

    console.warn(`[codex app-server] no active turn for injection; queueing follow-up (thread=${this.threadId || ""}, turn=${this.activeAppServerTurnId || ""}, priority=${priority}, messageId=${messageId || ""})`);
    return new Promise<void>((resolve, reject) => {
      this._queuedPrompts.push({ text, priority, messageId, fastMode: options.fastMode, resolve, reject });
    });
  }

  retractQueuedPrompt(messageId: string): string | null {
    if (!messageId) return null;
    const idx = this._queuedPrompts.findIndex((p) => p.messageId === messageId);
    if (idx < 0) return null;
    const [prompt] = this._queuedPrompts.splice(idx, 1);
    prompt.reject(new Error("Queued prompt retracted"));
    return prompt.text;
  }

  getSessionContext(): SessionContext {
    return {
      sessionId: this.sessionId ?? "",
      cwd: this.cwd,
      send: (msg) => {
        this.send(this.withCodexProtectedPrompt(msg));
      },
      appendHistory: (entry: HistoryEntry) => {
        if (this.sessionId) appendHistory(this.sessionId, this.withCodexProtectedHistory(entry));
      },
      pendingQuestions: this.pendingQuestions,
      questionCounter: { next: () => createInteractiveRequestId("q") },
    };
  }

  private withCodexProtectedPrompt(msg: ServerMessage): ServerMessage {
    if (msg.type !== "question") {
      return msg;
    }
    return {
      ...msg,
      questions: msg.questions.map((question) => ({
        ...question,
        question: this.codexProtectedPromptText(question?.question),
      })),
    };
  }

  private withCodexProtectedHistory(entry: HistoryEntry): HistoryEntry {
    if (entry.role !== "question" || !entry.questions) {
      return entry;
    }
    return {
      ...entry,
      questions: entry.questions.map((question) => ({
        ...question,
        question: this.codexProtectedPromptText(question?.question),
      })),
    };
  }

  private codexProtectedPromptText(text: string): string {
    return text.replace(/^Claude wants to /, "Codex wants to ");
  }

  /** Mirrors ClaudeSession.send — sends a ServerMessage over the WS. */
  private attachWebSocket(ws: ClientTransport): void {
    this.ws = ws;
    this.clientSockets.add(ws);
  }

  private sendTo(ws: ClientTransport, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(redactSecretsDeep(msg, { sessionId: this.sessionId || undefined, cwd: this.cwd })));
    }
  }

  public send(msg: ServerMessage): void {
    if (msg.type === "error" && !this.connectionChecked.has(msg) && isBackendConnectionError(msg.message)) {
      // One lost connection produces several of these. The reporter shows
      // one card naming the cause; the original stands only when this
      // computer can reach the provider after all.
      this.connectionChecked.add(msg);
      void this.connectionFailures.report().then((covered) => {
        if (!covered) this.send(msg);
      });
      return;
    }
    // An error from a session belongs to that session's chat, so the app
    // can show it in the right window when several chats are open.
    if (msg.type === "error" && !msg.sessionId && this.sessionId) msg = { ...msg, sessionId: this.sessionId };
    const silent = msg.type === "question" && this.onQuestionAsked?.(msg) === "silent";
    if (msg.type === "error") {
      try {
        recordSessionError(msg.sessionId || this.sessionId || "", msg);
      } catch (error: unknown) {
        console.error("[History] Could not save session error:", error);
      }
    }
    positionSessionMessage(String(("sessionId" in msg ? msg.sessionId : undefined) || this.sessionId || ""), msg);
    if (!silent) maybeSendAgentAttentionPush(msg, path.basename(this.cwd) || "SocketAgent");
    const streamKey = this.coalescedStreamKey(msg);
    if (streamKey && (msg.type === "text" || msg.type === "thinking") && msg.snapshot === true && msg.finalSnapshot !== true) {
      this.streamSnapshots.push(streamKey, msg);
      return;
    }
    if (streamKey && (msg.type === "text" || msg.type === "thinking") && msg.finalSnapshot === true) {
      this.streamSnapshots.discard(streamKey);
    } else if (msg.type === "tool_call") {
      this.streamSnapshots.flushAll();
    }
    this.sendImmediately(msg);
  }

  private coalescedStreamKey(msg: ServerMessage): string | null {
    if (msg.type !== "text" && msg.type !== "thinking") return null;
    const identity = msg.entryId || msg.streamId;
    return identity ? `${msg.type}:${identity}` : null;
  }

  private sendImmediately(msg: ServerMessage): void {
    const deliveryAware = [...this.clientSockets].some(
      (socket) => "supportsSessionEventAck" in socket && socket.supportsSessionEventAck === true,
    );
    const monitorDeliveryAware = this.clientSockets.size > 0 && [...this.clientSockets].every(
      (socket) => "supportsMonitorOutputAck" in socket && socket.supportsMonitorOutputAck === true,
    );
    const shouldPrepare = deliveryAware
      && (msg.type !== "monitor_output" || monitorDeliveryAware);
    const outgoing = shouldPrepare
      ? this.sessionEventDelivery.prepare(msg)
      : msg;
    this.dispatchToClients(outgoing);
  }

  private sendSdkEvent(msg: ServerMessage): void {
    const recipients: ClientTransport[] = [];
    for (const socket of [...this.clientSockets]) {
      if (socket.readyState === WebSocket.OPEN && "supportsRawSdkEvents" in socket && socket.supportsRawSdkEvents === true) {
        recipients.push(socket);
      } else if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
        this.clientSockets.delete(socket);
      }
    }
    if (recipients.length === 0) return;
    const payload = JSON.stringify(redactSecretsDeep(msg, { sessionId: this.sessionId || undefined, cwd: this.cwd }));
    for (const socket of recipients) socket.send(payload);
  }

  private dispatchToClients(msg: ServerMessage): void {
    const payload = JSON.stringify(redactSecretsDeep(msg, { sessionId: this.sessionId || undefined, cwd: this.cwd }));
    for (const socket of [...this.clientSockets]) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(payload);
      } else if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
        this.clientSockets.delete(socket);
      }
    }
  }

  /**
   * Run a single turn. New thread on first call, resume on subsequent.
   * The second parameter is used when a fresh WebSocket/process resumes an
   * existing SocketAgent/Codex thread.
   */
  async runQueryWithOptions(prompt: string, resumeSessionId?: string, options: CodexRunOptions = {}): Promise<void> {
    if (options.fastMode === undefined && options.messageId === undefined && options.parentTurn === undefined) {
      return this.runQuery(prompt, resumeSessionId);
    }
    const previousFastMode = this._fastMode;
    const previousClientMessageId = this._currentClientMessageId;
    const previousParentTurn = this._currentParentTurn;
    if (options.fastMode !== undefined) this._fastMode = options.fastMode;
    this._currentClientMessageId = options.messageId || null;
    this._currentParentTurn = options.parentTurn ?? null;
    try {
      return await this.runQuery(prompt, resumeSessionId);
    } finally {
      this._fastMode = previousFastMode;
      this._currentClientMessageId = previousClientMessageId;
      this._currentParentTurn = previousParentTurn;
    }
  }

  /**
   * The running turn as a parent for work started on its behalf, or null when
   * idle. Passed to a delegated Codex child's turn/start so Codex attributes
   * the child's work to this turn and its root.
   */
  get activeTurnLineage(): CodexTurnLineage | null {
    const parentTurnId = this.activeAppServerTurnId;
    if (!parentTurnId) return null;
    return { parentTurnId, rootTurnId: this.activeAppServerRootTurnId || parentTurnId };
  }

  /** turn/start params for a prompt, including the parent turn for delegated work. */
  private appServerTurnStartParams(
    threadId: string,
    nativePrompt: string,
    clientUserMessageId: string | undefined,
    turnModel: string | undefined,
  ): CodexAppServerTurnStartParams {
    const collaborationMode = this.codexCollaborationMode();
    return {
      threadId,
      clientUserMessageId,
      cwd: this.cwd,
      input: this.buildAppServerTurnInput(nativePrompt),
      model: turnModel,
      ...(collaborationMode ? { collaborationMode } : {}),
      ...(this._currentParentTurn ? {
        parentTurnId: this._currentParentTurn.parentTurnId,
        rootTurnId: this._currentParentTurn.rootTurnId,
      } : {}),
    };
  }

  /** Records the turn Codex says is active, with its root when reported. */
  private adoptActiveAppServerTurn(source: unknown): void {
    const turnId = this.extractTurnId(source);
    if (!turnId) return;
    const record = isCodexRecord(source) ? source : {};
    const turn = isCodexRecord(record.turn) ? record.turn : record;
    this.activeAppServerTurnId = turnId;
    this.activeAppServerRootTurnId = typeof turn.rootTurnId === "string" && turn.rootTurnId ? turn.rootTurnId : null;
  }

  async runQuery(prompt: string, resumeSessionId?: string): Promise<void> {
    this.connectionFailures.reset();
    if (this._rewindPending || isCodexRewinding(resumeSessionId || this.sessionId || this._resumeSessionId || "")) throw new Error("Wait for conversation rewind to finish");
    this.onBeforeRun?.(resumeSessionId);
    if (playReviewModeEnabled()) {
      return this.runPlayReviewQuery(prompt, resumeSessionId);
    }
    return this.runAppServerQuery(prompt, resumeSessionId);
  }

  private async runPlayReviewQuery(
    prompt: string,
    resumeSessionId?: string,
  ): Promise<void> {
    if (this._isRunning) throw new Error("CodexSession already running a turn");
    this._isRunning = true;
    this._runStartedAt = new Date().toISOString();
    this._currentPrompt = prompt;
    this.onActivity?.();

    try {
      const existingId = resumeSessionId || this._resumeSessionId || this.sessionId;
      if (existingId) {
        this.sessionId = existingId;
        this.threadId = existingId;
        this._sessionInfoSaved = true;
      } else {
        const sessionId = `play-review-${crypto.randomUUID()}`;
        const title = prompt.trim().slice(0, 50) || "SocketAgent review";
        this.sessionId = sessionId;
        this.threadId = sessionId;
        this._sessionInfoSaved = true;
        saveSession({
          id: sessionId,
          title,
          cwd: this.cwd,
          createdAt: now(),
          lastActive: now(),
          messagePreview: "",
          backend: "codex",
          codexDriver: "app-server",
          ...(this.sessionLifetime === "fleeting" ? { lifetime: "fleeting" as const } : {}),
          permissionMode: this.permissionMode || undefined,
          agentSettings: this.getAgentSettings(),
        });
        this.send({
          type: "session_created",
          sessionId,
          cwd: this.cwd,
          title,
          backend: "codex",
          permissionMode: this.permissionMode,
        });
        this.send({
          type: "session_settings",
          sessionId,
          settings: this.getAgentSettings(),
        });
      }

      const sessionId = this.sessionId!;
      const userUuid = this._currentClientMessageId || crypto.randomUUID();
      this.send(recordUserPrompt({
        sessionId,
        content: prompt,
        uuid: userUuid,
        clientMessageId: this._currentClientMessageId || undefined,
        timestamp: now(),
      }));

      await new Promise((resolve) => setTimeout(resolve, 250));

      if (/\b(tool|command|file)\b/i.test(prompt)) {
        const toolUseId = `play-review-tool-${crypto.randomUUID()}`;
        const input = { path: "README.txt", operation: "inspect" };
        const output = "SocketAgent Play review workspace\nNo publisher files or credentials are available.";
        this.send({
          type: "tool_call",
          tool: "ReviewWorkspace",
          input,
          toolUseId,
          sessionId,
        });
        appendHistory(sessionId, {
          role: "tool_call",
          content: "Inspecting the isolated review workspace",
          toolName: "ReviewWorkspace",
          toolInput: input,
          toolUseId,
          timestamp: now(),
        });
        this.send({
          type: "tool_result",
          toolUseId,
          output,
          sessionId,
        });
        appendHistory(sessionId, {
          role: "tool_result",
          content: output,
          toolUseId,
          toolOutput: output,
          timestamp: now(),
        });
      }

      const response = [
        "You are connected to SocketAgent's isolated Google Play review server.",
        "",
        "This session demonstrates encrypted relay chat, persisted history, and tool-result rendering without exposing publisher files, credentials, or paid AI accounts.",
        "",
        "Your message was received successfully. You can send another message, close and reopen this session to verify history, or use Report response on this reply to test the reporting flow.",
      ].join("\n");
      const streamId = `play-review-response-${crypto.randomUUID()}`;
      this._lastAssistantText = response;
      this.send({
        type: "text",
        content: response,
        sessionId,
        streamId,
        snapshot: true,
        finalSnapshot: true,
      });
      appendHistory(sessionId, {
        role: "assistant",
        content: response,
        streamId,
        timestamp: now(),
      });
      const usage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        contextWindow: 0,
      };
      this.send({
        type: "result",
        content: response,
        sessionId,
        usage,
      });
      updateSessionActivity(sessionId, response, usage);
    } finally {
      this._isRunning = false;
      this._runStartedAt = null;
      this.onActivity?.();
    }
  }

  private async runAppServerQuery(prompt: string, resumeSessionId?: string): Promise<void> {
    if (this._isRunning) throw new Error("CodexSession already running a turn");
    // Settle legacy/stale calls before starting a new turn. Without this, a
    // pooled session can report a days-old command as the current active tool.
    this.settleActiveAppServerToolCalls("");
    this._isRunning = true;
    this._runStartedAt = new Date().toISOString();
    this.onActivity?.();
    this._abortRequested = false;
    this.appServerTerminalFailureHandled = false;
    this._currentPrompt = prompt;
    this._lastAssistantText = "";
    const transferContext = this._pendingTransferContext;
    const nativePrompt = transferContext
      ? `<socketagent_session_handoff>\n${transferContext}\n</socketagent_session_handoff>\n\nCurrent user message:\n${prompt}`
      : prompt;
    this.appServerAgentText.clear();
    this.appServerReasoningText.clear();
    this.appServerCutOffItems.clear();
    this.appServerStreamParents.clear();
    this.appServerReasoningParents.clear();
    this.appServerReasoningStartedAt.clear();
    this.appServerAgentPhases.clear();
    this.appServerToolOutput.clear();

    const resumeTarget = resumeSessionId || this._resumeSessionId;
    if (!this.sessionId && resumeTarget) {
      this.sessionId = resumeTarget;
      this.threadId = resumeTarget;
      this._sessionInfoSaved = true;
    }

    const clientUserMessageId = this._currentClientMessageId || crypto.randomUUID();
    this._pendingUserPrompt = {
      text: prompt,
      // Reuse the app's stable submission ID as the transcript UUID. This
      // makes a retried prompt recognizable even after the server restarts.
      uuid: clientUserMessageId,
      ...(this._currentClientMessageId ? { messageId: this._currentClientMessageId } : {}),
    };
    // Existing sessions already have a stable SocketAgent/thread identity.
    // Persist the prompt before app-server startup so model discovery,
    // authentication, or turn/start failures cannot erase a message the
    // server has accepted.
    this.flushPendingUserPrompt();

    try {
      await this.resetInvalidatedAppServerAuthentication();
      const boardTurn = await this.prepareBoardTools(resumeTarget || this.sessionId || "");
      await this.ensureAppServer();

      // Current app-server versions require model on turn/start. A new session
      // can reach this path before the app explicitly selects a model, so adopt
      // the account-aware catalog default before creating any thread state.
      const turnModel = await this.resolveTurnModel();
      if (!turnModel) {
        throw new Error("Codex did not provide an available model for this session");
      }

      const threadConfig = this.buildAppServerThreadParams();
      let startedNewThread = false;
      if (this.threadId) {
        let resumed: unknown;
        try {
          resumed = await this.appServer!.resumeThread({
            ...threadConfig,
            threadId: this.threadId,
          });
        } catch (err) {
          if (this.isMissingRolloutAppServerError(err)) {
            const orphanedThreadId = this.threadId;
            console.warn(`[codex app-server] Replacing rollout-less thread ${orphanedThreadId}`);
            this.replacesSessionId = orphanedThreadId;
            this.sessionId = null;
            this.threadId = null;
            this._resumeSessionId = undefined;
            this._sessionInfoSaved = false;
            const started = await this.appServer!.startThread(threadConfig);
            startedNewThread = true;
            this.adoptAppServerThread(this.extractThreadId(started), started);
            resumed = started;
          } else {
            if (!this.isArchivedAppServerError(err)) throw err;
            await this.appServer!.unarchiveThread(this.threadId);
            resumed = await this.appServer!.resumeThread({
              ...threadConfig,
              threadId: this.threadId,
            });
          }
        }
        if (this.threadId) {
          this.adoptAppServerThread(this.extractThreadId(resumed) || this.threadId, resumed);
        }
      } else {
        const started = await this.appServer!.startThread(threadConfig);
        startedNewThread = true;
        this.adoptAppServerThread(this.extractThreadId(started), started);
      }

      if (!this.threadId) throw new Error("codex app-server did not return a thread id");
      await deliverCodexInstructions(this.appServer!, this.threadId,
        threadConfig.developerInstructions, startedNewThread);
      await this.deliverBoardBlock(this.threadId, boardTurn);
      const gitInfo = codexThreadGitInfo(this.cwd);
      if (gitInfo) {
        void this.appServer!.updateThreadMetadata({
          threadId: this.threadId,
          gitInfo,
        }).catch((error: unknown) => {
          console.warn(`[codex app-server] Could not update thread git metadata: ${String(error)}`);
        });
      }
      void this.refreshSupportedModels();
      void this.refreshSupportedCommands();

      // Install the turn settler only after thread startup/resume succeeds.
      // A failed resume may require killing the app-server process; there is
      // no active turn for that process exit to reject at this point.
      const completion = new Promise<void>((resolve, reject) => {
        this.appServerTurnSettler = { resolve, reject };
      });
      void completion.catch(() => {});

      this.noteFullAccess(this.threadId);
      const turn = await this.appServer!.startTurn(
        this.appServerTurnStartParams(this.threadId, nativePrompt, clientUserMessageId, turnModel));
      this._pendingTransferContext = null;
      if (transferContext) {
        const transferSessionId = this.sessionId || this.replacesSessionId;
        if (transferSessionId) clearSessionPendingHandoffContext(transferSessionId);
      }
      this.adoptActiveAppServerTurn(turn);
      this.flushPendingUserPrompt();
      this.flushPendingAppServerSteers();

      await completion;

      const nextPrompt = this._abortRequested ? null : this.dequeueNextPrompt();
      if (nextPrompt) {
        this._isRunning = false;
        this._runStartedAt = null;
        this.activeAppServerTurnId = null;
        this.appServerTurnSettler = null;
        try {
          await this.runQueryWithOptions(nextPrompt.text, this.sessionId ?? undefined, {
            fastMode: nextPrompt.fastMode,
            messageId: nextPrompt.messageId,
          });
          nextPrompt.resolve();
        } catch (err) {
          nextPrompt.reject(err instanceof Error ? err : new Error(String(err)));
          throw err;
        }
      }
    } catch (err) {
      if (this._preparedRolloverSessionId && !this.sessionId) {
        const previousSessionId = this._preparedRolloverSessionId;
        this.sessionId = previousSessionId;
        this.threadId = previousSessionId;
        this._resumeSessionId = previousSessionId;
        this._sessionInfoSaved = true;
        this.replacesSessionId = undefined;
        this._preparedRolloverSessionId = null;
      }
      this._pendingUserPrompt = null;
      this.clearPendingAppServerSteers(`codex app-server error: ${codexAppServerErrorMessage(err, String(err))}`);
      const activeWriterConflict = isCodexActiveWriterError(err);
      if (isTimedOutCodexThreadResume(err) || activeWriterConflict) {
        const reason = isTimedOutCodexThreadResume(err)
          ? `timed-out thread resume after ${err.timeoutMs}ms`
          : "thread resume rejected because another writer owns the thread";
        console.warn(`[codex app-server] Discarding ${reason}`);
        try {
          await this.stopAppServerClient(true);
        } catch (stopError) {
          console.error(
            `[codex app-server] Failed to terminate rejected resume: ${codexAppServerErrorMessage(stopError, String(stopError))}`
          );
        }
      }
      const surfacedError = activeWriterConflict
        ? new Error(
            "Another Codex client currently owns this session. Close that client, then retry here."
          )
        : err;
      if (!isCodexAuthError(surfacedError)) {
        // The caller emits the canonical prompt_failed event with the stable
        // user-message ID. Mark this handled so it does not also emit a
        // second generic error card for the same failure.
        if (isCodexRecord(surfacedError)) {
          surfacedError.socketAgentSurfaced = true;
        }
      }
      throw surfacedError;
    } finally {
      this._isRunning = false;
      this._runStartedAt = null;
      this.stopCommandCaptures();
      this.activeAppServerTurnId = null;
      this.appServerTurnSettler = null;
      this.onActivity?.();
      if (this.appServerAuthenticationInvalidated) {
        await this.resetInvalidatedAppServerAuthentication();
      } else {
        await this.releaseAppServerThreadWriter();
        if (CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS <= 0) {
          await this.stopAppServerClient();
        } else {
          this.scheduleAppServerIdleStop(CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS);
        }
      }
    }
  }

  /** Streams a rewritten command's full output into its card while it runs. */
  private followCommandCapture(itemId: string, capturePath: string): void {
    this.commandCaptures.get(itemId)?.stop();
    const stop = followCaptureFile(capturePath, (content) => {
      const sessionId = this.sessionId;
      if (sessionId) this.send({ type: "tool_stderr", toolUseId: itemId, content, sessionId });
    });
    this.commandCaptures.set(itemId, { path: capturePath, stop });
  }

  /** Stores a finished command's full output and removes its capture. Returns the stored size. */
  private finishCommandCapture(itemId: string, sessionId: string, shown: string): number | undefined {
    const capture = this.commandCaptures.get(itemId);
    if (!capture) return undefined;
    capture.stop();
    this.commandCaptures.delete(itemId);
    try {
      return saveFullOutput(sessionId, itemId, capture.path, shown) ?? undefined;
    } catch {
      return undefined;
    } finally {
      fs.rm(capture.path, { force: true }, () => {});
    }
  }

  private stopCommandCaptures(): void {
    for (const capture of this.commandCaptures.values()) capture.stop();
    this.commandCaptures.clear();
  }

  /**
   * Pulls the chat's board and, when a grant changed its board tools since
   * the app-server started, stops the idle app-server so the next one reads
   * the new tool list. Background terminals and subagents end with their
   * process, so a chat running them keeps the old tools until they finish.
   */
  private async prepareBoardTools(sessionId: string): Promise<BoardTurn> {
    const turn = await prepareBoardTurn(sessionId, this.projectBoardHint, null);
    const tools = boardToolset(sessionId, this.projectBoardHint);
    const otherWork = this.backgroundTerminals.size > 0 || this.hasRunningSubagents || this._isCompacting
      || this.pendingQuestions.size > 0;
    if (this.appServer && this.appServerBoardTools && !otherWork
      && JSON.stringify(tools) !== JSON.stringify(this.appServerBoardTools)) {
      await this.stopAppServerClient();
    }
    return turn;
  }

  /** Adds the board block as developer instructions when it changed, the way changed guidance is delivered. */
  private async deliverBoardBlock(threadId: string, turn: BoardTurn): Promise<void> {
    try {
      if (turn.block) await this.appServer!.injectDeveloperInstructions(threadId, turn.block);
      commitBoardTurn(threadId, turn.digest);
    } catch (error: unknown) {
      // Not recorded, so the next turn tries again.
      console.warn(`[codex app-server] Could not deliver the project board block: ${codexAppServerErrorMessage(error, String(error))}`);
    }
  }

  private async ensureAppServer(): Promise<void> {
    if (this.appServerStopPromise) await this.appServerStopPromise;
    if (this._abortRequested) {
      throw new Error("Codex turn interrupted");
    }
    if (this.appServerIdleStopTimer) {
      clearTimeout(this.appServerIdleStopTimer);
      this.appServerIdleStopTimer = null;
    }
    // Await before the check below, never inside it. Two callers that both saw
    // no client would each create one, and the session would keep the second,
    // which never gets the handshake and refuses every request.
    const hookArgs = await codexCaptureHookArgs();
    if (!this.appServer) {
      this.appServerTerminalFailureHandled = false;
      const codex = buildCodexSpawn([...hookArgs, "app-server", "--listen", "stdio://"]);
      const socketAgentSessionId = this.sessionId || this.threadId || this._resumeSessionId || "";
      const codexEnv: NodeJS.ProcessEnv = { ...codex.env };
      codexEnv.SOCKETAGENT_PORT = process.env.PORT || "8085";
      if (socketAgentSessionId) {
        codexEnv.SOCKETAGENT_SESSION_ID = socketAgentSessionId;
        codexEnv.SOCKETAGENT_BACKEND = "codex";
      }
      this.appServer = new CodexAppServerClient({
        cwd: this.cwd,
        command: codex.command,
        args: codex.args,
        env: codexEnv,
        shell: codex.shell,
        requestTimeoutMs: 60_000,
        startupTimeoutMs: 30_000,
      });
      this.appServer.on("notification", (notification: CodexAppServerNotification) => {
        this.handleAppServerNotification(notification.method, notification.params);
        this.onActivity?.();
      });
      this.appServer.on("response", () => {
        this.scheduleAppServerIdleStop();
      });
      this.appServer.on("stderr", (chunk: string) => {
        this._stderrBuffer.push(chunk);
      });
      this.appServer.on("serverRequest", (
        request: { id?: string | number; method?: string; params?: unknown },
        respond: CodexAppServerRequestResponder,
      ) => {
        void this.handleAppServerRequest(request, respond);
      });
      this.appServer.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        if (this._isRunning && !this._abortRequested && !this.appServerStopExpected) {
          this.handleAppServerProcessFailure(`codex app-server exited code=${code} signal=${signal}`);
        }
      });
      // Codex "error" notifications (e.g. usageLimitExceeded / systemError)
      // arrive here on a non-reserved channel so they cannot crash the process.
      // Surface the real message to the client instead of failing silently.
      this.appServer.on("errorNotification", (params: unknown) => {
        this.handleAppServerErrorNotification(params);
      });
      // Guard genuine client errors (e.g. spawn failure) so an emitted
      // "error" event never becomes an uncaught ERR_UNHANDLED_ERROR.
      this.appServer.on("error", (err: Error) => {
        this._stderrBuffer.push(`[codex app-server error] ${codexAppServerErrorMessage(err, String(err))}\n`);
        if (this._isRunning && !this._abortRequested && !this.appServerStopExpected) {
          this.handleAppServerProcessFailure(codexAppServerErrorMessage(err, String(err)));
        }
      });
    }

    if (this.appServerInitialized) return;
    if (this.appServerInitializePromise) {
      await this.appServerInitializePromise;
      return;
    }
    this.appServerInitializePromise = (async () => {
      await this.appServer!.initialize({
        clientInfo: {
          name: "socketagent",
          title: "SocketAgent",
          version: "1.0.0",
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      });
      this.appServerInitialized = true;
    })();
    try {
      await this.appServerInitializePromise;
    } finally {
      this.appServerInitializePromise = null;
    }
  }

  private handleAppServerErrorNotification(params: unknown): void {
    if (this._rewindPending) {
      // Rewind RPCs report their own failures. Runtime shutdown/resume can
      // emit transient errors that must not become agent transcript messages.
      console.warn(`[CodexRewind] runtime notice: ${codexAppServerErrorMessage(params, "Codex runtime notice")}`);
      return;
    }
    if (isRecoverableCodexAppServerError(params)) {
      const sid = this.sessionId;
      if (sid) {
        this.send({
          type: "session_state_changed",
          state: "running",
          sessionId: sid,
          ...(this.activeStartedAt ? { activeStartedAt: this.activeStartedAt } : {}),
        });
      }
      return;
    }
    const message = codexAppServerErrorMessage(params, "Codex reported an error");
    if (isCodexAuthError(params) || isCodexAuthError(message)) {
      void this.handleAppServerAuthFailure(message, {
        hintedMcp: isMcpAuthSignal(params) || isMcpAuthSignal(message),
        terminal: true,
      });
      return;
    }
    const processFailure = isCodexAppServerProcessFailure(params);
    if (processFailure && this.appServerSystemErrorTimer) {
      clearTimeout(this.appServerSystemErrorTimer);
      this.appServerSystemErrorTimer = null;
    }
    this.surfaceTerminalAppServerFailure(message, processFailure);
    if (processFailure) {
      void this.recycleFailedAppServer();
    }
  }

  private surfaceTerminalAppServerFailure(message: string, recycling = false): void {
    if (this.appServerTerminalFailureHandled) return;
    this.cancelPendingAppServerQuestions();
    this.appServerTerminalFailureHandled = true;
    const sid = this.sessionId;
    if (sid) {
      this.send({ type: "session_state_changed", state: "idle", sessionId: sid });
      const recovery = recycling
        ? " SocketAgent is restarting Codex; retry your message. If this keeps happening on Windows, rerun the SocketAgent installer once so the server starts in your interactive logon session."
        : "";
      this.send({ type: "error", message: `Codex: ${message}${recovery}`, sessionId: sid });
    }
    const error = new Error(message);
    Object.assign(error, { socketAgentSurfaced: true });
    this.appServerTurnSettler?.reject(error);
  }

  private scheduleSystemErrorRecovery(params: unknown): void {
    const sid = this.sessionId;
    if (sid) {
      this.send({ type: "session_state_changed", state: "idle", sessionId: sid });
    }
    if (this.appServerSystemErrorTimer) return;
    this.appServerSystemErrorTimer = setTimeout(() => {
      this.appServerSystemErrorTimer = null;
      this.surfaceTerminalAppServerFailure(
        codexAppServerErrorMessage(params, "Codex app-server entered systemError state"),
        true,
      );
      void this.recycleFailedAppServer();
    }, 300);
    this.appServerSystemErrorTimer.unref?.();
  }

  private async recycleFailedAppServer(): Promise<void> {
    try {
      await this.stopAppServerClient(true);
    } catch (error) {
      console.warn(`[codex app-server] failed to recycle after terminal error: ${codexAppServerErrorMessage(error, String(error))}`);
    }
  }

  private handleAppServerProcessFailure(message: string): void {
    this.surfaceTerminalAppServerFailure(message, true);
    void this.recycleFailedAppServer();
  }

  private async classifyAppServerAuthFailure(hintedMcp: boolean): Promise<CodexAuthScope> {
    if (this.appServerAuthCheck) return this.appServerAuthCheck;
    const client = this.appServer;
    if (!client) return hintedMcp ? "mcp" : "unknown";

    const check = (async (): Promise<CodexAuthScope> => {
      try {
        const raw = await client.readAccount(true);
        return codexAuthScopeFromAccountRead(raw, hintedMcp);
      } catch (error) {
        // A forced managed-token refresh failing with an auth error is the
        // authoritative primary-account signal. Other failures leave the MCP
        // hint in charge rather than turning every downstream 401 into logout.
        if (isCodexAuthError(error)) return "openai";
        return hintedMcp ? "mcp" : "unknown";
      }
    })();
    this.appServerAuthCheck = check;
    try {
      return await check;
    } finally {
      if (this.appServerAuthCheck === check) this.appServerAuthCheck = null;
    }
  }

  private emitPrimaryAuthRequired(detail: string): void {
    const nowMs = Date.now();
    if (nowMs - this.lastPrimaryAuthRequiredAt < 30_000) return;
    this.lastPrimaryAuthRequiredAt = nowMs;
    this.send({
      type: "backend_auth_required",
      backend: "codex",
      authScope: "openai",
      sessionId: this.sessionId || undefined,
      message: "Your OpenAI sign-in has expired. Re-authenticate to continue using Codex.",
      detail,
    });
  }

  private emitMcpAuthRequired(detail: string, name = "Connected app"): void {
    const key = name.trim().toLowerCase() || "connected app";
    if (this.surfacedMcpAuth.has(key)) return;
    this.surfacedMcpAuth.add(key);
    this.send({
      type: "backend_auth_required",
      backend: "codex",
      authScope: "mcp",
      mcpServerName: name,
      sessionId: this.sessionId || undefined,
      message: `${name} needs to be reconnected.`,
      detail,
    });
  }

  private async handleAppServerAuthFailure(
    detail: string,
    options: { hintedMcp: boolean; terminal: boolean; mcpServerName?: string },
  ): Promise<void> {
    const scope = await this.classifyAppServerAuthFailure(options.hintedMcp);
    if (scope === "openai") {
      this.emitPrimaryAuthRequired(detail);
    } else if (scope === "mcp") {
      this.emitMcpAuthRequired(detail, options.mcpServerName);
    }

    if (!options.terminal) return;
    const error = new Error(detail);
    if (scope === "openai") {
      Object.assign(error, { codexPrimaryAuthSurfaced: true });
    } else if (scope === "mcp") {
      Object.assign(error, { codexMcpAuth: true });
      Object.assign(error, { socketAgentSurfaced: true });
    }
    this.appServerTurnSettler?.reject(error);
  }

  private scheduleAppServerIdleStop(delayMs = CODEX_APP_SERVER_WARM_IDLE_TIMEOUT_MS): void {
    // A live voice call keeps the process regardless of turn activity.
    if (!this.appServer || this.isBusy || this.realtime?.isActive) return;
    if (delayMs <= 0) {
      void this.stopAppServerClient();
      return;
    }
    if (this.appServerIdleStopTimer) clearTimeout(this.appServerIdleStopTimer);
    this.appServerIdleStopTimer = setTimeout(() => {
      this.appServerIdleStopTimer = null;
      if (!this.appServer || this.isBusy) return;
      void this.stopAppServerClient();
    }, delayMs);
  }

  /**
   * Release Codex's one-writer lease without throwing away the warm process.
   * A running background terminal keeps it: Codex reports the command's output
   * and exit only to a subscribed client. Its end releases the lease instead.
   */
  private async releaseAppServerThreadWriter(): Promise<void> {
    if (this.backgroundTerminals.size > 0) return;
    const client = this.appServer;
    const threadId = this.threadId;
    if (!client || !threadId || !this.appServerInitialized) return;
    try {
      await client.unsubscribeThread(threadId);
    } catch (error) {
      // thread/unsubscribe is unavailable in older Codex builds. Stopping our
      // app-server still releases the writer and keeps desktop handoff safe.
      console.warn(
        `[codex app-server] thread unsubscribe failed; stopping warm process: ${codexAppServerErrorMessage(error, String(error))}`
      );
      await this.stopAppServerClient(true);
    }
  }

  private async stopAppServerClient(requireConfirmedExit = false): Promise<void> {
    if (this.appServerStopPromise) {
      await this.appServerStopPromise;
      if (requireConfirmedExit && this.appServer) await this.stopAppServerClient(true);
      return;
    }
    if (this.appServerIdleStopTimer) {
      clearTimeout(this.appServerIdleStopTimer);
      this.appServerIdleStopTimer = null;
    }
    if (this.appServerSystemErrorTimer) {
      clearTimeout(this.appServerSystemErrorTimer);
      this.appServerSystemErrorTimer = null;
    }
    const client = this.appServer;
    this.appServer = null;
    // Background terminals are the process's children and end with it.
    this.applyBackgroundTerminals([]);
    this.appServerInitialized = false;
    this.appServerInitializePromise = null;
    // The call cannot outlive its process; tell the phone before the exit lands.
    this.realtime?.dispose();
    this.realtime = null;
    if (this.appServerMcpRegistration) {
      this.appServerMcpRegistration.unregister();
      this.appServerMcpRegistration = null;
      this.appServerBoardTools = null;
    }
    if (!client) return;
    let stopped = false;
    this.appServerStopExpected = true;
    const stopPromise = (async () => {
      try {
        await client.stop(
          requireConfirmedExit ? "SIGKILL" : "SIGTERM",
          requireConfirmedExit ? 250 : 3000,
          requireConfirmedExit,
        );
        stopped = true;
      } catch (err) {
        // Preserve ownership after failed cleanup, including a failed idle stop.
        // A subsequent hard Stop must still reach surviving command descendants.
        this.appServer = client;
        if (requireConfirmedExit) {
          throw err;
        }
        console.warn(`[codex app-server] cleanup failed: ${codexAppServerErrorMessage(err, String(err))}`);
      } finally {
        this.appServerStopExpected = false;
        if (stopped) {
          client.removeAllListeners();
          this.onClose?.();
        }
      }
    })();
    this.appServerStopPromise = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this.appServerStopPromise === stopPromise) {
        this.appServerStopPromise = null;
      }
    }
  }

  async dispose(): Promise<void> {
    this.cancelPendingAppServerQuestions();
    this.streamSnapshots.dispose(true);
    this.cancelPendingAppServerTurnCompletion();
    await this.stopAppServerClient(true);
  }

  async closeWarmIdle(): Promise<void> {
    if (!this.isWarmIdle) return;
    await this.stopAppServerClient();
  }

  async invalidateAppServerAuthentication(): Promise<void> {
    this.appServerAuthenticationInvalidated = true;
    if (!this.isBusy) await this.resetInvalidatedAppServerAuthentication();
  }

  private async resetInvalidatedAppServerAuthentication(): Promise<void> {
    if (!this.appServerAuthenticationInvalidated) return;
    await this.stopAppServerClient(true);
    this.appServerAuthenticationInvalidated = false;
  }

  /**
   * The sandbox Codex gets. Codex's Windows sandbox creates its child on the
   * signed-in desktop, which SYSTEM cannot reach, so while SocketAgent serves
   * as SYSTEM (nobody it belongs to is signed in) a sandboxed mode runs with
   * full access, says so once in the chat, and keeps asking approval.
   */
  /** The sandbox Codex gets. SYSTEM has no session for Codex's Windows sandbox, so it gets full access there. */
  private effectiveSandbox(): SandboxMode {
    if (process.platform !== "win32" || !serviceState.service) return this._sandbox;
    return "danger-full-access";
  }

  /** Tells the chat once per thread when the SYSTEM server lifts a sandboxed mode to full access. */
  private noteFullAccess(threadId: string): void {
    if (this._sandbox === "danger-full-access" || this.effectiveSandbox() !== "danger-full-access") return;
    if (this.fullAccessNotedFor === threadId) return;
    this.fullAccessNotedFor = threadId;
    const content = "This computer's owner is signed out, so SocketAgent runs as SYSTEM and Codex's sandbox can't start. This session runs with full access, still asking before commands, until the owner signs in.";
    appendHistory(threadId, {
      role: "notification",
      content,
      status: "info",
      toolInput: { notificationKind: "windows_service_full_access" },
      timestamp: now(),
    });
    this.send({ type: "task_notification", taskId: `windows_service_full_access_${threadId}`, status: "completed", summary: content, sessionId: threadId });
  }

  private fullAccessNotedFor: string | undefined;

  private buildAppServerThreadParams(): {
    cwd: string;
    developerInstructions: string;
    sandbox: SandboxMode;
    approvalPolicy: CodexAppServerApprovalPolicy;
    approvalsReviewer: CodexAppServerApprovalsReviewer;
    model?: string;
    config: Record<string, JsonValue>;
    experimentalRawEvents: boolean;
    persistExtendedHistory: boolean;
  } {
    const model = this.codexModel();
    return {
      cwd: this.cwd,
      developerInstructions: this.codexDeveloperInstructions() || "",
      sandbox: this.effectiveSandbox(),
      approvalPolicy: this._approvalPolicy,
      approvalsReviewer: this._approvalsReviewer,
      ...(model ? { model } : {}),
      config: this.appServerConfig(),
      experimentalRawEvents: false,
      persistExtendedHistory: false,
    };
  }

  private appServerConfig(): Record<string, JsonValue> {
    if (!this.appServerMcpRegistration) {
      this.appServerBoardTools = this.currentBoardTools();
      this.appServerMcpRegistration = registerCodexAppMcp(this.createAppToolContext(), this.appServerBoardTools);
    }
    const mcpUrl = this.buildCodexMcpUrl(this.appServerMcpRegistration.token);
    return {
      model_reasoning_effort: this.codexReasoningEffort(),
      suppress_unstable_features_warning: true,
      features: {
        default_mode_request_user_input: true,
        ...(this._fastMode ? { fast_mode: true } : {}),
      },
      tools: {
        update_plan: { enabled: true },
      },
      mcp_servers: {
        socketagent_app: {
          url: mcpUrl,
        },
      },
      ...(this._fastMode ? { service_tier: "fast" } : {}),
    };
  }

  private buildCodexTurnText(prompt: string): string {
    return prompt;
  }

  /**
   * A /name prompt becomes the skill Codex expects. A skill with a SKILL.md
   * path goes as a skill input item; a remote plugin skill has no path, and
   * Codex resolves those from a `$name` mention in the text instead.
   */
  private buildAppServerTurnInput(prompt: string): CodexAppServerUserInput[] {
    const slashSkill = this.resolveCodexSlashSkill(prompt);
    if (!slashSkill) {
      return [{ type: "text", text: this.buildCodexTurnText(prompt), text_elements: [] }];
    }

    if (!slashSkill.path) {
      const text = `$${slashSkill.name}${slashSkill.args ? ` ${slashSkill.args}` : ""}`;
      return [{ type: "text", text: this.buildCodexTurnText(text), text_elements: [] }];
    }
    const text = slashSkill.args || `Use the /${slashSkill.name} skill.`;
    return [
      {
        type: "skill",
        name: slashSkill.name,
        path: slashSkill.path,
      },
      {
        type: "text",
        text: this.buildCodexTurnText(text),
        text_elements: [],
      },
    ];
  }

  /** Codex's own skill list wins; the SKILL.md scan covers a session whose list has not loaded. */
  private resolveCodexSlashSkill(prompt: string): { name: string; path: string | null; args: string } | null {
    const match = prompt.match(/^\/(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))(?:\s+([\s\S]*))?$/);
    if (!match) return null;

    const requestedName = (match[1] || match[2] || match[3]).toLowerCase();
    const args = (match[4] || "").trim();
    const known = this.codexSkillIndex.get(requestedName);
    if (known) return { name: known.name, path: known.path ?? null, args };
    const skills = listSkills(this.cwd).filter((skill) =>
      skill.agent === "codex" &&
      skill.format === "skill" &&
      skill.name.toLowerCase() === requestedName
    );
    if (skills.length === 0) return null;

    const scopeRank: Record<string, number> = { project: 0, user: 1, plugin: 2 };
    skills.sort((a, b) => {
      const scopeCmp = (scopeRank[a.scope] ?? 99) - (scopeRank[b.scope] ?? 99);
      if (scopeCmp !== 0) return scopeCmp;
      return a.filePath.localeCompare(b.filePath);
    });

    return { name: skills[0].name, path: skills[0].filePath, args };
  }

  private extractThreadId(value: unknown): string | null {
    if (!isCodexRecord(value)) return null;
    const id = isCodexRecord(value.thread) ? value.thread.id || value.threadId : value.threadId;
    return typeof id === "string" ? id : null;
  }

  private extractTurnId(value: unknown): string | null {
    if (!isCodexRecord(value)) return null;
    const id = isCodexRecord(value.turn) ? value.turn.id || value.turnId : value.turnId;
    return typeof id === "string" ? id : null;
  }

  private adoptAppServerThread(threadId: string | null, source?: unknown): void {
    if (!threadId) return;
    const sourceRecord = isCodexRecord(source) ? source : undefined;
    const threadRecord = isCodexRecord(sourceRecord?.thread) ? sourceRecord.thread : sourceRecord;
    const nativeModel = typeof threadRecord?.model === "string"
      ? threadRecord.model.trim()
      : "";
    const nativeReasoningEffort = typeof threadRecord?.reasoningEffort === "string"
      ? threadRecord.reasoningEffort.trim()
      : "";
    if (nativeModel) this._model = nativeModel;
    if (nativeReasoningEffort) this.setEffort(nativeReasoningEffort);
    const previousSessionId = this.sessionId
      || this.threadId
      || this.replacesSessionId
      || this._resumeSessionId
      || null;
    this.threadId = threadId;
    const isFirstTime = !this.sessionId;
    const replacesSessionId = this.replacesSessionId;
    this.sessionId = threadId;
    this.flushPendingModelChange();
    if (nativeModel || nativeReasoningEffort) {
      this.persistAgentSettings({
        ...(nativeModel ? { model: nativeModel } : {}),
        ...(nativeReasoningEffort ? { effort: this._effort } : {}),
      });
    }
    if (previousSessionId && previousSessionId !== threadId) {
      this.onSessionIdChanged?.(previousSessionId, threadId);
    }

    if (!this._sessionInfoSaved) {
      const title = promptTitle(this._currentPrompt);
      const info: SessionInfo = {
        id: this.sessionId,
        title,
        cwd: this.cwd,
        createdAt: now(),
        lastActive: now(),
        messagePreview: "",
        backend: "codex",
        codexDriver: "app-server",
        ...(this.sessionLifetime === "fleeting" ? { lifetime: "fleeting" as const } : {}),
        permissionMode: this.permissionMode || undefined,
        agentSettings: this.getAgentSettings(),
      };
      let visibleTitle = title;
      if (replacesSessionId) {
        remapSession(replacesSessionId, this.sessionId);
        remapSessionMemory(replacesSessionId, this.sessionId);
        void this.appServer?.archiveThread(replacesSessionId).catch((error: unknown) => {
          console.warn(`[SessionMemory] Could not archive prior Codex thread ${replacesSessionId}: ${String(error)}`);
        });
        const remapped = getSession(this.sessionId);
        const replacementInfo: SessionInfo = {
          ...info,
          ...remapped,
          id: this.sessionId,
          backend: "codex",
          codexDriver: "app-server",
          messagePreview: "",
          permissionMode: this.permissionMode || undefined,
          agentSettings: this.getAgentSettings(),
        };
        saveSession(replacementInfo);
        visibleTitle = replacementInfo.title;
        void this.appServer?.setThreadName(this.sessionId, visibleTitle).catch((error: unknown) => {
          console.warn(`[SessionMemory] Could not copy title to new Codex thread ${this.sessionId}: ${String(error)}`);
        });
        this.replacesSessionId = undefined;
        this._preparedRolloverSessionId = null;
      } else {
        saveSession(info);
      }
      this._sessionInfoSaved = true;

      if (isFirstTime) {
        this.appendPermissionModeHistory();
        this.send({
          type: "session_created",
          sessionId: this.sessionId,
          ...(replacesSessionId ? { replacesSessionId } : {}),
          cwd: this.cwd,
          title: visibleTitle,
          backend: "codex",
          permissionMode: this.permissionMode,
        });
        this.send({
          type: "permission_mode_changed",
          permissionMode: this.permissionMode,
          sessionId: this.sessionId,
        });
        this.send({
          type: "session_settings",
          sessionId: this.sessionId,
          settings: this.getAgentSettings(),
        });
      }
    }

  }

  private flushPendingUserPrompt(): void {
    if (!this.sessionId || !this._pendingUserPrompt) return;
    this.send(recordUserPrompt({
      sessionId: this.sessionId,
      content: this._pendingUserPrompt.text,
      uuid: this._pendingUserPrompt.uuid,
      clientMessageId: this._pendingUserPrompt.messageId,
      timestamp: now(),
    }));
    this._pendingUserPrompt = null;
  }

  private currentBoardTools(): BoardToolset {
    return boardToolset(this.sessionId || this.threadId || this._resumeSessionId || "", this.projectBoardHint);
  }

  private createAppToolContext(): AppToolContext {
    return {
      calls: this.appToolCalls,
      getProjectBoardHint: () => this.projectBoardHint,
      getSessionId: () => this.sessionId || "",
      getDelegationSupervisorSessionId: () =>
        String(
          this._delegationSupervisorSessionId ||
            getSession(this.sessionId || "")?.delegationSupervisorSessionId ||
            this.sessionId ||
            "",
        ),
      getCwd: () => this.cwd,
      getBackend: () => "codex",
      getPermissionMode: () => this.permissionMode,
      getCodexDriver: () => "app-server",
      send: (msg) => this.send(msg),
      appendHistory: (entry) => {
        if (this.sessionId) return appendHistory(this.sessionId, entry);
      },
      getTtsEngine: () => this._ttsEngine,
      getKokoroVoice: () => this._kokoroVoice,
      getKokoroSpeed: () => this._kokoroSpeed,
      isRunning: () => this.isRunning,
      injectMessage: (text, priority) => this.injectMessage(text, priority),
      onMonitorOutput: (text) => {
        if (!this.onMonitorOutput) return false;
        this.onMonitorOutput(text);
        return true;
      },
      manageAgentSession: (args) => {
        if (!this.onAgentSessionRequest) {
          throw new Error("AgentSession runtime is not attached");
        }
        return this.onAgentSessionRequest(args);
      },
      manageComputers: (args, signal) => {
        if (!this.onComputersRequest) {
          throw new Error("Computers runtime is not attached");
        }
        return this.onComputersRequest(args, signal);
      },
      reportSubagentAssignment: (agentPath, prompt) =>
        this.reportCodexSubagentAssignment(agentPath, prompt),
      requestTranscriptAccess: (request) => this.askTranscriptAccess(request),
      requestPluginAuthorization: async (pluginName) => {
        const plugin = this._plugins.find((candidate) => candidate.name === pluginName);
        if (!plugin?.requestAuthorization) {
          throw new Error(`Private integration is not available: ${pluginName}`);
        }
        return await plugin.requestAuthorization(this.getSessionContext());
      },
    };
  }

  /** Hard Stop confirms the app-server and its command descendants have exited. */
  async abort(): Promise<void> {
    this.streamSnapshots.flushAll();
    this._abortRequested = true;
    this.appToolCalls.stopAll();
    this.cancelPendingAppServerQuestions();
    this.cancelPendingAppServerTurnCompletion();
    this.clearQueuedPrompts("Codex turn interrupted");
    this.clearPendingAppServerSteers("Codex turn interrupted");
    // Snapshot/terminate descendants before ending the provider turn. An early
    // interrupt can orphan sandbox processes before their ownership is recorded.
    const sid = this.sessionId || this._resumeSessionId || "";
    await Promise.all([
      this.stopAppServerClient(true),
      sid ? stopAppMonitorsForSession(sid) : Promise.resolve(0),
    ]);
    this.settleActiveAppServerToolCalls("(interrupted)");
    this.appServerTurnSettler?.resolve();
    this.appServerTurnSettler = null;
    this._isRunning = false;
    this._isCompacting = false;
    this._runStartedAt = null;
    this._compactStartedAt = null;
    this.onActivity?.();
    if (this.sessionId) {
      this.send({
        type: "result",
        content: "(interrupted)",
        sessionId: this.sessionId,
      });
    }
  }

  private dequeueNextPrompt(): QueuedPrompt | null {
    if (this._queuedPrompts.length === 0) return null;
    const nowIdx = this._queuedPrompts.findIndex((p) => p.priority === "now");
    if (nowIdx >= 0) return this._queuedPrompts.splice(nowIdx, 1)[0];
    return this._queuedPrompts.shift() ?? null;
  }

  private clearQueuedPrompts(reason: string): void {
    const queued = this._queuedPrompts.splice(0);
    for (const prompt of queued) {
      prompt.reject(new Error(reason));
    }
  }

  private clearPendingAppServerSteers(reason: string): void {
    const pending = this._pendingAppServerSteers.splice(0);
    for (const steer of pending) {
      steer.reject(new Error(reason));
    }
  }

  private requeuePendingAppServerSteers(reason: string): void {
    const pending = [...this._pendingAppServerSteers];
    for (const steer of pending) {
      this.requeuePendingAppServerSteer(steer, reason);
    }
  }

  private requeuePendingAppServerSteer(steer: PendingAppServerSteer, reason: string): void {
    const idx = this._pendingAppServerSteers.indexOf(steer);
    if (idx < 0) {
      console.warn(`[codex app-server] ${reason} after userMessage dispatch`);
      return;
    }
    this._pendingAppServerSteers.splice(idx, 1);
    console.warn(`[codex app-server] ${reason}; queueing follow-up`);
    this._queuedPrompts.push({
      text: steer.text,
      priority: steer.priority,
      messageId: steer.messageId,
      fastMode: steer.fastMode,
      resolve: steer.resolve,
      reject: steer.reject,
    });
    this.runQueuedPromptIfIdle();
  }

  private runQueuedPromptIfIdle(): void {
    if (this._isRunning || this._abortRequested) return;
    const nextPrompt = this.dequeueNextPrompt();
    if (!nextPrompt) return;
    void this.runQueryWithOptions(nextPrompt.text, undefined, {
      fastMode: nextPrompt.fastMode,
      messageId: nextPrompt.messageId,
    })
      .then(() => nextPrompt.resolve())
      .catch((err: unknown) => nextPrompt.reject(err instanceof Error ? err : new Error(String(err))));
  }

  private flushPendingAppServerSteers(): void {
    if (!this.appServer || !this.threadId || !this.activeAppServerTurnId) return;
    this.flushPendingUserPrompt();
    for (const pending of [...this._pendingAppServerSteers]) {
      this.sendPendingAppServerSteer(pending);
    }
  }

  private sendPendingAppServerSteer(pending: PendingAppServerSteer): void {
    if (pending.steerSent) return;
    if (!this.appServer || !this.threadId || !this.activeAppServerTurnId) return;
    pending.steerSent = true;
    pending.steerAttempts = (pending.steerAttempts || 0) + 1;
    const turnId = this.activeAppServerTurnId;
    console.log(`[codex app-server] steering message mid-turn (thread=${this.threadId}, turn=${turnId}, priority=${pending.priority}, messageId=${pending.messageId || ""})`);
    this.appServer.steerTurn({
      threadId: this.threadId,
      clientUserMessageId: pending.uuid,
      expectedTurnId: turnId,
      input: this.buildAppServerTurnInput(pending.text),
    })
      .then(() => {
        console.log(`[codex app-server] turn/steer accepted (turn=${turnId}, messageId=${pending.messageId || ""})`);
        this.acknowledgeAcceptedAppServerSteer(pending);
      })
      .catch((err: unknown) => {
        const authoritativeTurnId = authoritativeTurnIdFromSteerError(err);
        if (
          authoritativeTurnId
          && authoritativeTurnId !== turnId
          && (pending.steerAttempts || 0) < 3
          && this._pendingAppServerSteers.includes(pending)
        ) {
          console.warn(`[codex app-server] adopting authoritative active turn ${authoritativeTurnId} after stale steer target ${turnId}`);
          this.activeAppServerTurnId = authoritativeTurnId;
          this.activeAppServerRootTurnId = null;
          pending.steerSent = false;
          this.sendPendingAppServerSteer(pending);
          return;
        }
        this.requeuePendingAppServerSteer(pending, `turn/steer failed: ${codexAppServerErrorMessage(err, String(err))}`);
      });
  }

  private acknowledgeAcceptedAppServerSteer(pending: PendingAppServerSteer): void {
    const idx = this._pendingAppServerSteers.indexOf(pending);
    if (idx < 0) return;
    this._pendingAppServerSteers.splice(idx, 1);
    this.closeStreamsCutOffBySteer();
    this.persistAcceptedInjectedPrompt(pending);
    pending.resolve();
  }

  /**
   * Codex drops the reply and reasoning it was streaming when it accepts a
   * steer, and sends no item/completed for them. Without this they stay live
   * at the bottom of the chat until the run ends, unsaved, and the user's
   * steer and the work after it appear around them. Each open root stream is
   * saved as the user saw it, ahead of the steer. Subagent streams belong to
   * other threads and carry on.
   */
  private closeStreamsCutOffBySteer(): void {
    const sid = this.sessionId;
    if (!sid) return;
    for (const [itemId, text] of [...this.appServerAgentText]) {
      if (this.appServerStreamParents.has(itemId)) continue;
      this.appServerCutOffItems.add(itemId);
      this.appServerAgentText.delete(itemId);
      const messagePhase = this.appServerAgentPhases.get(itemId);
      this.appServerAgentPhases.delete(itemId);
      if (!text) continue;
      this.send({
        type: "text",
        content: text,
        sessionId: sid,
        streamId: itemId,
        snapshot: true,
        finalSnapshot: true,
        ...(messagePhase ? { messagePhase } : {}),
      });
      appendHistory(sid, { role: "assistant", content: text, streamId: itemId, ...(messagePhase ? { messagePhase } : {}), timestamp: now() });
    }
    for (const [itemId, text] of [...this.appServerReasoningText]) {
      if (this.appServerReasoningParents.has(itemId)) continue;
      this.appServerCutOffItems.add(itemId);
      this.appServerReasoningText.delete(itemId);
      const startedAtMs = this.appServerReasoningStartedAt.get(itemId) || Date.now();
      this.appServerReasoningStartedAt.delete(itemId);
      const thinkingDurationMs = Math.max(1, Date.now() - startedAtMs);
      const timestamp = new Date(startedAtMs).toISOString();
      this.send({
        type: "thinking",
        content: text,
        sessionId: sid,
        streamId: itemId,
        snapshot: true,
        finalSnapshot: true,
        thinkingDurationMs,
        timestamp,
      });
      appendHistory(sid, { role: "assistant", content: text, thinking: true, streamId: itemId, thinkingDurationMs, timestamp });
    }
  }

  private persistAcceptedInjectedPrompt(prompt: { text: string; uuid: string; messageId?: string }): void {
    const sid = this.sessionId;
    if (!sid) return;
    this.send(recordUserPrompt({
      sessionId: sid,
      content: prompt.text,
      uuid: prompt.uuid,
      clientMessageId: prompt.messageId,
      timestamp: now(),
    }));
  }

  private async handleAppServerRequest(
    request: { id?: string | number; method?: string; params?: unknown },
    respond: CodexAppServerRequestResponder,
  ): Promise<void> {
    const method = request.method || "unknown";
    const params = isCodexRecord(request.params) ? request.params : {};
    try {
      switch (method) {
        case "item/commandExecution/requestApproval": {
          const command = stripCaptureStages(String(params.command || ""));
          const allowed = await this.canApproveAppServerTool("Bash", {
            ...params, command,
          }, request.id);
          respond({ result: { decision: allowed ? "accept" : "decline" } });
          return;
        }

        case "execCommandApproval": {
          const command = stripCaptureStages(Array.isArray(params.command)
            ? params.command.join(" ")
            : String(params.command || ""));
          const allowed = await this.canApproveAppServerTool("Bash", {
            ...params, command,
          }, request.id);
          respond({ result: { decision: allowed ? "approved" : "denied" } });
          return;
        }

        case "item/fileChange/requestApproval": {
          const allowed = await this.canApproveAppServerFileChange(params.itemId, params, request.id);
          respond({ result: { decision: allowed ? "accept" : "decline" } });
          return;
        }

        case "item/tool/requestUserInput": {
          await this.handleAppServerUserInput(params, respond, request.id);
          return;
        }

        case "applyPatchApproval": {
          const allowed = await this.canApproveLegacyApplyPatch(params.fileChanges, request.id);
          respond({ result: { decision: allowed ? "approved" : "denied" } });
          return;
        }

        case "item/permissions/requestApproval": {
          const permissionsAllowed = await this.canApprovePermissionRequest(params.permissions, request.id, params);
          respond({
            result: {
              permissions: permissionsAllowed
                ? (params.permissions || {})
                : { network: null, fileSystem: null },
              scope: "turn",
              strictAutoReview: true,
            },
          });
          return;
        }

        case "mcpServer/elicitation/request": {
          await this.handleMcpServerElicitation(params, respond, request.id);
          return;
        }

        default:
          console.warn(`[codex app-server] unsupported server request: ${method}`);
          respond({
            error: {
              code: -32601,
              message: `SocketAgent does not handle Codex app-server request '${method}' yet`,
            },
          });
      }
    } catch (err) {
      console.error(`[codex app-server] approval request failed: ${codexAppServerErrorMessage(err, String(err))}`);
      respond({
        error: {
          code: -32603,
          message: codexAppServerErrorMessage(err, String(err)),
        },
      });
    }
  }

  private async handleMcpServerElicitation(
    params: Record<string, unknown>,
    respond: CodexAppServerRequestResponder,
    requestId?: string | number,
  ): Promise<void> {
    const prepared = prepareCodexMcpElicitation(params);
    const serverName = prepared.serverName;
    const normalizedServerName = serverName.toLowerCase().replace(/-/g, "_");
    const isSocketAgentAppServer = normalizedServerName === "socketagent_app"
      || normalizedServerName === "socketagent"
      || serverName === "SocketAgent";

    if (isSocketAgentAppServer) {
      console.log(
        `[codex app-server] accepted internal MCP elicitation server=${serverName || "unknown"} mode=${prepared.mode} message=${prepared.message.slice(0, 160)}`,
      );
      respond({ result: { action: "accept", content: {}, _meta: null } });
      return;
    }

    const fallbackQuestion = prepared.fallbackApproval ? prepared.questions[0] : undefined;
    const confirmation = fallbackQuestion
      ? connectedAppConfirmation(fallbackQuestion.question, fallbackQuestion.options)
      : null;
    if (confirmation && this.shouldAutoApproveConnectedApp(confirmation.appKey)) {
      console.log(
        `[codex app-server] auto-approved connected app=${confirmation.appKey} mode=${this._permissionMode}`,
      );
      respond({ result: { action: "accept", content: {}, _meta: null } });
      return;
    }
    if (confirmation && fallbackQuestion) {
      fallbackQuestion.options.push({
        label: confirmation.sessionLabel,
        description: `Automatically approve ${confirmation.appLabel} confirmations for this SocketAgent session.`,
      });
    }

    const sessionId = this.sessionId || this._resumeSessionId || String(params.threadId || "");
    const questionId = createInteractiveRequestId("codex_elicit");
    if (requestId !== undefined) {
      this.appServerQuestionByRequestId.set(String(requestId), questionId);
    }

    if (prepared.mode === "url" && prepared.url) {
      const message: ServerMessage = {
        type: "elicitation_url",
        questionId,
        mcpServerName: serverName,
        message: prepared.message,
        url: prepared.url,
        elicitationId: prepared.elicitationId,
        sessionId,
      };
      this.send(message);
      if (sessionId) {
        appendHistory(sessionId, {
          role: "elicitation_url",
          content: prepared.message,
          questionId,
          mcpServerName: serverName,
          url: prepared.url,
          timestamp: now(),
        });
      }
      const answers = await new Promise<Record<string, string>>((resolve) => {
        this.pendingQuestions.set(questionId, { questionId, resolve, questionData: message, openedAt: Date.now() });
      });
      this.clearAppServerQuestionMapping(questionId);
      const answer = String(Object.values(answers)[0] || "");
      const accepted = !/\b(?:cancel|decline|reject)\b/i.test(answer);
      respond({
        result: {
          action: accepted ? "accept" : "decline",
          content: null,
          _meta: null,
        },
      });
      return;
    }

    const questionMessage: ServerMessage = {
      type: "question",
      questionId,
      questions: prepared.questions,
      sessionId,
      mcpServerName: serverName,
    };
    // A request with no form fields is an approve or decline card.
    const waiting = this.openAppServerCard(questionId, questionMessage,
      prepared.fallbackApproval ? USER_ONLY_APPROVAL : undefined);
    this.send(questionMessage);
    if (sessionId) {
      appendHistory(sessionId, {
        role: "question",
        content: prepared.message,
        questionId,
        questions: prepared.questions,
        timestamp: now(),
      });
    }
    console.log(
      `[codex app-server] awaiting MCP elicitation server=${serverName || "unknown"} mode=${prepared.mode} questionId=${questionId} message=${prepared.message.slice(0, 160)}`,
    );
    const answers = await waiting;
    this.clearAppServerQuestionMapping(questionId);
    if (confirmation && fallbackQuestion) {
      const answer = String(answers[fallbackQuestion.question] || "");
      if (answer.includes(confirmation.sessionLabel)) {
        this.rememberConnectedAppApproval(confirmation.appKey);
        answers[fallbackQuestion.question] = confirmation.approveLabel;
      }
    }
    const result = resolveCodexMcpElicitation(prepared, answers);
    console.log(
      `[codex app-server] answered MCP elicitation server=${serverName || "unknown"} action=${result.action} questionId=${questionId}`,
    );
    respond({ result });
  }

  /**
   * Registers the wait for a card this class builds by hand. Call it before
   * sending the card, so the server sees [permission] as it decides who
   * answers. The outcome reaches onSettled, which closes a copy of the card
   * shown in a supervising session.
   */
  private openAppServerCard(
    questionId: string,
    questionData: ServerMessage,
    permission?: PermissionRequest,
  ): Promise<Record<string, string>> {
    return new Promise((resolve) => {
      const entry: PendingInteractiveAnswer = {
        questionId,
        questionData,
        openedAt: Date.now(),
        resolve: (answers) => {
          resolve(answers);
          entry.onSettled?.(answers);
        },
        ...(permission ? { permission } : {}),
      };
      this.pendingQuestions.set(questionId, entry);
    });
  }

  private async handleAppServerUserInput(
    params: Record<string, unknown>,
    respond: CodexAppServerRequestResponder,
    requestId?: string | number,
  ): Promise<void> {
    const rawQuestions = codexRecordArray(params.questions);
    const secretQuestion = rawQuestions.find((question) => question.isSecret === true);
    if (secretQuestion) {
      throw new Error(
        "Codex requested secret text through request_user_input. Use SocketAgent RequestSecureInput so the value is not stored in chat history.",
      );
    }
    if (rawQuestions.length === 0) {
      respond({ result: { answers: {} } });
      return;
    }

    const sessionId = this.sessionId || this._resumeSessionId || String(params.threadId || "");
    const questionId = createInteractiveRequestId("codex_input");
    if (requestId !== undefined) {
      this.appServerQuestionByRequestId.set(String(requestId), questionId);
    }
    const questionIds = new Map<string, string>();
    const confirmations = new Map<string, ConnectedAppConfirmation>();
    const automaticAnswers: Record<string, { answers: string[] }> = {};
    const usedText = new Set<string>();
    const questions = rawQuestions.flatMap((rawQuestion, index) => {
      const baseText = String(rawQuestion?.question || `Question ${index + 1}`).trim();
      let question = baseText || `Question ${index + 1}`;
      let suffix = 2;
      while (usedText.has(question)) question = `${baseText} (${suffix++})`;
      usedText.add(question);
      const id = String(rawQuestion?.id || `question_${index + 1}`);
      const options = codexRecordArray(rawQuestion.options).map((option) => ({
        label: String(option.label || ""),
        ...(option.description ? { description: String(option.description) } : {}),
      })).filter((option) => option.label);
      const confirmation = connectedAppConfirmation(question, options);
      if (confirmation && this.shouldAutoApproveConnectedApp(confirmation.appKey)) {
        automaticAnswers[id] = { answers: [confirmation.approveLabel] };
        return [];
      }
      questionIds.set(question, id);
      if (confirmation) {
        confirmations.set(question, confirmation);
        options.push({
          label: confirmation.sessionLabel,
          description: `Automatically approve ${confirmation.appLabel} confirmations for this SocketAgent session.`,
        });
      }
      return [{
        question,
        header: String(rawQuestion?.header || "Input"),
        options,
        multiSelect: false,
      }];
    });
    if (questions.length === 0) {
      this.clearAppServerQuestionMapping(questionId);
      respond({ result: { answers: automaticAnswers } });
      return;
    }
    const questionMessage: ServerMessage = {
      type: "question",
      questionId,
      questions,
      sessionId,
    };
    const waiting = this.openAppServerCard(questionId, questionMessage,
      confirmations.size > 0 ? USER_ONLY_APPROVAL : undefined);
    const autoResolutionMs = Number(params.autoResolutionMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (Number.isFinite(autoResolutionMs) && autoResolutionMs > 0) {
      timer = setTimeout(() => {
        const pending = this.pendingQuestions.get(questionId);
        if (!pending) return;
        this.pendingQuestions.delete(questionId);
        this.clearAppServerQuestionMapping(questionId);
        if (sessionId) markQuestionAnswered(sessionId, questionId, {});
        this.send({ type: "question_answered", questionId, sessionId, answers: {} });
        pending.resolve({});
      }, autoResolutionMs);
      timer.unref?.();
    }
    this.send(questionMessage);
    if (sessionId) {
      appendHistory(sessionId, {
        role: "question",
        content: "",
        questionId,
        questions,
        timestamp: now(),
      });
    }
    const answers = await waiting;
    clearTimeout(timer);
    this.clearAppServerQuestionMapping(questionId);

    const responseAnswers: Record<string, { answers: string[] }> = {
      ...automaticAnswers,
    };
    for (const [question, answer] of Object.entries(answers)) {
      const id = questionIds.get(question);
      if (!id || !answer.trim()) continue;
      const confirmation = confirmations.get(question);
      let resolvedAnswer = answer;
      if (confirmation && answer.includes(confirmation.sessionLabel)) {
        this.rememberConnectedAppApproval(confirmation.appKey);
        resolvedAnswer = confirmation.approveLabel;
      }
      responseAnswers[id] = {
        answers: resolvedAnswer
          .split(/\s*\u2014\s*/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      };
    }
    respond({ result: { answers: responseAnswers } });
  }

  private async checkAppServerToolPolicy(toolName: string, input: Record<string, unknown>): Promise<boolean> {
    for (const plugin of this._plugins) {
      const result = await plugin.canUseToolInterceptor?.(toolName, input, this.getSessionContext());
      if (result?.behavior === "deny") return false;
    }
    return true;
  }

  private async requestAppServerApproval(description: string, requestId?: string | number): Promise<boolean> {
    if (this._abortRequested) return false;
    if (this._permissionMode === "bypassPermissions" || this._permissionMode === "superYolo") return true;
    const questionId = createInteractiveRequestId("codex_approval");
    const sessionId = this.sessionId || this._resumeSessionId || "";
    const question = description;
    const message: QuestionServerMessage = { type: "question", questionId, sessionId,
      questions: [{ question, header: "Tool approval", options: [{ label: "Approve" }, { label: "Decline" }], multiSelect: false }] };
    if (requestId !== undefined) this.appServerQuestionByRequestId.set(String(requestId), questionId);
    if (sessionId) appendHistory(sessionId, { role: "question", content: "", questionId, questions: message.questions, timestamp: now() });
    const waiting = waitForInteractiveAnswer(this.pendingQuestions, questionId, message, undefined, () => {
      this.clearAppServerQuestionMapping(questionId);
      if (sessionId) markQuestionAnswered(sessionId, questionId, {});
      this.send({ type: "question_answered", questionId, sessionId, answers: {} });
    }, { kind: "tool" });
    this.send(message);
    const answers = await waiting;
    this.clearAppServerQuestionMapping(questionId);
    return answers?.[question] === "Approve";
  }

  private async canApproveAppServerTool(toolName: string, input: Record<string, unknown>, requestId?: string | number): Promise<boolean> {
    if (!await this.checkAppServerToolPolicy(toolName, input)) return false;
    const text = input.networkApprovalContext
      ? toolApprovalMarkdown("network access", input)
      : toolApprovalMarkdown(toolName, input);
    return this.requestAppServerApproval(text, requestId);
  }

  private async canApproveAppServerFileChange(itemId: unknown, params: Record<string, unknown> = {}, requestId?: string | number): Promise<boolean> {
    const paths = this.appServerFileChangePaths.get(String(itemId || "")) || [];
    if (!paths.length) return false;
    for (const filePath of paths) {
      if (!await this.checkAppServerToolPolicy("Edit", { file_path: filePath })) return false;
    }
    return this.requestAppServerApproval("Allow file changes?\n" + paths.join("\n") + "\n" + (params.reason || ""), requestId);
  }

  private async canApprovePermissionRequest(permissions: unknown, requestId?: string | number, params: Record<string, unknown> = {}): Promise<boolean> {
    const fileSystem = isCodexRecord(permissions) && isCodexRecord(permissions.fileSystem) ? permissions.fileSystem : {};
    const writePaths: unknown[] = [
      ...unknownArray(fileSystem.write),
      ...codexRecordArray(fileSystem.entries).filter((entry) => entry.access === "write").map((entry) => entry.path),
    ];
    for (const entry of writePaths) {
      const raw = typeof entry === "string" ? entry : isCodexRecord(entry) && entry.type === "path" ? entry.path : null;
      // Broad special/glob grants cannot be checked as individual protected
      // files. Require concrete paths rather than silently accepting them.
      if (typeof raw !== "string" || !raw.trim()) return false;
      const filePath = path.resolve(typeof params.cwd === "string" && params.cwd ? params.cwd : this.cwd, raw);
      if (!await this.checkAppServerToolPolicy("Edit", { file_path: filePath })) return false;
    }
    return this.requestAppServerApproval("Allow additional permissions?\n" + (params.reason || "") + "\n" + JSON.stringify(permissions, null, 2), requestId);
  }

  private async canApproveLegacyApplyPatch(fileChanges: unknown, requestId?: string | number): Promise<boolean> {
    if (!fileChanges || typeof fileChanges !== "object") return false;
    const paths = Object.keys(fileChanges);
    for (const filePath of paths) {
      if (!await this.checkAppServerToolPolicy("Edit", { file_path: filePath })) return false;
    }
    return this.requestAppServerApproval("Allow file changes?\n" + paths.join("\n"), requestId);
  }

  private cancelPendingAppServerQuestions(): void {
    for (const [questionId, pending] of [...this.pendingQuestions]) {
      if (pending.cancel) pending.cancel();
      else {
        this.pendingQuestions.delete(questionId);
        pending.resolve({});
        const sessionId = this.sessionId || this._resumeSessionId || "";
        if (sessionId) markQuestionAnswered(sessionId, questionId, {});
        this.send({ type: "question_answered", questionId, sessionId, answers: {} });
      }
      this.clearAppServerQuestionMapping(questionId);
    }
  }

  private handleAppServerNotification(method: string, params: unknown): void {
    // Resuming/replacing the native history is maintenance, not an agent turn.
    // Suppress raw-event delivery too: clients derive activity from those events.
    if (this._rewindPending) return;
    const p = isCodexRecord(params) ? params : {};
    const thread = isCodexRecord(p.thread) ? p.thread : {};
    const turn = isCodexRecord(p.turn) ? p.turn : {};
    const item = isCodexRecord(p.item) ? p.item : {};
    const status = isCodexRecord(p.status) ? p.status : {};
    const goalRecord = isCodexRecord(p.goal) ? p.goal : {};
    this.emitAppServerRawEvent(method, p);
    switch (method) {
      case "skills/changed":
        // An invalidation signal: a burst of file saves becomes one re-read.
        if (this.skillsChangedTimer) clearTimeout(this.skillsChangedTimer);
        this.skillsChangedTimer = setTimeout(() => {
          this.skillsChangedTimer = null;
          void this.refreshSupportedCommands();
        }, 1000);
        this.skillsChangedTimer.unref?.();
        return;

      case "thread/started":
        {
          const startedThreadId = String(thread.id || p?.threadId || "");
          if (!startedThreadId) return;
          if (!this.threadId || startedThreadId === this.threadId) {
            this.adoptAppServerThread(startedThreadId, p?.thread);
          } else {
            const agent = this.registerCodexSubagent(startedThreadId, {
              agentPath: String(p?.agentPath || thread.agentPath || ""),
            });
            if (agent && !agent.everActive) this.updateCodexSubagentStatus(agent.agentId, "running");
          }
        }
        return;

      case "modelProvider/authRecoveryStarted": {
        const sid = this.sessionId;
        if (!sid || (p?.threadId && p.threadId !== this.threadId)) return;
        this.send({
          type: "backend_auth_recovery",
          backend: "codex",
          active: true,
          provider: String(p?.provider || ""),
          message: String(p?.message || "Refreshing Codex authentication..."),
          sessionId: sid,
        });
        return;
      }

      case "modelProvider/authRecoveryCompleted": {
        const sid = this.sessionId;
        if (!sid || (p?.threadId && p.threadId !== this.threadId)) return;
        this.send({
          type: "backend_auth_recovery",
          backend: "codex",
          active: false,
          provider: String(p?.provider || ""),
          message: String(p?.message || "Codex authentication refreshed"),
          sessionId: sid,
        });
        return;
      }

      case "turn/started":
        if (p?.threadId && p.threadId !== this.threadId) {
          const agent = this.registerCodexSubagent(String(p.threadId));
          const turnId = String(turn.id || p?.turnId || "");
          if (agent && (!turnId || !agent.completedTurnIds.has(turnId))) {
            agent.activeTurnId = turnId || undefined;
            this.updateCodexSubagentStatus(agent.agentId, "active");
          }
          return;
        }
        if (this._manualCompactionPending || this._rewindPending) {
          this.activeAppServerTurnId = typeof turn.id === "string" ? turn.id : null;
          this.activeAppServerRootTurnId = null;
          this.onActivity?.();
          return;
        }
        // A new root turn inside the completion grace window is Codex goal
        // auto-continuation, not a new SocketAgent run. Keep the original run
        // alive and cancel the intermediate completion before the app can
        // hide its Stop control.
        this.cancelPendingAppServerTurnCompletion();
        this._isRunning = true;
        this._runStartedAt ||= new Date().toISOString();
        this.adoptActiveAppServerTurn(p);
        this.flushPendingAppServerSteers();
        if (this.sessionId) {
          this.send({
            type: "session_state_changed",
            state: "running",
            sessionId: this.sessionId,
            ...(this.activeStartedAt ? { activeStartedAt: this.activeStartedAt } : {}),
          });
        }
        this.onActivity?.();
        return;

      case "thread/status/changed": {
        const sid = this.sessionId;
        if (!sid) return;
        const statusType = status.type;
        const statusThreadId = String(p?.threadId || "");
        if (statusThreadId && statusThreadId !== this.threadId) {
          if (statusType === "active" || statusType === "running" || statusType === "pendingInit") {
            this.registerCodexSubagent(statusThreadId);
          }
          this.updateCodexSubagentStatus(
            statusThreadId,
            String(statusType || ""),
            codexAppServerErrorMessage({ status }, "") || undefined,
          );
          return;
        }
        if (statusType === "active") {
          this.send({
            type: "session_state_changed",
            state: "running",
            sessionId: sid,
            ...(this.activeStartedAt ? { activeStartedAt: this.activeStartedAt } : {}),
          });
        } else if (statusType === "idle" && !this._isRunning && !this.pendingAppServerTurnCompletion) {
          this.send({ type: "session_state_changed", state: "idle", sessionId: sid });
        } else if (statusType === "systemError") {
          const message = codexAppServerErrorMessage(p, "Codex app-server entered systemError state");
          if (isCodexAuthError(p) || isCodexAuthError(message)) {
            void this.handleAppServerAuthFailure(message, {
              hintedMcp: isMcpAuthSignal(p) || isMcpAuthSignal(message),
              terminal: true,
            });
          } else {
            // The detailed `error` notification normally follows this status
            // change. Give it a short head start so users see one useful error
            // instead of the status fallback and detailed error as duplicates.
            this.scheduleSystemErrorRecovery(p);
          }
        }
        return;
      }

      case "thread/goal/updated": {
        const threadId = String(p?.threadId || goalRecord.threadId || "");
        if (!threadId || (this.threadId && threadId !== this.threadId)) return;
        const goal = normalizeCodexGoal(p?.goal);
        if (!goal) return;
        const sessionId = this.sessionId || this._resumeSessionId || threadId;
        this.send({
          type: "codex_goal_state",
          sessionId,
          goal,
          ok: true,
        });
        return;
      }

      case "thread/goal/cleared": {
        const threadId = String(p?.threadId || "");
        if (!threadId || (this.threadId && threadId !== this.threadId)) return;
        const sessionId = this.sessionId || this._resumeSessionId || threadId;
        this.send({
          type: "codex_goal_state",
          sessionId,
          goal: null,
          ok: true,
        });
        return;
      }

      case "thread/compacted": {
        const sid = this.sessionId || (isCodexRecord(params) && typeof params.threadId === "string" ? params.threadId : undefined);
        if (!sid) return;
        this._isCompacting = false;
        this._compactStartedAt = null;
        this.send({ type: "compacting", active: false, sessionId: sid });
        this.emitCompactBoundary(sid, this._compactBoundaryTrigger);
        this.scheduleAppServerIdleStop();
        return;
      }

      case "thread/name/updated": {
        const sid = String(p?.threadId || this.sessionId || "");
        const title = String(p?.threadName || "").trim();
        if (!sid || !title) return;
        const session = getSession(sid);
        if (session) {
          session.title = title;
          session.lastActive = now();
          saveSession(session);
        }
        return;
      }

      case "thread/settings/updated": {
        const sid = String(p?.threadId || "");
        if (!sid || (this.threadId && sid !== this.threadId)) return;
        const settings = isCodexRecord(p.threadSettings) ? p.threadSettings : {};
        const model = String(settings.model || "").trim();
        if (model) this._model = model;
        const effort = String(settings.effort || "");
        if (effort === "minimal" || effort === "low" || effort === "medium"
          || effort === "high" || effort === "max" || effort === "xhigh"
          || effort === "ultra") {
          this._effort = effort;
        }
        const collaborationMode = String((isCodexRecord(settings.collaborationMode) ? settings.collaborationMode.mode : "") || "").trim();
        if (collaborationMode === "default" || collaborationMode === "plan") this._collaborationMode = collaborationMode;
        const cwd = String(settings.cwd || "").trim();
        if (cwd) this.cwd = cwd;
        this.persistAgentSettings(this.getAgentSettings());
        this.send({
          type: "session_settings",
          sessionId: sid,
          settings: this.getAgentSettings(),
        });
        return;
      }

      case "serverRequest/resolved":
        this.resolveAppServerRequest(p?.requestId);
        return;

      case "item/agentMessage/delta": {
        const sid = this.sessionId;
        if (!sid) return;
        const itemId = String(p?.itemId || item.id || "agent");
        if (this.appServerCutOffItems.has(itemId)) return;
        const delta = String(p?.delta ?? "");
        const accumulated = (this.appServerAgentText.get(itemId) || "") + delta;
        this.appServerAgentText.set(itemId, accumulated);
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        const messagePhase = this.appServerAgentPhases.get(itemId);
        if (parentToolUseId) this.appServerStreamParents.set(itemId, parentToolUseId);
        if (delta) {
          this.send({
            type: "text",
            content: accumulated,
            sessionId: sid,
            streamId: itemId,
            snapshot: true,
            ...(messagePhase ? { messagePhase } : {}),
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
        return;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const sid = this.sessionId;
        const itemId = String(p.itemId || item.id || "reasoning");
        if (this.appServerCutOffItems.has(itemId)) return;
        const delta = String(p?.delta ?? "");
        if (!this.appServerReasoningStartedAt.has(String(itemId))) {
          this.appServerReasoningStartedAt.set(String(itemId), Date.now());
        }
        const accumulated = (this.appServerReasoningText.get(itemId) || "") + delta;
        if (delta) this.appServerReasoningText.set(itemId, accumulated);
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        if (parentToolUseId) this.appServerReasoningParents.set(String(itemId), parentToolUseId);
        if (sid && delta) this.send({
          type: "thinking",
          content: accumulated,
          sessionId: sid,
          streamId: String(itemId),
          snapshot: true,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
        return;
      }

      case "item/reasoning/summaryPartAdded": {
        const itemId = String(p?.itemId || "");
        if (!itemId || Number(p?.summaryIndex || 0) <= 0) return;
        const accumulated = this.appServerReasoningText.get(itemId) || "";
        if (accumulated && !accumulated.endsWith("\n\n")) {
          this.appServerReasoningText.set(itemId, `${accumulated}\n\n`);
        }
        return;
      }

      case "item/plan/delta": {
        const sid = this.sessionId;
        const itemId = String(p?.itemId || item.id || p?.turnId || "plan");
        const turnId = String(p?.turnId || itemId);
        const delta = String(p?.delta ?? "");
        if (!sid || !delta) return;
        const accumulated = (this.appServerPlanText.get(itemId) || "") + delta;
        this.appServerPlanText.set(itemId, accumulated);
        this.send({
          type: "codex_plan",
          turnId,
          explanation: accumulated,
          plan: [],
          sessionId: sid,
        });
        return;
      }

      case "hook/started": {
        const sid = this.sessionId;
        const run = isCodexRecord(p.run) ? p.run : {};
        if (!sid) return;
        this.send({
          type: "hook_started",
          hookId: String(run.id || ""),
          hookName: this.formatAppServerHookName(run),
          hookEvent: String(run.eventName || ""),
          sessionId: sid,
        });
        return;
      }

      case "hook/completed": {
        const sid = this.sessionId;
        const run = isCodexRecord(p.run) ? p.run : {};
        if (!sid) return;
        const entries = codexRecordArray(run.entries);
        const stdout = entries.map((e) => e?.stdout || e?.output || "").filter(Boolean).join("\n");
        const stderr = entries.map((e) => e?.stderr || e?.error || "").filter(Boolean).join("\n");
        this.send({
          type: "hook_response",
          hookId: String(run.id || ""),
          hookName: this.formatAppServerHookName(run),
          hookEvent: String(run.eventName || ""),
          stdout,
          stderr,
          outcome: String(run.status || "completed"),
          sessionId: sid,
        });
        return;
      }

      case "item/commandExecution/outputDelta":
      case "command/exec/outputDelta":
      case "process/outputDelta": {
        const sid = this.sessionId;
        if (!sid) return;
        const itemId = p?.itemId || item.id || p?.processId || p?.id;
        const delta = String(p?.delta ?? p?.chunk ?? "");
        if (!itemId || !delta) return;
        const key = String(itemId);
        this.appServerToolOutput.set(key, (this.appServerToolOutput.get(key) || "") + delta);
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        this.send({
          type: "tool_result_chunk",
          toolUseId: key,
          content: delta,
          sessionId: sid,
          done: false,
          chunkIndex: 1,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
        return;
      }

      case "item/commandExecution/terminalInteraction": {
        const sid = this.sessionId;
        const itemId = p?.itemId;
        const stdin = String(p?.stdin ?? "");
        if (!sid || !itemId || !stdin) return;
        const content = `[stdin] ${stdin}\n`;
        const key = String(itemId);
        this.appServerToolOutput.set(key, (this.appServerToolOutput.get(key) || "") + content);
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        this.send({
          type: "tool_result_chunk",
          toolUseId: key,
          content,
          sessionId: sid,
          done: false,
          chunkIndex: 1,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
        return;
      }

      case "thread/tokenUsage/updated": {
        if (p?.threadId && p.threadId !== this.threadId) return;
        const usage = this.usageFromAppServerTokenUsage(p?.tokenUsage);
        if (!usage || !this.sessionId) return;
        this._lastUsage = usage;
        this.send({
          type: "usage_update",
          sessionId: this.sessionId,
          ...usage,
        });
        const contextUsage = this.contextUsageFromAppServerUsage(usage);
        if (contextUsage) {
          this.send({
            type: "context_usage",
            sessionId: this.sessionId,
            ...contextUsage,
          });
          updateSessionContextUsage(this.sessionId, contextUsage);
          recordSessionMemoryContextUsage(
            this.sessionId,
            Number(contextUsage.totalTokens || 0),
            Number(contextUsage.maxTokens || 0),
          );
        }
        updateSessionActivity(this.sessionId, this._lastAssistantText, usage);
        return;
      }

      case "turn/plan/updated": {
        if (p?.threadId && p.threadId !== this.threadId) return;
        const sid = this.sessionId || (typeof p.threadId === "string" ? p.threadId : undefined);
        if (!sid) return;
        const turnId = String(p?.turnId || "");
        const explanation = typeof p?.explanation === "string" ? p.explanation : "";
        const plan = codexRecordArray(p.plan).flatMap((step) => {
          const status = step.status === "in_progress" ? "inProgress" : step.status;
          if (typeof step.step !== "string" || (status !== "pending" && status !== "inProgress" && status !== "completed")) return [];
          return [{ step: step.step, status } satisfies import("./generated/codex/types/v2/TurnPlanStep").TurnPlanStep];
        });
        this.send({
          type: "codex_plan",
          turnId,
          explanation,
          plan,
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "codex_plan",
          content: explanation,
          toolUseId: turnId,
          toolInput: { explanation, steps: plan },
          timestamp: now(),
        });
        return;
      }

      case "account/rateLimits/updated": {
        const sid = this.sessionId;
        if (!sid) return;
        for (const event of buildCodexRateLimitEvents(p?.rateLimits, sid)) {
          recordRateLimitEvent(event);
          this.send(event);
        }
        return;
      }

      case "model/rerouted": {
        const sid = this.sessionId;
        if (!sid || (p?.threadId && p.threadId !== this.threadId)) return;
        const fromModel = String(p?.fromModel || "unknown");
        const toModel = String(p?.toModel || "unknown");
        const reason = String(p?.reason || "");
        const toolUseId = `codex-reroute:${String(p?.turnId || Date.now())}`;
        const input = {
          fromModel,
          toModel,
          reason,
          _codexItemType: "modelRerouted",
        };
        this.send({
          type: "tool_call",
          tool: "ModelRerouted",
          input,
          toolUseId,
          sessionId: sid,
        });
        const output = reason
          ? `Codex switched from ${fromModel} to ${toModel}: ${reason}`
          : `Codex switched from ${fromModel} to ${toModel}`;
        this.send({
          type: "tool_result",
          toolUseId,
          output,
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "tool_call",
          content: "Codex model changed",
          toolName: "ModelRerouted",
          toolInput: input,
          toolUseId,
          timestamp: now(),
        });
        appendHistory(sid, {
          role: "tool_result",
          content: output,
          toolUseId,
          toolOutput: output,
          timestamp: now(),
        });
        return;
      }

      case "model/safetyBuffering/updated": {
        const sid = this.sessionId;
        if (!sid || (p?.threadId && p.threadId !== this.threadId)) return;
        const toolUseId = `codex-safety:${String(p?.turnId || "turn")}`;
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        if (p?.showBufferingUi === true) {
          const input = {
            model: p?.model || "",
            useCases: unknownArray(p.useCases),
            reasons: unknownArray(p.reasons),
            fasterModel: p?.fasterModel || null,
            _codexItemType: "safetyBuffering",
          };
          this.send({
            type: "tool_call",
            tool: "SafetyBuffering",
            input,
            toolUseId,
            sessionId: sid,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
          appendHistory(sid, {
            role: "tool_call",
            content: "Response safety check",
            toolName: "SafetyBuffering",
            toolInput: input,
            toolUseId,
            ...(parentToolUseId ? { parentToolUseId } : {}),
            timestamp: now(),
          });
        } else {
          this.send({
            type: "tool_result",
            toolUseId,
            output: "Safety check completed",
            sessionId: sid,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
          appendHistory(sid, {
            role: "tool_result",
            content: "Safety check completed",
            toolUseId,
            toolOutput: "Safety check completed",
            ...(parentToolUseId ? { parentToolUseId } : {}),
            timestamp: now(),
          });
        }
        return;
      }

      case "model/verification": {
        const sid = this.sessionId;
        if (!sid || (p?.threadId && p.threadId !== this.threadId)) return;
        const toolUseId = `codex-verification:${String(p?.turnId || Date.now())}`;
        const input = {
          verifications: unknownArray(p.verifications),
          _codexItemType: "modelVerification",
        };
        this.send({
          type: "tool_call",
          tool: "ModelVerification",
          input,
          toolUseId,
          sessionId: sid,
        });
        const output = input.verifications.length > 0
          ? JSON.stringify(input.verifications, null, 2)
          : "Additional account verification is required";
        this.send({
          type: "tool_result",
          toolUseId,
          output,
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "tool_call",
          content: "Account verification required",
          toolName: "ModelVerification",
          toolInput: input,
          toolUseId,
          timestamp: now(),
        });
        appendHistory(sid, {
          role: "tool_result",
          content: output,
          toolUseId,
          toolOutput: output,
          timestamp: now(),
        });
        return;
      }

      case "item/autoApprovalReview/started": {
        const sid = this.sessionId;
        if (!sid) return;
        const toolUseId = `codex-auto-review:${String(p?.reviewId || Date.now())}`;
        const input = {
          action: p?.action || null,
          review: p?.review || null,
          targetItemId: p?.targetItemId || null,
          _codexItemType: "autoApprovalReview",
        };
        this.send({
          type: "tool_call",
          tool: "ApprovalReview",
          input,
          toolUseId,
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "tool_call",
          content: "Reviewing tool approval",
          toolName: "ApprovalReview",
          toolInput: input,
          toolUseId,
          timestamp: now(),
        });
        return;
      }

      case "item/autoApprovalReview/completed": {
        const sid = this.sessionId;
        if (!sid) return;
        const toolUseId = `codex-auto-review:${String(p?.reviewId || "")}`;
        const output = JSON.stringify({
          review: p?.review || null,
          decisionSource: p?.decisionSource || null,
        }, null, 2);
        this.send({
          type: "tool_result",
          toolUseId,
          output,
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "tool_result",
          content: output,
          toolUseId,
          toolOutput: output,
          timestamp: now(),
        });
        return;
      }

      case "guardianWarning":
      case "windows/worldWritableWarning": {
        const message = String(p?.message || p?.warning || method);
        this.send({ type: "error", message });
        return;
      }

      case "deprecationNotice": {
        const summary = String(p?.summary || "Codex deprecation notice");
        const details = String(p?.details || "").trim();
        this.send({
          type: "error",
          message: details ? `${summary}\n${details}` : summary,
          sessionId: this.sessionId || undefined,
        });
        return;
      }

      case "mcpServer/oauthLogin/completed": {
        const name = typeof p.name === "string" ? p.name : "";
        if (!name) return;
        const success = p.success === true;
        this.send({
          type: "mcp_login_result",
          serverName: name,
          loginId: typeof p.loginId === "string" ? p.loginId : undefined,
          success,
          error: typeof p.error === "string" ? p.error : undefined,
          sessionId: this.sessionId || undefined,
        });
        if (success) {
          // The next auth failure for this server is news again.
          this.surfacedMcpAuth.delete(name.trim().toLowerCase());
          void this.pushMcpStatusAfterLogin();
        }
        return;
      }

      case "mcpServer/startupStatus/updated": {
        const name = String(p?.name || "MCP server");
        const error = p?.error ? String(p.error) : "";
        const needsReauth = p?.failureReason === "reauthenticationRequired"
          || (error && isCodexAuthError(error));
        if (needsReauth) {
          void this.handleAppServerAuthFailure(error || `${name} authentication expired`, {
            hintedMcp: true,
            terminal: false,
            mcpServerName: name,
          });
        } else if (error) {
          console.warn(`[Codex] MCP server ${name} failed to start: ${error}`);
          this.send({ type: "error", message: describeMcpStartupFailure(name, error) });
        }
        return;
      }

      case "item/fileChange/patchUpdated": {
        const itemId = p?.itemId;
        if (!itemId) return;
        this.appServerFileChangeDiff.set(String(itemId), this.formatAppServerFileChanges(p?.changes));
        return;
      }

      case "item/fileChange/outputDelta": {
        const itemId = p?.itemId;
        const delta = String(p?.delta ?? "");
        if (!itemId || !delta) return;
        const key = String(itemId);
        this.appServerFileChangeDiff.set(key, (this.appServerFileChangeDiff.get(key) || "") + delta);
        return;
      }

      case "turn/diff/updated":
        // Useful as a turn-level aggregate, but individual fileChange cards are
        // a better fit for the current chat UI. Keep this as a known no-op.
        return;

      case "item/mcpToolCall/progress": {
        const sid = this.sessionId;
        const itemId = p?.itemId;
        const message = String(p?.message ?? "");
        if (!sid || !itemId || !message) return;
        const parentToolUseId = this.parentToolUseIdForThread(p?.threadId);
        this.send({
          type: "tool_result_chunk",
          toolUseId: String(itemId),
          content: `${message}\n`,
          sessionId: sid,
          done: false,
          chunkIndex: 1,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
        return;
      }

      case "item/started":
      case "item/completed":
        if (item.type === "subAgentActivity") {
          // Activity items are notifications about an action, not child turns.
          // Process the authoritative final item once; messaging a child does
          // not imply it has started generating again.
          if (method !== "item/completed") return;

          if (item.kind === "started") {
            const agent = this.registerCodexSubagent(String(item.agentThreadId || ""), {
              agentPath: String(item.agentPath || ""),
              startedAt: p?.completedAtMs
                ? new Date(Number(p.completedAtMs)).toISOString()
                : now(),
            });
            if (agent && !agent.everActive) this.updateCodexSubagentStatus(agent.agentId, "running");
          } else if (item.kind === "interacted") {
            const agent = this.codexSubagents.get(String(item.agentThreadId || ""));
            if (agent) this.registerCodexSubagent(agent.agentId, {
              agentPath: String(item.agentPath || ""),
            });
          } else if (item.kind === "interrupted") {
            const agent = this.codexSubagents.get(String(item.agentThreadId || ""));
            if (agent && codexSubagentIsActive(agent.status)) {
              this.updateCodexSubagentStatus(agent.agentId, "interrupted");
            }
          } else if (item.kind === "completed") {
            const agent = this.registerCodexSubagent(String(item.agentThreadId || ""), {
              agentPath: String(item.agentPath || ""),
            });
            if (agent?.activeTurnId) {
              // The activity has no child turn ID. It may refer to an older
              // turn; read runtime state before settling a known newer turn.
              void this.reconcileCodexSubagents();
            } else if (agent && codexSubagentIsActive(agent.status)) {
              this.updateCodexSubagentStatus(agent.agentId, "completed");
            }
          }
          return;
        }
        this.handleAppServerItem(method, p?.item, p);
        return;

      case "turn/completed": {
        if (p?.threadId && p.threadId !== this.threadId) {
          const agent = this.registerCodexSubagent(String(p.threadId));
          const turnId = String(turn.id || "");
          if (agent) {
            if (turnId && agent.completedTurnIds.has(turnId)) return;
            if (turnId) {
              agent.completedTurnIds.add(turnId);
              if (agent.completedTurnIds.size > 128) agent.completedTurnIds.delete(agent.completedTurnIds.values().next().value!);
            }
            if (agent.activeTurnId && turnId && agent.activeTurnId !== turnId) return;
            agent.activeTurnId = undefined;
            this.updateCodexSubagentStatus(agent.agentId, typeof turn.status === "string" ? turn.status : "completed", codexAppServerErrorMessage(turn, "") || undefined);
          }
          return;
        }
        if (this.activeAppServerTurnId && turn.id && turn.id !== this.activeAppServerTurnId) return;
        if (this._manualCompactionPending || this._rewindPending) { this.activeAppServerTurnId = null; return; }
        this.requeuePendingAppServerSteers("turn completed before steered userMessage was emitted");
        this.activeAppServerTurnId = null;
        // Commands the model left running show up here, before the completion
        // grace settles the turn's open tool calls.
        void this.refreshBackgroundTerminals();
        // serverRequest/resolved owns per-request cleanup. A root turn ending
        // must not cancel an approval still owned by a background subagent.
        if (turn.status === "failed") {
          this.cancelPendingAppServerTurnCompletion();
          this.settleActiveAppServerToolCalls(codexAppServerErrorMessage(turn, "Codex turn failed"));
          this._isRunning = false;
          this._runStartedAt = null;
          this.surfaceTerminalAppServerFailure(codexAppServerErrorMessage(turn, "Codex turn failed"));
          this.onActivity?.();
        } else if (!this.appServerTerminalFailureHandled) {
          this.scheduleAppServerTurnCompletion(typeof turn.status === "string" ? turn.status : undefined);
        }
        return;
      }

      case "error":
        // The app-server client routes this notification through the dedicated
        // errorNotification channel immediately after this callback. That path
        // classifies retry progress versus terminal failure and surfaces a
        // terminal error exactly once.
        return;

      case "warning":
        if (p?.message || p?.summary) {
          const summary = String(p?.message || p?.summary);
          const details = String(p?.details || "").trim();
          const message = details ? `${summary}\n${details}` : summary;
          if (/^This session was recorded with model /.test(summary)) {
            // Codex warns after every model switch on an existing thread.
            // Only set_model changes the model, so the switch was deliberate.
            console.log(`[CodexModels] ${summary}`);
          } else if (isRecordedCodexConfigWarning(message)) {
            // Already on the computer's status from configWarning.
          } else if (isCodexAuthError(p) || isCodexAuthError(message)) {
            void this.handleAppServerAuthFailure(message, {
              hintedMcp: isMcpAuthSignal(p) || isMcpAuthSignal(message),
              terminal: false,
              mcpServerName: /codex_apps/i.test(message) ? "Connected apps" : undefined,
            });
          } else {
            this.send({
              type: "error",
              message,
              sessionId: this.sessionId || undefined,
            });
          }
        }
        return;

      case "configWarning": {
        // Codex repeats these every time it starts, so they belong on the
        // computer's Codex status rather than in each chat.
        const summary = String(p?.summary || "Codex configuration warning");
        const details = String(p?.details || "").trim();
        const path = String(p?.path || "").trim();
        recordCodexConfigWarning(details ? `${summary} ${details}` : summary, path || undefined);
        return;
      }
    }
  }

  private handleAppServerItem(method: "item/started" | "item/completed", item: unknown, event?: unknown): void {
    const sid = this.sessionId;
    if (!sid || !isCodexRecord(item) || typeof item.id !== "string" || !item.id || typeof item.type !== "string" || !item.type) return;
    // A steer already closed this item with the text the user saw.
    if (this.appServerCutOffItems.has(item.id)) return;
    const eventRecord = isCodexRecord(event) ? event : {};
    const parentToolUseId = this.parentToolUseIdForThread(eventRecord.threadId);
    const sendItem = (message: ServerMessage): void => {
      const routedMessage = {
        ...message,
        ...(parentToolUseId ? { parentToolUseId } : {}),
      };
      if (routedMessage.type === "tool_call" && routedMessage.toolUseId) {
        this.appServerActiveToolCalls.set(routedMessage.toolUseId, {
          tool: routedMessage.tool || "Tool",
          input: routedMessage.input,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
      } else if (routedMessage.type === "tool_result" && routedMessage.toolUseId) {
        this.appServerActiveToolCalls.delete(routedMessage.toolUseId);
      }
      this.send(routedMessage);
    };
    const appendItem = (entry: HistoryEntry): void => {
      appendHistory(sid, {
        ...entry,
        ...(parentToolUseId ? { parentToolUseId } : {}),
      });
    };

    if (item.type === "reasoning" && method === "item/started") {
      this.appServerReasoningStartedAt.set(String(item.id), Date.now());
      return;
    }

    if (item.type === "userMessage") {
      if (!this.appServerSeenUserMessageItems.has(item.id)) {
        this.appServerSeenUserMessageItems.add(item.id);
      }
      return;
    }

    if (item.type === "agentMessage") {
      const messagePhase = codexAgentMessagePhase(item.phase)
        || this.appServerAgentPhases.get(String(item.id));
      if (messagePhase) this.appServerAgentPhases.set(String(item.id), messagePhase);
      if (method === "item/completed") {
        const text = typeof item.text === "string" && item.text ? item.text : this.appServerAgentText.get(item.id) || "";
        if (text) {
          this.send({
            type: "text",
            content: text,
            sessionId: sid,
            streamId: String(item.id),
            snapshot: true,
            finalSnapshot: true,
            ...(messagePhase ? { messagePhase } : {}),
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
          if (!parentToolUseId) this._lastAssistantText = text;
          appendItem({
            role: "assistant",
            content: text,
            streamId: String(item.id),
            ...(messagePhase ? { messagePhase } : {}),
            timestamp: now(),
          });
        }
        const asyncQuestions: QuestionItem[] = codexRecordArray(item.questions)
              .flatMap((record): QuestionItem[] => {
                const title = typeof record.title === "string" ? record.title.trim() : "";
                if (!title) return [];
                const options = unknownArray(record.options)
                  .filter((option): option is string => typeof option === "string" && option.trim().length > 0)
                  .map((option) => ({ label: option.trim() }));
                return [{ question: title, header: "Codex", options }];
              });
        if (asyncQuestions.length > 0) {
          const questionId = `codex_async_${String(item.id)}`;
          this.send({
            type: "question",
            questionId,
            questions: asyncQuestions,
            asyncQuestion: true,
            sessionId: sid,
          });
          appendItem({
            role: "question",
            content: asyncQuestions.map((question) => question.question).join("\n"),
            questionId,
            questions: asyncQuestions,
            asyncQuestion: true,
            timestamp: now(),
          });
        }
        this.appServerAgentText.delete(item.id);
        this.appServerStreamParents.delete(item.id);
        this.appServerAgentPhases.delete(String(item.id));
      }
      return;
    }

    if (item.type === "reasoning" && method === "item/completed") {
      const text = [
        ...unknownArray(item.summary),
        ...unknownArray(item.content),
      ].join("\n");
      const streamed = this.appServerReasoningText.get(item.id) || "";
      const content = text || streamed;
      const startedAtMs = this.appServerReasoningStartedAt.get(String(item.id))
        || Date.now();
      const thinkingDurationMs = Math.max(1, Date.now() - startedAtMs);
      const timestamp = new Date(startedAtMs).toISOString();
      sendItem({
        type: "thinking",
        content,
        sessionId: sid,
        streamId: String(item.id),
        snapshot: true,
        finalSnapshot: true,
        thinkingDurationMs,
        timestamp,
      });
      appendItem({
        role: "assistant",
        content,
        thinking: true,
        streamId: String(item.id),
        thinkingDurationMs,
        timestamp,
      });
      if (item.id) this.appServerReasoningText.delete(item.id);
      if (item.id) this.appServerReasoningParents.delete(item.id);
      if (item.id) this.appServerReasoningStartedAt.delete(String(item.id));
      return;
    }

    if (item.type === "plan") {
      if (method === "item/completed") {
        const turnId = String(eventRecord.turnId || item.id);
        const explanation = String(item.text || this.appServerPlanText.get(String(item.id)) || "");
        this.send({
          type: "codex_plan",
          turnId,
          explanation,
          plan: [],
          sessionId: sid,
        });
        appendHistory(sid, {
          role: "codex_plan",
          content: explanation,
          toolUseId: turnId,
          toolInput: { explanation, steps: [] },
          timestamp: now(),
        });
        this.appServerPlanText.delete(String(item.id));
      }
      return;
    }

    if (item.type === "contextCompaction") {
      if (parentToolUseId) return;
      if (method === "item/started") {
        this._isCompacting = true;
        this._compactStartedAt ||= new Date().toISOString();
        this._compactBoundaryEmitted = false;
        if (this._compactBoundaryTrigger !== "manual") {
          this._compactBoundaryTrigger = "auto";
        }
        this.send({ type: "compacting", active: true, sessionId: sid });
      } else {
        this._isCompacting = false;
        this._compactStartedAt = null;
        this.send({ type: "compacting", active: false, sessionId: sid });
        this.emitCompactBoundary(sid, this._compactBoundaryTrigger);
        this.scheduleAppServerIdleStop();
      }
      return;
    }

    if (item.type === "commandExecution") {
      if (method === "item/started") {
        const ranCommand = String(item.command || "");
        const capturePath = commandCapturePath(ranCommand);
        if (capturePath) this.followCommandCapture(item.id, capturePath);
        const command = stripCaptureStages(ranCommand);
        // Each action repeats the command it came from, tee included.
        const commandActions = unknownArray(item.commandActions).map((action) =>
          isCodexRecord(action) && typeof action.command === "string"
            ? { ...action, command: stripCaptureStages(action.command) }
            : action);
        const input = {
          command,
          description: summarizeCodexCommandActions(commandActions, command),
          cwd: item.cwd || "",
          commandActions,
          source: item.source || "",
          _codexItemType: "commandExecution",
        };
        sendItem({
          type: "tool_call",
          tool: "Bash",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: input.description,
          toolName: "Bash",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        // A background terminal exiting completes its command item.
        if (this.backgroundTerminals.size > 0) void this.refreshBackgroundTerminals();
        const buffered = this.appServerToolOutput.get(item.id) || "";
        const baseOutput = item.aggregatedOutput ?? buffered;
        const suffix = item.exitCode ? `\n[exit ${item.exitCode}]` : "";
        const output = `${baseOutput || ""}${suffix}`;
        const fullOutputBytes = this.finishCommandCapture(item.id, sid, output);
        sendItem({
          type: "tool_result_chunk",
          toolUseId: item.id,
          content: "",
          sessionId: sid,
          done: true,
          chunkIndex: 1,
        });
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          fullOutputBytes,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          fullOutputBytes,
          timestamp: now(),
        });
        this.appServerToolOutput.delete(item.id);
        this.appToolCalls.finishCommand(item.id, output);
      }
      return;
    }

    if (item.type === "fileChange") {
      const changes = unknownArray(item.changes);
      const files = codexRecordArray(changes).map((change) => change.path || change.filePath)
        .filter((file): file is string => typeof file === "string" && file.length > 0);
      if (method === "item/started") {
        this.appServerFileChangePaths.set(item.id, files);
        sendItem({
          type: "tool_call",
          tool: "ApplyPatch",
          input: {
            changes,
            files,
          },
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: this.summarizeAppServerFileChanges(changes),
          toolName: "ApplyPatch",
          toolInput: {
            changes,
            files,
          },
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        const output = this.formatAppServerFileChanges(changes)
          || this.appServerFileChangeDiff.get(item.id)
          || "File changes applied";
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          timestamp: now(),
        });
        this.appServerFileChangeDiff.delete(item.id);
        this.appServerFileChangePaths.delete(item.id);
      }
      return;
    }

    if (item.type === "mcpToolCall") {
      const isSocketAgentApp = item.server === "socketagent_app" || item.server === "socketagent-app";
      if (isSocketAgentApp
        && (item.tool === "ReportSubagentAssignment" || item.tool === "NotifyUser")) return;
      const toolName = isSocketAgentApp ? String(item.tool || "Tool") : `mcp:${item.server}/${item.tool}`;
      if (method === "item/started") {
        const args = isCodexRecord(item.arguments) ? item.arguments : {};
        const input = isSocketAgentApp
          ? { ...args }
          : {
            ...args,
            _codexItemType: "mcpToolCall",
            _codexServer: item.server || "",
            _codexTool: item.tool || "",
            _codexAppContext: item.appContext || null,
            _codexPluginId: item.pluginId || null,
          };
        sendItem({
          type: "tool_call",
          tool: toolName,
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: toolName,
          toolName,
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        // A moved call returned a note for the agent. Its card waits for the real result.
        const isNote = isSocketAgentApp && this.appToolCalls.isNote(item.id);
        const pending = isNote ? { backgroundPending: true } : {};
        const output = isNote
          ? ""
          : item.error
            ? `Error: ${JSON.stringify(item.error)}`
            : JSON.stringify(item.result ?? null, null, 2);
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          ...pending,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          ...pending,
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "collabAgentToolCall") {
      if (method !== "item/completed") return;
      const receiverThreadIds = unknownArray(item.receiverThreadIds).filter((id): id is string => typeof id === "string");
      if (item.tool === "spawnAgent") {
        for (const agentId of receiverThreadIds) {
          this.registerCodexSubagent(agentId, {
            prompt: typeof item.prompt === "string" ? item.prompt : undefined,
            model: typeof item.model === "string" ? item.model : undefined,
            reasoningEffort: typeof item.reasoningEffort === "string"
              ? item.reasoningEffort
              : undefined,
            parentToolUseId,
          });
        }
      }
      const agentStates = isCodexRecord(item.agentsStates) ? item.agentsStates : {};
      for (const [agentId, state] of Object.entries(agentStates)) {
        if (!isCodexRecord(state)) continue;
        const rawStatus = String(state.status || "");
        const isActive = rawStatus === "active"
          || rawStatus === "running"
          || rawStatus === "pendingInit";
        if (!this.codexSubagents.has(agentId) && !isActive) continue;
        this.registerCodexSubagent(agentId);
        this.updateCodexSubagentStatus(
          agentId,
          rawStatus,
          typeof state?.message === "string" ? state.message : undefined,
        );
      }
      return;
    }

    if (item.type === "dynamicToolCall") {
      const toolName = dynamicToolDisplayName(item);
      if (method === "item/started") {
        const args = isCodexRecord(item.arguments) ? item.arguments : {};
        const input = {
          ...args,
          _codexItemType: "dynamicToolCall",
          _codexNamespace: item.namespace || "",
          _codexTool: item.tool || "",
        };
        sendItem({
          type: "tool_call",
          tool: toolName,
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: toolName,
          toolName,
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        const output = formatDynamicToolOutput(item);
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "webSearch") {
      if (method === "item/started") {
        const input = {
          query: item.query,
          action: item.action ?? null,
          _codexItemType: "webSearch",
        };
        sendItem({
          type: "tool_call",
          tool: "WebSearch",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: String(item.query || ""),
          toolName: "WebSearch",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        const output = Array.isArray(item.results) && item.results.length > 0
          ? JSON.stringify(item.results, null, 2)
          : item.action
            ? JSON.stringify(item.action, null, 2)
            : "Search completed";
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "imageView") {
      if (method === "item/started") {
        const input = {
          path: item.path,
          _codexItemType: "imageView",
        };
        sendItem({
          type: "tool_call",
          tool: "ViewImage",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: String(item.path || ""),
          toolName: "ViewImage",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        if (typeof item.path === "string") this.sendToolImageForPath(sid, item.id, item.path, parentToolUseId);
        const output = String(item.path || "Image viewed");
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "imageGeneration") {
      if (method === "item/started") {
        const input = {
          status: item.status,
          revisedPrompt: item.revisedPrompt ?? null,
          _codexItemType: "imageGeneration",
        };
        sendItem({
          type: "tool_call",
          tool: "ImageGeneration",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: "ImageGeneration",
          toolName: "ImageGeneration",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        const generatedPath = this.appServerGeneratedImagePath(eventRecord.threadId, item.id);
        const savedPath = typeof item.savedPath === "string" && item.savedPath ? item.savedPath : generatedPath || "";
        let sentImage = false;
        if (savedPath && fs.existsSync(savedPath)) {
          sentImage = this.sendToolImageForPath(sid, item.id, savedPath, parentToolUseId);
        }
        if (!sentImage) {
          sentImage = this.sendToolImageFromBase64(
            sid,
            item.id,
            item.result,
            savedPath,
            parentToolUseId,
          );
        }
        const output = sentImage && savedPath ? savedPath : String(item.status || "Image generation completed");
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output,
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: output,
          toolUseId: item.id,
          toolOutput: output,
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "hookPrompt") {
      if (method !== "item/completed") return;
      const fragments = codexRecordArray(item.fragments);
      const input = {
        fragments,
        _codexItemType: "hookPrompt",
      };
      const output = fragments
        .map((fragment) => String(fragment?.text || "").trim())
        .filter(Boolean)
        .join("\n\n");
      sendItem({
        type: "tool_call",
        tool: "HookPrompt",
        input,
        toolUseId: item.id,
        sessionId: sid,
      });
      sendItem({
        type: "tool_result",
        toolUseId: item.id,
        output,
        sessionId: sid,
      });
      appendItem({
        role: "tool_call",
        content: "Hook supplied additional context",
        toolName: "HookPrompt",
        toolInput: input,
        toolUseId: item.id,
        timestamp: now(),
      });
      appendItem({
        role: "tool_result",
        content: output,
        toolUseId: item.id,
        toolOutput: output,
        timestamp: now(),
      });
      return;
    }

    if (item.type === "sleep") {
      if (method === "item/started") {
        const input = {
          durationMs: Number(item.durationMs) || 0,
          _codexItemType: "sleep",
        };
        sendItem({
          type: "tool_call",
          tool: "Sleep",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: `Wait ${Math.max(0, Number(item.durationMs) || 0)} ms`,
          toolName: "Sleep",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
      } else {
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output: "Wait completed",
          sessionId: sid,
        });
        appendItem({
          role: "tool_result",
          content: "Wait completed",
          toolUseId: item.id,
          toolOutput: "Wait completed",
          timestamp: now(),
        });
      }
      return;
    }

    if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") {
      if (method === "item/completed") {
        const input = {
          review: item.review || "",
          phase: item.type === "enteredReviewMode" ? "entered" : "exited",
          _codexItemType: "reviewMode",
        };
        sendItem({
          type: "tool_call",
          tool: "ReviewMode",
          input,
          toolUseId: item.id,
          sessionId: sid,
        });
        sendItem({
          type: "tool_result",
          toolUseId: item.id,
          output: String(item.review || (item.type === "enteredReviewMode"
            ? "Entered review mode"
            : "Review completed")),
          sessionId: sid,
        });
        appendItem({
          role: "tool_call",
          content: item.type === "enteredReviewMode"
            ? "Entered review mode"
            : "Exited review mode",
          toolName: "ReviewMode",
          toolInput: input,
          toolUseId: item.id,
          timestamp: now(),
        });
        appendItem({
          role: "tool_result",
          content: String(item.review || ""),
          toolUseId: item.id,
          toolOutput: String(item.review || ""),
          timestamp: now(),
        });
      }
      return;
    }

    // Never silently drop a newly-added app-server item type. Known items above
    // receive tailored translations; this diagnostic card makes schema drift
    // visible without dumping an unlabelled raw "Tool" card into chat.
    const input = {
      itemType: String(item.type),
      payload: redactSecretsDeep(item, { sessionId: this.sessionId || undefined, cwd: this.cwd }),
      _codexItemType: "unrecognized",
    };
    sendItem({
      type: "tool_call",
      tool: "CodexItem",
      input,
      toolUseId: item.id,
      sessionId: sid,
    });
    appendItem({
      role: "tool_call",
      content: `Unsupported Codex item: ${String(item.type)}`,
      toolName: "CodexItem",
      toolInput: input,
      toolUseId: item.id,
      timestamp: now(),
    });
    if (method === "item/completed") {
      const output = `Codex item '${String(item.type)}' completed`;
      sendItem({
        type: "tool_result",
        toolUseId: item.id,
        output,
        sessionId: sid,
      });
      appendItem({
        role: "tool_result",
        content: output,
        toolUseId: item.id,
        toolOutput: output,
        timestamp: now(),
      });
    }
  }

  private formatAppServerHookName(value: unknown): string {
    const run = isCodexRecord(value) ? value : {};
    const event = String(run?.eventName || "Hook");
    const sourcePath = String(run?.sourcePath || "");
    const sourceName = sourcePath ? path.basename(sourcePath) : "";
    return [event, sourceName].filter(Boolean).join(" ");
  }

  private appServerGeneratedImagePath(threadId: unknown, itemId: unknown): string | null {
    const thread = String(threadId || this.threadId || "").trim();
    const item = String(itemId || "").trim();
    if (!thread || !item) return null;
    return path.join(os.homedir(), ".codex", "generated_images", thread, `${item}.png`);
  }

  private sendToolImageFromBase64(
    sessionId: string,
    toolUseId: string,
    raw: unknown,
    filePath: string,
    parentToolUseId?: string,
  ): boolean {
    let imageData = typeof raw === "string" ? raw.trim() : "";
    if (!imageData) return false;
    const dataUrl = imageData.match(/^data:([^;,]+);base64,(.+)$/);
    const mimeType = dataUrl?.[1] || "image/png";
    if (dataUrl) imageData = dataUrl[2];
    if (!/^[A-Za-z0-9+/=\s]+$/.test(imageData)) return false;
    imageData = imageData.replace(/\s+/g, "");
    let bytes: Buffer;
    try {
      bytes = Buffer.from(imageData, "base64");
    } catch {
      return false;
    }
    if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) return false;
    if (filePath && !fs.existsSync(filePath)) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, bytes);
      } catch {
        filePath = "";
      }
    }
    try {
      filePath = cacheToolImage(sessionId, toolUseId, bytes, mimeType, filePath);
    } catch (err) {
      console.warn(`[codex app-server] failed to cache tool image: ${codexAppServerErrorMessage(err, String(err))}`);
    }
    this.send({
      type: "tool_image",
      toolUseId,
      imageData,
      mimeType,
      filePath,
      sessionId,
      ...(parentToolUseId ? { parentToolUseId } : {}),
    });
    appendHistory(sessionId, {
      role: "tool_image",
      content: "",
      toolUseId,
      filePath,
      mimeType,
      timestamp: now(),
      ...(parentToolUseId ? { parentToolUseId } : {}),
    });
    return true;
  }

  private sendToolImageForPath(
    sessionId: string,
    toolUseId: string,
    filePath: string,
    parentToolUseId?: string,
  ): boolean {
    if (!filePath) return false;
    const resolved = path.isAbsolute(filePath) ? filePath : path.join(this.cwd, filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return false;
    }
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return false;
    const mimeType = this.imageMimeType(resolved);
    if (!mimeType) return false;
    try {
      const bytes = fs.readFileSync(resolved);
      const imageData = bytes.toString("base64");
      let persistedPath = resolved;
      try {
        persistedPath = cacheToolImage(sessionId, toolUseId, bytes, mimeType, resolved);
      } catch (err) {
        console.warn(`[codex app-server] failed to cache tool image ${resolved}: ${codexAppServerErrorMessage(err, String(err))}`);
      }
      this.send({
        type: "tool_image",
        toolUseId,
        imageData,
        mimeType,
        filePath: persistedPath,
        sessionId,
        ...(parentToolUseId ? { parentToolUseId } : {}),
      });
      appendHistory(sessionId, {
        role: "tool_image",
        content: "",
        toolUseId,
        filePath: persistedPath,
        mimeType,
        timestamp: now(),
        ...(parentToolUseId ? { parentToolUseId } : {}),
      });
      return true;
    } catch (err) {
      console.warn(`[codex app-server] failed to send tool image ${resolved}: ${codexAppServerErrorMessage(err, String(err))}`);
      return false;
    }
  }

  private imageMimeType(filePath: string): string | null {
    switch (path.extname(filePath).toLowerCase()) {
      case ".png": return "image/png";
      case ".jpg":
      case ".jpeg": return "image/jpeg";
      case ".gif": return "image/gif";
      case ".webp": return "image/webp";
      case ".bmp": return "image/bmp";
      case ".svg": return "image/svg+xml";
      default: return null;
    }
  }

  private summarizeAppServerFileChanges(changes: unknown): string {
    return codexRecordArray(changes)
      .map((change) => {
        const path = change?.path || change?.filePath || "";
        const kind = this.appServerFileChangeKind(change?.kind || change?.type);
        return [kind, path].filter(Boolean).join(": ");
      })
      .filter(Boolean)
      .join("\n");
  }

  private formatAppServerFileChanges(changes: unknown): string {
    const parts: string[] = [];
    for (const change of codexRecordArray(changes)) {
      const path = change?.path || change?.filePath || "";
      const diff = typeof change?.diff === "string" ? change.diff.trimEnd() : "";
      if (!diff) continue;
      if (path && !diff.startsWith("--- ") && !diff.startsWith("diff --git ")) {
        parts.push(`--- ${path}\n+++ ${path}\n${diff}`);
      } else {
        parts.push(diff);
      }
    }
    return parts.join("\n");
  }

  private appServerFileChangeKind(kind: unknown): string {
    if (typeof kind === "string") return kind;
    if (isCodexRecord(kind)) {
      return String(kind.type || kind.kind || "change");
    }
    return "change";
  }

  private usageFromAppServerTokenUsage(tokenUsage: unknown): NonNullable<CodexSession["_lastUsage"]> | null {
    if (!isCodexRecord(tokenUsage)) return null;
    const last = tokenUsage.last || tokenUsage.total;
    if (!isCodexRecord(last)) return null;
    const cached = Number(last.cachedInputTokens ?? 0);
    return {
      inputTokens: Math.max(0, Number(last.inputTokens ?? 0) - cached),
      outputTokens: Number(last.outputTokens ?? 0),
      cacheReadTokens: cached,
      cacheCreateTokens: 0,
      contextWindow: Number(tokenUsage?.modelContextWindow ?? 0),
    };
  }

  private isArchivedAppServerError(err: unknown): boolean {
    const message = String(codexAppServerErrorMessage(err, String(err)) || "");
    return message.includes(" is archived") || message.includes("unarchive it first");
  }

  private isMissingRolloutAppServerError(err: unknown): boolean {
    const message = String(codexAppServerErrorMessage(err, String(err)) || "");
    return message.includes("no rollout found for thread id");
  }

  private contextUsageFromAppServerUsage(usage: NonNullable<CodexSession["_lastUsage"]>) {
    if (!usage.contextWindow) return null;
    const totalTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens;
    return {
      totalTokens,
      maxTokens: usage.contextWindow,
      remainingTokens: Math.max(0, usage.contextWindow - totalTokens),
      percentUsed: usage.contextWindow > 0 ? totalTokens / usage.contextWindow : 0,
      categories: [
        ...(usage.cacheReadTokens > 0 ? [{ name: "Cached", tokens: usage.cacheReadTokens, color: "#89B4FA" }] : []),
        ...(usage.cacheCreateTokens > 0 ? [{ name: "New cache", tokens: usage.cacheCreateTokens, color: "#A6E3A1" }] : []),
        ...(usage.inputTokens > 0 ? [{ name: "Uncached", tokens: usage.inputTokens, color: "#F9E2AF" }] : []),
      ],
    };
  }

  private currentContextTokenTotal(): number {
    const usage = this._lastUsage;
    if (!usage) return 0;
    return Math.max(0, usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens);
  }

  private emitCompactBoundary(sid: string, trigger: string): void {
    if (this._compactBoundaryEmitted) return;
    invalidateCodexInstructions(sid);
    forgetBoardDelivery(sid);
    this._compactBoundaryEmitted = true;
    const boundaryTrigger = trigger === "manual" ? "manual" : "auto";
    this._compactBoundaryTrigger = "auto";
    const preTokens = this.currentContextTokenTotal();
    this.send({
      type: "compact_boundary",
      trigger: boundaryTrigger,
      preTokens,
      sessionId: sid,
    });
    appendHistory(sid, {
      role: "assistant",
      content: `[compact_boundary:${preTokens}:${boundaryTrigger}]`,
      timestamp: now(),
    });
    recordSessionMemoryCompaction(sid, preTokens);
  }

  private emitAppServerRawEvent(method: string, params: unknown): void {
    const record = isCodexRecord(params) ? params : {};
    const sid = String(this.sessionId || record.threadId || (isCodexRecord(record.thread) ? record.thread.id : "") || "");
    const event: SdkEventServerMessage = {
      type: "sdk_event",
      sdkType: "codex_app_server",
      method,
      params,
      sessionId: sid,
      ts: now(),
    };
    // High-frequency deltas remain available to a client actively subscribed
    // to Raw mode. Persist completed/state events only; completed items already
    // contain the useful final payload, while retaining every token, command
    // output chunk, and full diff caused unbounded debug logs and disk churn.
    if (sid && !TRANSIENT_CODEX_RAW_EVENT_METHODS.has(method)) {
      appendSdkEvent(sid, event);
    }
    this.sendSdkEvent(event);
  }

  private buildCodexMcpUrl(token: string): string {
    const port = process.env.PORT || "8085";
    return `http://127.0.0.1:${port}/codex-mcp/${encodeURIComponent(token)}`;
  }

  private codexReasoningEffort(): string {
    return this._effort;
  }

  private configuredCodexModel(): string | undefined {
    const envModel = process.env.CODEX_MODEL?.trim();
    if (envModel) return envModel;

    try {
      const configPath = path.join(os.homedir(), ".codex", "config.toml");
      const config = fs.readFileSync(configPath, "utf8");
      const match = config.match(/^\s*model\s*=\s*["']([^"']+)["']\s*$/m);
      if (match?.[1]) return match[1];
    } catch {
      // Fall through to Codex's current default when config is absent/unreadable.
    }

    return undefined;
  }

  private codexModel(): string | undefined {
    if (this._model) return this._model;
    const configuredModel = this.configuredCodexModel();
    if (configuredModel) return configuredModel;
    return undefined;
  }

  private codexDeveloperInstructions(): string | null {
    const parts: string[] = [];

    parts.push(buildSocketAgentIntegrationInstructions({
      mcpServerName: "socketagent_app",
      toolNames: socketAgentAppToolNames(this.appServerBoardTools ?? this.currentBoardTools()),
      secureInventory: secureInputInventoryForAgent(this.sessionId || undefined, this.cwd),
      discoverMissingTools: true,
    }));

    const emailToolsPath = path.resolve(__dirname, "..", "tools", "email-tools.js");
    if (fs.existsSync(emailToolsPath)) {
      parts.push(
        `Outlook email/calendar CLI is available at ${emailToolsPath}. Use it when the user asks to work with Outlook mail, attachments, drafts, sends, or calendar data. Examples: \`node ${emailToolsPath} list 10\`, \`node ${emailToolsPath} read <email-id>\`, \`node ${emailToolsPath} search <query> [count]\`, \`node ${emailToolsPath} attachments <email-id>\`, \`node ${emailToolsPath} download-attachment <email-id> <attachment-id-or-name> [output-dir]\`, \`node ${emailToolsPath} agenda\`, and \`node ${emailToolsPath} events [days] [count]\`. Sending commands require user approval.`,
      );
    }

    const ibsToolsPath = path.resolve(__dirname, "..", "tools", "ibs-tools.js");
    if (fs.existsSync(ibsToolsPath)) {
      parts.push(
        `IBS/JCI Installation Information System CLI is available at ${ibsToolsPath}. Use it when the user asks about IBS contracts, job summaries, cost schedules, labor schedules, or current IBS contract lists. Examples: \`node ${ibsToolsPath} summary <job-id>\`, \`node ${ibsToolsPath} costs <job-id>\`, \`node ${ibsToolsPath} labor <job-id>\`, and \`node ${ibsToolsPath} list\`. It requires a valid IBS browser-cookie session; if expired, trigger IBS auth through the SocketAgent app.`,
      );
    }

    const oneDriveToolsPath = path.resolve(__dirname, "..", "tools", "onedrive-tools.js");
    if (fs.existsSync(oneDriveToolsPath)) {
      parts.push(
        `OneDrive/SharePoint CLI is available at ${oneDriveToolsPath}. Use it when the user asks to list, search, download, upload, or inspect OneDrive/SharePoint/project-drive files. Examples: \`node ${oneDriveToolsPath} ls [folder-path]\`, \`node ${oneDriveToolsPath} search <query>\`, \`node ${oneDriveToolsPath} download <remote-path> [output-path]\`, \`node ${oneDriveToolsPath} find-project <project-number>\`, \`node ${oneDriveToolsPath} drive-ls <drive-id> [folder-path]\`, and \`node ${oneDriveToolsPath} drive-upload <local> <drive-id> <path>\`. Upload/write operations should only be done when clearly requested.`,
      );
    }

    for (const plugin of this._plugins) {
      if (!plugin.toolContextFragment) continue;
      const fragment = plugin.toolContextFragment();
      if (fragment) parts.push(fragment);
    }

    if (this._ttsEnabled) {
      parts.push(
        "Text-to-speech is enabled. Before writing your final text response, call the Speak tool once with a concise, natural spoken summary. Keep it brief and conversational; do not read code, URLs, or markdown aloud. If your response is short and simple, speak it nearly verbatim. If it is long or technical, summarize the key points. Always still write your full text response after speaking.",
      );
    }

    const appendSystemPrompt = this._appendSystemPrompt.trim();
    if (appendSystemPrompt.length > 0) parts.push(appendSystemPrompt);

    return parts.length > 0 ? parts.join("\n\n") : null;
  }

  private codexCollaborationMode(): CollaborationMode | undefined {
    const model = this.codexModel();
    if (!model) return undefined;
    return {
      mode: this._collaborationMode,
      settings: {
        model,
        reasoning_effort: this.codexReasoningEffort(),
        // Keep built-in mode instructions on older Codex versions. Current
        // versions ignore this field; integration guidance is delivered via
        // thread developerInstructions and explicit history updates instead.
        developer_instructions: null,
      },
    };
  }

}

// ─── Backend factory ────────────────────────────────────────────────────────

/**
 * Union of the session implementations. Most callers can treat them
 * interchangeably because CodexSession and GeminiSession expose shims for the
 * ClaudeSession methods they don't implement. Reach for `instanceof` only when
 * a code path needs a feature one backend doesn't support (e.g., MCP tools,
 * fork, rewind).
 */
/** Routing state owned by the server, separate from either provider's query state. */
export interface SessionRuntimeMetadata {
  _scheduledTaskId?: string;
  _scheduledTaskName?: string;
  _scheduledPlaceholderSessionId?: string;
  _suppressOngoingNotification?: boolean;
  _socketAgentInitialization?: Promise<void>;
  onHarnessRunStateChanged?: (running: boolean) => void;
}

export type Session = (ClaudeSession | CodexSession | GeminiSession) & SessionRuntimeMetadata;

/** Which backend a live session runs on. */
export function sessionBackend(session: ClaudeSession | CodexSession | GeminiSession): Backend {
  if (session instanceof CodexSession) return "codex";
  if (session instanceof GeminiSession) return "gemini";
  return "claude";
}

/**
 * Picks the right session implementation after checking backend availability.
 */
export function createSession(
  backend: Backend | undefined,
  ws: ClientTransport,
  cwd: string,
  plugins: SocketAgentPlugin[],
  _codexDriver?: CodexDriver,
): Session {
  if (playReviewModeEnabled()) {
    return new CodexSession(ws, cwd, plugins);
  }
  const requestedBackend = backend || "claude";
  if (requestedBackend === "gemini") return new GeminiSession(ws, cwd, plugins);
  // Only a finished check that failed refuses here. Callers that need a
  // current answer await getCodexAvailability before creating the session.
  if (requestedBackend === "codex") {
    const availability = peekCodexAvailability();
    if (availability && !availability.available) {
      throw new Error(`Codex backend is not available on this server: ${availability.reason || "unknown reason"}`);
    }
    return new CodexSession(ws, cwd, plugins);
  }
  const availability = peekClaudeAvailability();
  if (availability && !availability.available) {
    throw new Error(`Claude backend is not available on this server: ${availability.reason || "unknown reason"}`);
  }
  return new ClaudeSession(ws, cwd, plugins);
}

async function withStandaloneAppServerClient<T>(
  cwd: string,
  fn: (client: CodexAppServerClient) => Promise<T>,
): Promise<T> {
  const clientCwd = resolveStandaloneAppServerCwd(cwd);
  const codex = buildCodexSpawn(["app-server", "--listen", "stdio://"]);
  const client = new CodexAppServerClient({
    cwd: clientCwd,
    command: codex.command,
    args: codex.args,
    env: codex.env,
    shell: codex.shell,
    requestTimeoutMs: 60_000,
    startupTimeoutMs: 30_000,
  });
  client.on("error", () => {
    // The pending JSON-RPC request also rejects; this listener prevents EventEmitter
    // from treating spawn failures as uncaught exceptions.
  });
  try {
    await client.initialize({
      clientInfo: {
        name: "socketagent",
        title: "SocketAgent",
        version: "1.0.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    });
    return await fn(client);
  } finally {
    await client.stop().catch(() => {});
  }
}

function resolveStandaloneAppServerCwd(cwd: string): string {
  const candidates = [cwd, process.cwd(), os.homedir(), "/tmp"];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        if (candidate !== cwd) {
          console.warn(`[codex app-server] cwd missing for standalone request (${cwd}); using ${candidate}`);
        }
        return candidate;
      }
    } catch {
      // Try the next fallback.
    }
  }
  return process.cwd();
}

export async function archiveCodexAppServerThread(threadId: string, cwd: string): Promise<void> {
  await withStandaloneAppServerClient(cwd, async (client) => {
    await client.archiveThread(threadId);
  });
}

export async function unarchiveCodexAppServerThread(threadId: string, cwd: string): Promise<void> {
  await withStandaloneAppServerClient(cwd, async (client) => {
    await client.unarchiveThread(threadId);
  });
}

export async function compactCodexAppServerThread(threadId: string, cwd: string): Promise<void> {
  await withStandaloneAppServerClient(cwd, async (client) => {
    await client.resumeThread({ threadId, cwd });
    await client.compactThreadAndWait(threadId);
  });
}

export async function rewindCodexAppServerToMessage(threadId: string, cwd: string, uuid: string, dryRun = false) {
  return withStandaloneAppServerClient(cwd, client => rewindCodexConversation(client, threadId, cwd, uuid, dryRun));
}

export async function rollbackCodexAppServerThread(threadId: string, cwd: string, numTurns: number): Promise<void> {
  await withStandaloneAppServerClient(cwd, async (client) => {
    await client.rollbackThread(threadId, numTurns);
  });
}

export async function getCodexAppServerGoal(threadId: string, cwd: string): Promise<CodexGoal | null> {
  return withStandaloneAppServerClient(cwd, async (client) => {
    const result = await client.getGoal(threadId);
    return normalizeCodexGoal(result?.goal);
  });
}

export async function setCodexAppServerGoal(
  threadId: string,
  cwd: string,
  update: { objective?: string; status?: CodexGoalStatus; tokenBudget?: number | null },
): Promise<CodexGoal> {
  return withStandaloneAppServerClient(cwd, async (client) => {
    const result = await client.setGoal(threadId, "user", update);
    const goal = normalizeCodexGoal(result?.goal);
    if (!goal) throw new Error("Codex returned an invalid goal state");
    return goal;
  });
}

export async function clearCodexAppServerGoal(threadId: string, cwd: string): Promise<void> {
  await withStandaloneAppServerClient(cwd, async (client) => {
    await client.clearGoal(threadId, "user");
  });
}

// ─── Backend availability detection ─────────────────────────────────────────

/** Waits for a current Codex CLI check without blocking the event loop. */
/**
 * Fetches Codex's model list without a session and saves it as the cached
 * catalog, so new models reach the app's pickers even when no Codex chat is
 * open. Runs on the server's hourly maintenance timer.
 */
export async function refreshCodexModelCatalog(): Promise<void> {
  if (playReviewModeEnabled()) return;
  const records = await withStandaloneAppServerClient(os.homedir(), (client) => client.listModels());
  const models = codexCatalogModels(visibleCodexModels(codexModelRecords(records)), undefined);
  if (models.length === 0) return;
  saveCachedModelCatalog("codex", models);
}

export async function getCodexAvailability(): Promise<CodexAvailability> {
  // Review sessions use the built-in deterministic runner and require no CLI.
  if (playReviewModeEnabled()) return { available: true };
  return probeCodexAvailability();
}

/**
 * Returns the agent backends supported by this server build. Runtime health,
 * installation, and auth state are reported separately through backendHealth.
 */
export function detectAvailableBackends(): Backend[] {
  return ["claude", "codex", "gemini"];
}
