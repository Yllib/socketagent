import { AppToolCalls, interruptedToolMessage } from "./app-tool-calls";
import { BACKENDS } from "./protocol";
import type { ClientTransport } from "./client-transport";
import { isRecord, unknownArray } from "./value-guards";
import { requestTranscriptAccess } from "./transcript-access-approval";
import type { TranscriptAccessChoice, TranscriptAccessRequest } from "./transcript-access";
import { query, createSdkMcpServer, tool, forkSession as sdkForkSession, type ElicitationRequest, type ElicitationResult, type Settings, type PermissionMode, type SDKTaskStartedMessage, type SDKTaskProgressMessage, type SDKTaskUpdatedMessage, type McpServerConfig, type SDKModelRefusalFallbackMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { rememberClaudePlanUsage } from "./claude-plan-usage-cache";
import { ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { ClaudeStreamIdentity } from "./claude-stream-identity";
import { claudeMessageUuid } from "./claude-message-uuid";
import { claudeTotalUsage } from "./claude-usage";
import { readClaudeSupportedModels } from "./claude-model-discovery";
import { handleClaudeResumeDialog } from "./claude-resume-dialog";
import {
  oldestOpenedAt, USER_ONLY_APPROVAL, waitForInteractiveAnswer,
  type PendingInteractiveAnswer, type PermissionRequest, type QuestionNotice,
} from "./interactive-answer";
import { prepareCodexMcpElicitation, resolveCodexMcpElicitation } from "./codex-elicitation";
import { bashCapturePath, removeBashCapture, unwrapBashCapture, wrapBashForCapture } from "./bash-capture";
import { rmRewriteRefusal, toolApprovalMarkdown } from "./tool-approval";
import { saveFullOutput } from "./full-output-store";
import { ClaudeMemoryWatcher, claudeMemoryDir } from "./claude-memory";
import * as crypto from "crypto";
import { execFile, execFileSync, spawn, spawnSync } from "child_process";
import * as pty from "node-pty";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { WebSocket } from "ws";
import {
  ServerMessage,
  ActiveSubagentsServerMessage,
  SessionSubagent,
  SupportedModelsServerMessage,
  SdkEventServerMessage,
  QuestionServerMessage,
  HistoryEntry,
  QuestionItem,
  SessionInfo,
  SessionLifetime,
  AgentSessionSettings,
  Backend,
  WorkflowStatePayload,
  ErrorServerMessage,
} from "./protocol";
import { ConnectionFailureReporter, isBackendConnectionError } from "./backend-connection";
import { saveSession, getSession, updateSessionActivity, updateSessionContextUsage, noteSessionModel, updateSessionAgentSettings, appendHistory, recordUserPrompt, saveTodos, getTodos, remapSession, markQuestionAnswered, appendSdkEvent, cacheToolImage, positionSessionMessage, recordSessionError, clearSessionPendingHandoffContext, removeHistoryEntriesByUuids } from "./session-store";
import { SocketAgentPlugin, SessionContext } from "./plugin-api";
import {
  AppToolContext,
  handleAgentSessionTool,
  handleBrowserSessionTool,
  handleHtmlPlanTool,
  handleMonitorTool,
  handleNotifyUserTool,
  handleRememberTool,
  handleRequestSecureInputTool,
  handleScheduleReminderTool,
  handleScheduleTaskTool,
  handleSendFileTool,
  handleSpeakTool,
  handleTaskBatchTool,
  stopAppMonitor,
  stopAppMonitorsForSession,
  BROWSER_SESSION_DESCRIPTION,
  BROWSER_SESSION_INPUT,
} from "./app-tool-handlers";
import type {
  AgentSessionToolExecutor,
} from "./delegated-agent-types";
import {
  COMPUTERS_TOOL_DESCRIPTION,
  COMPUTERS_TOOL_INPUT,
  handleComputersTool,
  type ComputersToolExecutor,
} from "./computers-tool";
import type {
  DelegatedAgentLiveActivity,
} from "./delegated-agent-types";
import {
  chatToolset,
  commitBoardTurn,
  forgetBoardDelivery,
  handleProjectBoardTool,
  prepareBoardTurn,
  PROJECT_BOARD_TOOL_DESCRIPTION,
  PROJECT_BOARD_TOOL_INPUT,
  withBoardBlock,
  type BoardTurn,
  type ChatToolset,
} from "./project-board-tool";
import { AGENT_SESSION_TOOL_DESCRIPTION, buildSocketAgentIntegrationInstructions, HTML_PLAN_TOOL_DESCRIPTION, REMEMBER_TOOL_DESCRIPTION } from "./socketagent-instructions";
import { LIFETIME_GUIDANCE } from "./fleeting-sessions";
import { pendingSecureInputMessagesForSession, redactSecretsDeep, secureInputInventoryForAgent } from "./secure-input-store";
import { SessionEventDelivery } from "./session-event-delivery";
import { createClaudeAuthRequest, exchangeClaudeAuthCode, ClaudeAuthRequest, CLAUDE_SIGN_IN_HOST } from "./claude-auth";
import { getCachedModelCatalog, modelCatalogIsFresh, saveCachedModelCatalog } from "./model-catalog-store";
import { claudeModelVersion, claudeVersionLabel, outdatedModelWarning, recordModelChange, recordModelNotice } from "./model-change";
import { LatestSnapshotDispatcher } from "./latest-snapshot-dispatcher";
import { CALL_USER_TOOL_DESCRIPTION, CALL_USER_TOOL_INPUT, handleCallUserTool } from "./call-user-tool";
import { maybeSendAgentAttentionPush } from "./push-notifications";
import { createInteractiveRequestId } from "./interactive-request-id";
import { remapSessionMemory } from "./session-memory-store";
import {
  buildClaudeRateLimitEvent,
  buildClaudeUsageRateLimitEvents,
} from "./rate-limit-events";
import { recordRateLimitEvent } from "./rate-limit-cache";

import { isRestartContinuationPrompt } from "./restart-recovery";
import { promptTitle } from "./prompt-title";
import { toolCallPreview } from "./tool-preview";
import { isJavaScriptRuntimeFile, resolveClaudeExecutable, type ClaudeExecutableInfo } from "./claude-executable";
export type { ClaudeExecutableInfo, ClaudeExecutableSource } from "./claude-executable";

export interface ClaudeExecutableSpawn {
  command: string;
  args: string[];
  shell: boolean;
}

export interface ClaudeAvailability {
  available: boolean;
  reason?: string;
  detail?: string;
  version?: string;
}

interface ClaudeSubagentState {
  agentId?: string;
  toolUseId: string;
  description: string;
  subagentType: string;
  startedAt: string;
  parentToolUseId?: string;
  prompt?: string;
  resolvedModel?: string;
  isBackgrounded: boolean;
  status: "pending" | "running" | "completed" | "failed" | "stopped" | "paused";
  progressSummary?: string;
  lastToolName?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

interface ClaudeSdkBackgroundTask {
  taskId: string;
  taskType: string;
  description: string;
}

interface ClaudeWorkflowRun {
  taskId: string;
  toolUseId: string;
  runId?: string;
  workflowName?: string;
  summary: string;
  scriptPath?: string;
  transcriptDir?: string;
  statePath?: string;
  lastSnapshot?: WorkflowStatePayload;
  lastSignature?: string;
  interval?: NodeJS.Timeout;
}

/**
 * Claude local/slash commands can return text only on the final result event.
 * Do not use that fallback when the SDK already emitted a completed assistant
 * message for the turn, even if there were no stream_event text deltas.
 */
export function shouldEmitClaudeResultFallback(
  resultContent: unknown,
  currentText: string,
  sawMainAssistantText: boolean,
): boolean {
  return typeof resultContent === "string"
    && resultContent.length > 0
    && currentText.length === 0
    && !sawMainAssistantText;
}

/** Claude Code 2.1.198+ treats omitted run_in_background as true. */
export function claudeAgentRunsInBackground(input: unknown): boolean {
  return !(isRecord(input) && input.run_in_background === false);
}

/**
 * Claude Code now ships a built-in Monitor tool whose "persistent" lifetime is
 * only the current SDK session. SocketAgent's MCP Monitor is durable across
 * turns and server restarts, so never expose the native name as a choice.
 */
export function claudeDisallowedTools(userDisallowedTools: string[]): string[] {
  return [...new Set([...userDisallowedTools, "Monitor"])];
}

/** Keep the task APIs SocketAgent renders available on newer Claude models. */
export const CLAUDE_TASK_TOOLS = [
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "TodoWrite",
] as const;

/** Background completion follow-ups are SDK-owned turns, not phone prompts. */
export function isClaudeTaskNotificationResult(message: unknown): boolean {
  if (!isRecord(message) || !isRecord(message.origin)) return false;
  return message.origin.kind === "task-notification";
}

/** Structured Agent launch acknowledgements are non-terminal tool results. */
export function isClaudeAgentLaunchOutput(output: unknown): boolean {
  if (!isRecord(output)) return false;
  const status = output.status;
  return status === "async_launched" || status === "remote_launched";
}

/** Structured Workflow launch acknowledgements are non-terminal tool results. */
export function isClaudeWorkflowLaunchOutput(output: unknown): boolean {
  if (!isRecord(output)) return false;
  const value = output;
  return (value.status === "async_launched" || value.status === "remote_launched")
    && value.taskType === "local_workflow";
}

export function workflowStatePathForLaunch(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  const value = output;
  const runId = String(value.runId || "");
  const scriptPath = String(value.scriptPath || "");
  if (!runId || !scriptPath || path.basename(runId) !== runId) return undefined;
  const scriptsDir = path.dirname(scriptPath);
  if (path.basename(scriptsDir) !== "scripts") return undefined;
  return path.join(path.dirname(scriptsDir), `${runId}.json`);
}

function boundedWorkflowString(value: unknown, max = 4_000): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function boundedWorkflowNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function workflowResultPreview(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return boundedWorkflowString(
      typeof value === "string" ? value : JSON.stringify(value, null, 2),
      20_000,
    );
  } catch {
    return boundedWorkflowString(value, 20_000);
  }
}

/** Convert Claude Code's on-disk workflow state into a bounded wire snapshot. */
export function sanitizeClaudeWorkflowState(
  raw: unknown,
  fallback: {
    taskId: string;
    toolUseId?: string;
    runId?: string;
    workflowName?: string;
    summary?: string;
    status?: string;
    scriptPath?: string;
    transcriptDir?: string;
    statePath?: string;
  },
): WorkflowStatePayload {
  const value = isRecord(raw) ? raw : {};
  const phases = unknownArray(value.phases).slice(0, 100).filter(isRecord).map((phase) => ({
      title: boundedWorkflowString(phase?.title, 500) || "Phase",
      ...(boundedWorkflowString(phase?.detail, 2_000)
        ? { detail: boundedWorkflowString(phase?.detail, 2_000) }
        : {}),
    }));
  const progress = unknownArray(value.workflowProgress).slice(0, 1_000).filter(isRecord).map((entry) => ({
      type: boundedWorkflowString(entry?.type, 100) || "workflow_agent",
      ...(boundedWorkflowNumber(entry?.index) !== undefined ? { index: boundedWorkflowNumber(entry.index) } : {}),
      ...(boundedWorkflowString(entry?.title, 500) ? { title: boundedWorkflowString(entry.title, 500) } : {}),
      ...(boundedWorkflowString(entry?.label, 500) ? { label: boundedWorkflowString(entry.label, 500) } : {}),
      ...(boundedWorkflowNumber(entry?.phaseIndex) !== undefined ? { phaseIndex: boundedWorkflowNumber(entry.phaseIndex) } : {}),
      ...(boundedWorkflowString(entry?.phaseTitle, 500) ? { phaseTitle: boundedWorkflowString(entry.phaseTitle, 500) } : {}),
      ...(boundedWorkflowString(entry?.agentId, 200) ? { agentId: boundedWorkflowString(entry.agentId, 200) } : {}),
      ...(boundedWorkflowString(entry?.model, 200) ? { model: boundedWorkflowString(entry.model, 200) } : {}),
      ...(boundedWorkflowString(entry?.state, 100) ? { state: boundedWorkflowString(entry.state, 100) } : {}),
      ...(boundedWorkflowNumber(entry?.startedAt) !== undefined ? { startedAt: boundedWorkflowNumber(entry.startedAt) } : {}),
      ...(boundedWorkflowNumber(entry?.queuedAt) !== undefined ? { queuedAt: boundedWorkflowNumber(entry.queuedAt) } : {}),
      ...(boundedWorkflowNumber(entry?.lastProgressAt) !== undefined ? { lastProgressAt: boundedWorkflowNumber(entry.lastProgressAt) } : {}),
      ...(boundedWorkflowNumber(entry?.tokens) !== undefined ? { tokens: boundedWorkflowNumber(entry.tokens) } : {}),
      ...(boundedWorkflowNumber(entry?.toolCalls) !== undefined ? { toolCalls: boundedWorkflowNumber(entry.toolCalls) } : {}),
      ...(boundedWorkflowNumber(entry?.durationMs) !== undefined ? { durationMs: boundedWorkflowNumber(entry.durationMs) } : {}),
      ...(boundedWorkflowNumber(entry?.attempt) !== undefined ? { attempt: boundedWorkflowNumber(entry.attempt) } : {}),
      ...(boundedWorkflowString(entry?.promptPreview, 4_000) ? { promptPreview: boundedWorkflowString(entry.promptPreview, 4_000) } : {}),
      ...(boundedWorkflowString(entry?.resultPreview, 8_000) ? { resultPreview: boundedWorkflowString(entry.resultPreview, 8_000) } : {}),
      ...(boundedWorkflowString(entry?.error, 4_000) ? { error: boundedWorkflowString(entry.error, 4_000) } : {}),
    }));
  const logs = unknownArray(value.logs).slice(-200)
      .map((entry) => boundedWorkflowString(entry, 2_000))
      .filter((entry): entry is string => Boolean(entry));
  return {
    taskId: fallback.taskId,
    ...(fallback.toolUseId ? { toolUseId: fallback.toolUseId } : {}),
    ...(boundedWorkflowString(value.runId || fallback.runId, 200)
      ? { runId: boundedWorkflowString(value.runId || fallback.runId, 200) }
      : {}),
    ...(boundedWorkflowString(value.workflowName || fallback.workflowName, 500)
      ? { workflowName: boundedWorkflowString(value.workflowName || fallback.workflowName, 500) }
      : {}),
    summary: boundedWorkflowString(value.summary || fallback.summary, 2_000) || "Workflow",
    status: boundedWorkflowString(value.status || fallback.status, 100) || "running",
    ...(fallback.scriptPath ? { scriptPath: fallback.scriptPath } : {}),
    ...(fallback.transcriptDir ? { transcriptDir: fallback.transcriptDir } : {}),
    ...(fallback.statePath ? { statePath: fallback.statePath } : {}),
    ...(boundedWorkflowNumber(value.startTime) !== undefined ? { startTime: boundedWorkflowNumber(value.startTime) } : {}),
    ...(boundedWorkflowNumber(value.durationMs) !== undefined ? { durationMs: boundedWorkflowNumber(value.durationMs) } : {}),
    ...(boundedWorkflowNumber(value.agentCount) !== undefined ? { agentCount: boundedWorkflowNumber(value.agentCount) } : {}),
    ...(boundedWorkflowNumber(value.totalTokens) !== undefined ? { totalTokens: boundedWorkflowNumber(value.totalTokens) } : {}),
    ...(boundedWorkflowNumber(value.totalToolCalls) !== undefined ? { totalToolCalls: boundedWorkflowNumber(value.totalToolCalls) } : {}),
    ...(boundedWorkflowString(value.defaultModel, 200) ? { defaultModel: boundedWorkflowString(value.defaultModel, 200) } : {}),
    phases,
    progress,
    logs,
    ...(workflowResultPreview(value.result) ? { resultPreview: workflowResultPreview(value.result) } : {}),
  };
}

export interface ClaudeTaskStateUpdate {
  taskId: string;
  subject?: string;
  description?: string;
  teammateName?: string;
  status?: "pending" | "in_progress" | "completed" | "deleted";
}

function claudeTaskStatus(value: unknown): ClaudeTaskStateUpdate["status"] {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "deleted" ? value : undefined;
}

/**
 * Claude's TaskCreate/TaskUpdate list is not a subagent list. Keep it in the
 * same durable session task store used by TodoWrite while preserving any
 * legacy TodoWrite entries that may coexist during an upgrade.
 */
export function reduceClaudeTaskTodos(
  current: unknown[],
  update: ClaudeTaskStateUpdate,
): Record<string, unknown>[] {
  const taskId = String(update.taskId || "");
  if (!taskId) return current.filter(isRecord).map((item) => ({ ...item }));
  const result = current.filter(isRecord).map((item) => ({ ...item }));
  const index = result.findIndex(
    (item) => item?.source === "claude_tasks"
      && String(item?.id ?? item?.taskId ?? "") === taskId,
  );
  if (update.status === "deleted") {
    if (index >= 0) result.splice(index, 1);
    return result;
  }

  const previous = index >= 0 ? result[index] : undefined;
  const subject = String(update.subject || previous?.content || `Task #${taskId}`);
  const next = {
    ...(previous || {}),
    id: taskId,
    taskId,
    content: subject,
    activeForm: subject,
    status: update.status || previous?.status || "pending",
    source: "claude_tasks",
    ...(update.description !== undefined
      ? { description: update.description }
      : previous?.description !== undefined
        ? { description: previous.description }
        : {}),
    ...(update.teammateName !== undefined
      ? { teammateName: update.teammateName }
      : previous?.teammateName !== undefined
        ? { teammateName: previous.teammateName }
        : {}),
  };
  if (index >= 0) result[index] = next;
  else result.push(next);
  return result;
}

export function replaceClaudeTaskTodos(current: unknown[], tasks: unknown[]): Record<string, unknown>[] {
  let result = current.filter(isRecord)
    .filter((item) => item?.source !== "claude_tasks")
    .map((item) => ({ ...item }));
  const previousTasks = current.filter(isRecord).filter((item) => item?.source === "claude_tasks");
  for (const task of tasks.filter(isRecord)) {
    const taskId = String(task?.id || task?.taskId || "");
    if (!taskId) continue;
    const previous = previousTasks.find(
      (item) => String(item?.id ?? item?.taskId ?? "") === taskId,
    );
    result = reduceClaudeTaskTodos(result, {
      taskId,
      subject: String(task?.subject || previous?.content || `Task #${taskId}`),
      description: typeof task.description === "string" ? task.description : typeof previous?.description === "string" ? previous.description : undefined,
      teammateName: typeof task.owner === "string" ? task.owner : typeof task.teammateName === "string" ? task.teammateName : typeof previous?.teammateName === "string" ? previous.teammateName : undefined,
      status: claudeTaskStatus(task.status || previous?.status) || "pending",
    });
  }
  return result;
}

/**
 * TodoWrite is a full replacement only for TodoWrite-owned rows. It must not
 * erase modern TaskCreate/TaskUpdate rows or SocketAgent TaskBatch rows that
 * share the visible task pane and durable store.
 */
export function replaceClaudeTodoWriteTodos(current: unknown[], todos: unknown[]): Record<string, unknown>[] {
  const retained = current.filter(isRecord)
    .filter((item) => {
      const source = String(item?.source || "");
      return source !== "" && source !== "claude_todos";
    })
    .map((item) => ({ ...item }));
  const replacement = todos.filter(isRecord).map((todo) => ({
    ...todo,
    source: "claude_todos",
  }));
  return [...retained, ...replacement];
}

function claudeErrorMessage(error: unknown): string {
  return isRecord(error) && typeof error.message === "string" ? error.message : String(error);
}

let CLAUDE_EXECUTABLE_INFO = resolveClaudeExecutable();
let CLAUDE_BINARY_OVERRIDE: string | undefined = CLAUDE_EXECUTABLE_INFO.path;

function logClaudeExecutableInfo(): void {
  if (CLAUDE_BINARY_OVERRIDE) {
    console.log(`[SDK] Using Claude executable (${CLAUDE_EXECUTABLE_INFO.source}): ${CLAUDE_BINARY_OVERRIDE}`);
  } else if (CLAUDE_EXECUTABLE_INFO.reason) {
    console.warn(`[SDK] ${CLAUDE_EXECUTABLE_INFO.reason}`);
  }
}

logClaudeExecutableInfo();

export function getClaudeExecutableInfo(): ClaudeExecutableInfo {
  return { ...CLAUDE_EXECUTABLE_INFO };
}

function errorRecord(error: unknown): Record<string, unknown> | undefined {
  return isRecord(error) ? error : undefined;
}

function errorString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Preserve the OS launch details that Node attaches to spawn failures. Raw
 * arguments stay hidden because they may contain prompts or private MCP URLs.
 */
export function formatClaudeQueryError(
  error: unknown,
  fallback: string,
  cwd: string,
  executableInfo: ClaudeExecutableInfo = getClaudeExecutableInfo(),
): string {
  const record = errorRecord(error);
  const message = error instanceof Error
    ? error.message
    : errorString(record, "message") || fallback;
  const syscall = errorString(record, "syscall");
  const spawnedExecutable = errorString(record, "path");
  const explicitCode = errorString(record, "code");
  const messageCode = message.match(/\b(E[A-Z0-9]+)\b/)?.[1];
  const code = explicitCode || messageCode;
  const isSpawnFailure = syscall?.startsWith("spawn")
    || /^spawn\b/i.test(message)
    || (spawnedExecutable !== undefined && code !== undefined);
  if (!isSpawnFailure) return message;

  const cliPath = executableInfo.path;
  const runtimePath = spawnedExecutable
    || (cliPath && isJavaScriptRuntimeFile(cliPath) ? process.execPath : cliPath);
  const spawnArgs = record?.spawnargs;
  const argumentCount = Array.isArray(spawnArgs) ? spawnArgs.length : undefined;
  const details = [
    code ? `code=${code}` : undefined,
    syscall ? `syscall=${syscall}` : undefined,
    runtimePath ? `executable=${runtimePath}` : undefined,
    cliPath && cliPath !== runtimePath ? `claudeCli=${cliPath}` : undefined,
    `source=${executableInfo.source}`,
    `cwd=${cwd}`,
    argumentCount !== undefined ? `argumentCount=${argumentCount}` : undefined,
  ].filter((value): value is string => Boolean(value));
  const explanation = code === "EIO"
    ? "The operating system returned an input/output error while launching Claude."
    : "The operating system could not launch Claude.";

  return `Claude process failed to start: ${message}. ${explanation} Launch details: ${details.join("; ")}.`;
}

export function buildClaudeExecutableSpawn(
  args: string[],
  info: ClaudeExecutableInfo = CLAUDE_EXECUTABLE_INFO
): ClaudeExecutableSpawn | undefined {
  if (!info.path) return undefined;
  if (isJavaScriptRuntimeFile(info.path)) {
    return {
      command: process.execPath,
      args: [info.path, ...args],
      shell: false,
    };
  }
  return {
    command: info.path,
    args,
    shell: false,
  };
}

/**
 * Sentinel tool_result bodies Claude Code substitutes when a tool use is
 * cancelled instead of executed. These are internal CLI constants, not model
 * output: the tool never runs, no PreToolUse hook fires, and the text is
 * addressed to the model ("the user doesn't want..."). Once the turn's abort
 * signal is set, every remaining tool call in that run gets one of these, so
 * the model concludes it is being denied and gives up — even in bypassPermissions.
 * We match them so the app can label the cancellation instead of rendering it
 * as ordinary tool output.
 */
const TOOL_CANCELLED_SENTINELS = [
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.",
  "[Request interrupted by user for tool use]",
  "[Request interrupted by user]",
];

/** Minimum gap between forwarded thinking-token progress updates. */
const THINKING_TOKENS_MIN_INTERVAL_MS = 500;

interface ClaudeTurnCorrelation {
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
}

export function claudeTurnCorrelation(message: unknown): ClaudeTurnCorrelation {
  if (!isRecord(message)) return {};
  const record = message;
  const primary = typeof record.user_message_uuid === "string"
    ? record.user_message_uuid.trim()
    : "";
  const all = Array.isArray(record.user_message_uuids)
    ? unknownArray(record.user_message_uuids)
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim())
    : [];
  const unique = [...new Set(all.length > 0 ? all : primary ? [primary] : [])];
  return {
    ...(primary ? { triggerUserMessageUuid: primary } : {}),
    ...(unique.length > 0 ? { triggerUserMessageUuids: unique } : {}),
  };
}

export function appendClaudeResourceLinks(output: string, value: unknown): string {
  if (!Array.isArray(value)) return output;
  const links = unknownArray(value)
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const uri = typeof item.uri === "string" ? item.uri.trim() : "";
      if (!uri) return "";
      const rawLabel = String(item.title || item.name || uri).trim();
      const label = rawLabel.replaceAll("[", "\\[").replaceAll("]", "\\]");
      return `- [${label}](${uri})`;
    })
    .filter(Boolean);
  if (links.length === 0) return output;
  return `${output.trim()}${output.trim() ? "\n\n" : ""}Resources:\n${links.join("\n")}`;
}

/**
 * The text a finished SDK task leaves on its card and in history.
 *
 * A bash task's output_file is its stdout, so that is the result. An agent
 * task's output_file is its transcript JSONL (the file is named
 * agent-<id>.jsonl), and the SDK already puts the agent's final report in
 * `summary`, so the file is never read for one. `outputFile` is only returned
 * when it is worth showing the user.
 */
export function claudeTaskTerminalOutput(args: {
  status: string;
  summary: string;
  taskType?: string;
  outputFile?: string;
  isSubagent: boolean;
  readFile: (filePath: string) => string;
}): { output: string; outputFile?: string } {
  const agentTask = args.isSubagent
    || args.taskType === "local_agent"
    || args.taskType === "remote_agent"
    || /(^|[\\/])agent-[^\\/]+\.jsonl$/.test(args.outputFile || "");
  let fileContent = "";
  if (args.outputFile && !agentTask) {
    try {
      fileContent = args.readFile(args.outputFile);
    } catch {}
  }
  return {
    output: fileContent || args.summary || `Task ${args.status}`,
    ...(args.outputFile && !agentTask ? { outputFile: args.outputFile } : {}),
  };
}

export function filterClaudePhoneCommands(
  commands: unknown[],
  terminalCommands: Iterable<string, unknown, unknown>,
): Array<Record<string, unknown>> {
  const hidden = new Set(
    [...terminalCommands].map((command) => String(command).replace(/^\//, "").trim()),
  );
  return commands
    .filter((command): command is Record<string, unknown> => Boolean(command) && typeof command === "object")
    .filter((command) => {
      const name = String(command.name || "").replace(/^\//, "").trim();
      return name.length > 0 && !hidden.has(name);
    });
}

/**
 * Decides what a harness session-state event means for run tracking.
 *
 * "start" covers a turn nobody prompted for: the harness wakes itself when a
 * background task or subagent finishes, and that work has to read as running.
 * "end" only settles runs that began that way — a prompt's run ends through
 * the result event, which carries usage and warm-idle handling this must not
 * pre-empt. The result for a self-started run lands just before its idle
 * event and already clears the running flag, so "end" does not require it.
 */
/**
 * Reads the tool result the harness returns when a bash command moves to the
 * background. It has four wordings — run_in_background, a manual background,
 * a command backgrounded so an arriving message can reach the model, and a
 * command that outran its timeout — and only one of them was ever matched, so
 * the other three streamed no output at all. Every wording also ends the
 * sentence with a period straight after the path, which a greedy capture
 * folds into the filename, leaving a watcher pointed at a file that does not
 * exist. Both are why backgrounded commands never showed their output.
 */
const BACKGROUNDED_BASH_NOTICE =
  /\bbackground(?:ed)?\b[\s\S]{0,200}?\bID: ([A-Za-z0-9_-]+)[\s\S]{0,400}?Output is being written to: (\S+?)\.(?=\s|$)/;

export function parseClaudeBackgroundedBash(
  output: string,
): { taskId: string; outputFile: string } | null {
  const match = output.match(BACKGROUNDED_BASH_NOTICE);
  if (!match) return null;
  return { taskId: match[1], outputFile: match[2] };
}

/**
 * Drops the harness's backgrounding notice from a tool result.
 *
 * That notice is addressed to the model: where the output file lives and to
 * Read it for interim output. On a phone it is noise that fills the card the
 * live output is supposed to occupy, and the app already knows the command was
 * backgrounded from the bash_backgrounded message. Anything the command
 * actually printed before it was backgrounded is kept.
 */
export function stripClaudeBackgroundedBashNotice(output: string): string {
  return output
    .split("\n")
    .filter((line) => (
      !BACKGROUNDED_BASH_NOTICE.test(line)
      && !/^Session cwd remains\b/.test(line.trim())
    ))
    .join("\n")
    .trim();
}

export function claudeHarnessRunTransition(
  state: string,
  isRunning: boolean,
  selfStartedRun: boolean,
): "start" | "end" | null {
  if (state === "running" && !isRunning) return "start";
  if (state === "idle" && selfStartedRun) return "end";
  return null;
}

export function claudeContinuationPending(
  sdkQueuedTurnCount: unknown,
  socketAgentQueuedCount: number,
): boolean {
  return Math.max(0, Number(sdkQueuedTurnCount || 0)) > 0 || socketAgentQueuedCount > 0;
}

/**
 * A message sent with priority "now" makes Claude Code drop the current model
 * request and start a new turn. When no reply had begun, as right after a
 * compaction, it closes the old turn as an error that holds only its own
 * diagnostic. With the next turn queued, nothing failed.
 */
export function isReplacedClaudeTurn(
  result: { subtype: string; errors?: readonly string[] },
  continuationPending: boolean,
): boolean {
  return continuationPending
    && result.subtype === "error_during_execution"
    && (result.errors ?? []).every((error) => error.startsWith("[ede_diagnostic]"));
}

function isCancelledToolResult(output: string): boolean {
  const trimmed = output.trim();
  return TOOL_CANCELLED_SENTINELS.some((s) => trimmed.startsWith(s));
}

function claudeExecutableQueryOptions(): Record<string, unknown> {
  if (!CLAUDE_BINARY_OVERRIDE) return {};
  return {
    pathToClaudeCodeExecutable: CLAUDE_BINARY_OVERRIDE,
    ...(isJavaScriptRuntimeFile(CLAUDE_BINARY_OVERRIDE) ? { executable: process.execPath } : {}),
  };
}

let claudeModelDiscoveryPromise: Promise<Array<Record<string, unknown>>> | null = null;

async function discoverClaudeSupportedModels(cwd: string): Promise<Array<Record<string, unknown>>> {
  if (claudeModelDiscoveryPromise) return claudeModelDiscoveryPromise;
  claudeModelDiscoveryPromise = readClaudeSupportedModels({
    cwd,
    ...claudeExecutableQueryOptions(),
    settingSources: ["user", "project"],
  }).finally(() => {
    claudeModelDiscoveryPromise = null;
  });
  return claudeModelDiscoveryPromise;
}

/** Re-resolves the Claude executable. Callers also run invalidateBackendHealthCache so the next availability check probes it. */
export function refreshClaudeExecutableInfo(): ClaudeExecutableInfo {
  CLAUDE_EXECUTABLE_INFO = resolveClaudeExecutable();
  CLAUDE_BINARY_OVERRIDE = CLAUDE_EXECUTABLE_INFO.path;
  logClaudeExecutableInfo();
  return getClaudeExecutableInfo();
}

/** questionData is kept so the card can be sent again on reconnect. */
type PendingQuestion = PendingInteractiveAnswer;

interface MonitorState {
  monitoring: boolean;
  description: string;
  outputFile: string;
  lastSize: number;
  readerInterval: NodeJS.Timeout | null;
  debounceTimer: NodeJS.Timeout | null;
  outputBuffer: string[];
  timeoutTimer: NodeJS.Timeout | null;
  timeoutSeconds: number | null;
  process?: import("child_process").ChildProcess;
}

const DEFAULT_CLAUDE_WARM_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** How often a waiting user message checks for tools that hold it up. */
const MAKE_WAY_MS = 3_000;
const CLAUDE_WARM_IDLE_TIMEOUT_MS = (() => {
  const raw = process.env.CLAUDE_WARM_IDLE_TIMEOUT_MS;
  if (!raw) return DEFAULT_CLAUDE_WARM_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CLAUDE_WARM_IDLE_TIMEOUT_MS;
  return Math.floor(parsed);
})();

/** How long to trust the SDK's claim that a queued turn is on its way before
 *  treating the stream as stuck. Real SDK-driven continuations arrive within
 *  a second or two; anything waiting this long is a hung stream, not slow work. */
const CLAUDE_STALE_CONTINUATION_TIMEOUT_MS = 60 * 1000;

type ClaudeQueuedUserMessage = {
  type: "user";
  uuid: NonNullable<import("@anthropic-ai/claude-agent-sdk").SDKUserMessage["uuid"]>;
  session_id: string;
  message: {
    role: "user";
    content: string;
  };
  parent_tool_use_id: null;
  origin: { kind: "human" };
  priority?: "now" | "next" | "later";
  shouldQuery?: boolean;
};

export interface ClaudePendingContext {
  text: string;
  uuid: string;
}

export function formatClaudeBoundaryContext(
  pending: readonly ClaudePendingContext[],
): string {
  if (pending.length === 0) return "";
  const messages = pending.map(
    (entry, index) => `<additional-user-context index="${index + 1}">\n${entry.text}\n</additional-user-context>`,
  );
  return [
    "The user sent the following additional context while this turn was running.",
    "Treat it as context or help for the work in progress. Receiving it is not itself a refusal, denial, interruption, or cancellation; follow the content itself normally.",
    ...messages,
  ].join("\n\n");
}

export function createClaudeContinuationMessages(
  pending: readonly ClaudePendingContext[],
  sessionId: string,
): ClaudeQueuedUserMessage[] {
  return pending.map((entry, index) => ({
    type: "user",
    uuid: claudeMessageUuid(entry.uuid),
    session_id: sessionId,
    message: { role: "user", content: entry.text },
    parent_tool_use_id: null,
    origin: { kind: "human" },
    ...(index < pending.length - 1 ? { shouldQuery: false } : {}),
  }));
}

export function isLiveClaudeUserEcho(message: unknown): boolean {
  const candidate = isRecord(message) ? message : {};
  return candidate.type === "user"
    && candidate.isReplay !== true
    && candidate.isSynthetic !== true
    && candidate.tool_use_result == null;
}

export function claudeApiRetryDelayMs(message: unknown): number {
  const delay = Number(isRecord(message) ? message.retry_delay_ms : undefined);
  return Number.isFinite(delay) && delay >= 0 ? delay : 0;
}

class ClaudeInputQueue implements AsyncIterable<ClaudeQueuedUserMessage, undefined, unknown> {
  private messages: ClaudeQueuedUserMessage[] = [];
  private waiters: Array<(result: IteratorResult<ClaudeQueuedUserMessage, undefined>) => void> = [];
  private closed = false;

  push(message: ClaudeQueuedUserMessage): void {
    if (this.closed) throw new Error("Claude input queue is closed");
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: message, done: false });
      return;
    }
    this.messages.push(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeQueuedUserMessage, undefined, unknown> {
    return {
      next: () => {
        const message = this.messages.shift();
        if (message) return Promise.resolve({ value: message, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<ClaudeQueuedUserMessage, undefined>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface PendingTurn {
  resolve: () => void;
  reject: (err: Error) => void;
}

/** The tool result Claude gets when the user answers a card with a chat message. */
function chatReplyResult(skipped: string, reply: string): string {
  return `The user ${skipped}. They replied in chat instead:\n\n${reply}`;
}

export class ClaudeSession {
  private sessionId: string | null = null;
  private pendingQuestions: Map<string, PendingQuestion> = new Map();

  /** When the oldest card this session is waiting on opened, if any. */
  get oldestOpenCardAt(): number | undefined {
    return oldestOpenedAt(this.pendingQuestions);
  }
  /** Open cards Claude is blocked on that a chat message can answer instead. */
  private _replyableQuestionIds = new Set<string>();
  /** rm commands already sent back for a rewrite. A repeat of one gets a card. */
  private _rmRewriteRefusals = new Set<string>();
  /** The chat message that answered each of those cards, until its wait returns. */
  private _questionReplies = new Map<string, string>();
  /** Set before the first turn; stored on the record that turn creates. */
  sessionLifetime: SessionLifetime | undefined;
  private abortController: AbortController | null = null;
  /** Set when SocketAgent itself stopped the run, so backend-initiated tool
   *  cancellations can be told apart from ones the user actually asked for. */
  private _stopRequested = false;
  /** Tool cancellations seen in the current run that nobody asked for. */
  private _unexpectedCancellations = 0;
  /** Throttle clock for live thinking-token progress. */
  private _lastThinkingTokensSentAt = 0;
  private activeQuery: ReturnType<typeof query> | null = null;
  private activeInputQueue: ClaudeInputQueue | null = null;
  /** User-authored "next" messages waiting for a non-cancelling SDK boundary. */
  private _pendingBoundaryContext: ClaudePendingContext[] = [];
  /** Fires when the SDK claims a queued turn is coming but never sends it,
   *  which otherwise leaves _isRunning stuck true forever. See
   *  _recoverFromStaleContinuation. */
  private _staleContinuationTimer: NodeJS.Timeout | null = null;
  /** Set by the watchdog so the finally block can restart the turn with the
   *  message(s) that were waiting when the SDK stream got stuck. */
  private _pendingStaleRecovery: { prompt: string; messageId?: string } | null = null;
  /** True while the current run was started by the harness itself (a
   *  background task or subagent finishing) rather than by a prompt. */
  private _selfStartedRun = false;
  private warmIdleTimer: NodeJS.Timeout | null = null;
  private pendingTurns: PendingTurn[] = [];
  private _isRunning = false;
  private _isWarmIdle = false;
  private _runStartedAt: string | null = null;
  private _ttsEnabled = false;
  private _ttsEngine: "system" | "kokoro_server" | "kokoro_device" = "system";
  private _kokoroVoice: string = "af_heart";
  private _kokoroSpeed: number = 1.0;
  private _effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' = 'high';
  private _thinking: { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' } = { type: 'adaptive' };
  private _disallowedTools: string[] = [];
  private _additionalDirectories: string[] = [];
  private _appendSystemPrompt: string = '';
  private _systemPromptOverride: string | undefined;
  private _pendingTransferContext: string | null = null;
  private _autoCompactEnabled = true;
  private _autoCompactWindow: number | undefined;
  private _autoCompactWindowOverride: number | undefined;
  /** SocketAgent's own tool calls, which can move to the background mid-call. */
  private readonly appToolCalls = new AppToolCalls({
    sessionId: () => this.sessionId || "",
    send: (message) => this.send(message),
    appendHistory: (entry) => { if (this.sessionId) appendHistory(this.sessionId, entry); },
    changed: () => { this._sendBackgroundTasks(); this.onActivity?.(); },
  });
  /** Tool calls the main agent is waiting on. A subagent's calls are not in here. */
  private _foregroundToolIds: Set<string> = new Set();
  private _suppressedToolResultIds: Set<string> = new Set();  // toolUseIds whose results should be hidden from client
  private _taskIdToToolUseId: Map<string, string> = new Map();  // agentId → toolUseId mapping
  private _sdkTaskIds: Set<string> = new Set();
  private _sdkBackgroundTasks: Map<string, ClaudeSdkBackgroundTask> = new Map();
  private _workflowRuns: Map<string, ClaudeWorkflowRun> = new Map();
  private _taskStatePersistedAt: Map<string, number> = new Map();
  private _monitoredTasks: Map<string, MonitorState> = new Map();
  private _taskOutputFiles: Map<string, string> = new Map();  // taskId → outputFile path
  private _activeSubagents: Map<string, ClaudeSubagentState> = new Map();
  private _activeBashStream: { interval: NodeJS.Timeout; filePath: string; lastSize: number } | null = null;
  // Bash tool calls whose command the PreToolUse hook gave an extra tee before a filter.
  private readonly _filteredBashToolUseIds = new Set<string>();
  private _bgBashWatchers: Map<string, { interval: NodeJS.Timeout; filePath: string; lastSize: number }> = new Map();
  private _activeToolUseId: string | null = null;  // currently-executing tool call
  private _activeToolName: string | null = null;
  private _readToolPaths: Map<string, string> = new Map();  // toolUseId → file_path for Read tool calls
  private _toolParentIds: Map<string, string> = new Map();  // toolUseId → owning subagent toolUseId
  private _isCompacting = false;  // whether context compaction is in progress
  private _compactStartedAt: string | null = null;
  public _delegationSupervisorSessionId?: string;
  /** A new child's parent board project, used until the child has a session ID. */
  public projectBoardHint: string | null = null;
  /** Digest of the board block this chat last received, kept in memory while it has no session ID. */
  private _boardDigest: string | null = null;
  private _boardDigestUnsaved = false;
  /** Which optional tools the running SDK process was started with. */
  private _queryToolset: ChatToolset | null = null;
  private _permissionMode: PermissionMode | null = null;  // the SDK's mode (e.g., "plan")
  // Super yolo: the SDK runs in bypassPermissions and every escalation that
  // still reaches canUseTool (Claude Code's own safety checks, explicit ask
  // rules) is allowed without a card. Survives a plan excursion.
  private _superYolo = false;
  private _authErrorSent = false;  // suppress duplicate exit-code error after auth failure
  /** Shows one card with the cause when this computer cannot reach the provider. */
  readonly connectionFailures = new ConnectionFailureReporter("claude", (message) => {
    const card: ErrorServerMessage = { type: "error", message, retryable: true, sessionId: this.sessionId || undefined };
    this.connectionChecked.add(card);
    this.send(card);
  });
  /** Error messages the connection check has already seen, so `send` passes them through. */
  private readonly connectionChecked = new WeakSet<ErrorServerMessage>();
  private _authRequest: ClaudeAuthRequest | null = null;
  private _lastContextWindow = 0;  // last known context window size from modelUsage
  private _sessionModel: string | null = null;  // model reported by SessionStart hook
  private _requestedModel: string | null = null;
  // Models of the assistant messages in the current turn, for the old-model warning.
  private _turnModels = new Set<string>();
  // Set when a refusal fallback swapped the session model; the next prompt restores it.
  private _modelBeforeFallback: string | null = null;
  private _streamingText = new Map<string, { content: string; parentToolUseId?: string; uuid?: string; startedAtMs?: number }>();
  private _streamingThinking = new Map<string, { content: string; parentToolUseId?: string; uuid?: string; startedAtMs?: number }>();
  private _thinkingProgress: { startedAtMs: number; estimatedTokens: number; uuid?: string } | null = null;
  private _turnCorrelation: ClaudeTurnCorrelation = {};
  private _terminalSlashCommands = new Set<string>();
  private _streamIdentity = new ClaudeStreamIdentity();
  private _querySettingsDirty = false;
  private _queryConsumer: Promise<void> | null = null;
  /** Waiting for the old Claude process to exit so the next prompt gets a fresh one. */
  private _replacingProcess = false;
  /** An idle process was told to exit and has not yet, which takes about two seconds. It takes no prompts. */
  private _idleProcessClosing = false;
  private _lastPreview: string = "";
  private _lastSessionInit: ServerMessage | null = null;
  private _lastSupportedModels: SupportedModelsServerMessage | null = null;
  private _lastSupportedCommands: ServerMessage | null = null;
  private _lastSupportedAgents: ServerMessage | null = null;
  private clientSockets = new Set<ClientTransport>();
  private sessionEventDelivery = new SessionEventDelivery<ServerMessage>((message) => {
    this.dispatchToClients(message);
  });
  private streamSnapshots = new LatestSnapshotDispatcher<ServerMessage>((message) => {
    this.sendImmediately(message);
  });
  public onActivity?: () => void;
  public onBeforeRun?: (resumeSessionId?: string) => void;
  public onClose?: () => void;
  public onSessionIdChanged?: (previousSessionId: string, nextSessionId: string) => void;
  public onMonitorOutput?: (text: string) => void;
  /** Fires when the harness starts or ends a turn nobody prompted for. */
  public onHarnessRunStateChanged?: (running: boolean) => void;
  public onAgentSessionRequest?: AgentSessionToolExecutor;
  /** Called for each question card this session sends, permission prompts included. */
  /** Called as a card is sent. "silent" keeps this card off the phone's notifications. */
  public onQuestionAsked?: (question: QuestionServerMessage) => QuestionNotice;
  public onComputersRequest?: ComputersToolExecutor;
  // When set, this fresh session replaces an old cleared session — remap the ID in the store
  public replacesSessionId?: string;
  public _resumeSessionId?: string;
  // Queue for injecting user messages mid-conversation

  constructor(
    private ws: ClientTransport,
    private cwd: string,
    private plugins: SocketAgentPlugin[] = []
  ) {
    this.attachWebSocket(ws);
  }

  setTtsEnabled(enabled: boolean): void {
    this._ttsEnabled = enabled;
    console.log(`TTS ${enabled ? 'enabled' : 'disabled'} for session ${this.sessionId || '(pending)'}`);
  }

  get ttsEnabled(): boolean {
    return this._ttsEnabled;
  }

  setTtsEngine(engine: "system" | "kokoro_server" | "kokoro_device"): void {
    this._ttsEngine = engine;
    console.log(`TTS engine set to ${engine} for session ${this.sessionId || '(pending)'}`);
  }

  get ttsEngine(): string {
    return this._ttsEngine;
  }

  setKokoroVoice(voice: string): void {
    this._kokoroVoice = voice;
  }

  setKokoroSpeed(speed: number): void {
    this._kokoroSpeed = speed;
  }

  setEffort(effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'): void {
    if (this._effort !== effort) this._deferQuerySettings();
    this._effort = effort;
    this.persistAgentSettings({ effort });
    console.log(`Effort set to ${effort} for session ${this.sessionId || '(pending)'}`);
  }

  get effort(): string {
    return this._effort;
  }

  setThinking(thinking: typeof ClaudeSession.prototype._thinking): void {
    if (JSON.stringify(this._thinking) !== JSON.stringify(thinking)) this._deferQuerySettings();
    this._thinking = thinking;
    this.persistAgentSettings({ thinking });
    console.log(`Thinking set to ${JSON.stringify(thinking)} for session ${this.sessionId || '(pending)'}`);
  }

  get thinking() {
    return this._thinking;
  }

  setDisallowedTools(tools: string[]): void {
    if (JSON.stringify(this._disallowedTools) !== JSON.stringify(tools)) this._deferQuerySettings();
    this._disallowedTools = [...tools];
    this.persistAgentSettings({ disallowedTools: this._disallowedTools });
    console.log(`Disallowed tools set to [${tools.join(', ')}] for session ${this.sessionId || '(pending)'}`);
  }

  setAdditionalDirectories(directories: string[]): void {
    if (JSON.stringify(this._additionalDirectories) !== JSON.stringify(directories)) this._deferQuerySettings();
    this._additionalDirectories = [...directories];
    this.persistAgentSettings({ additionalDirectories: this._additionalDirectories });
  }

  setAppendSystemPrompt(text: string, options: { inherited?: boolean; clearOverride?: boolean } = {}): void {
    if (this._appendSystemPrompt !== text) this._deferQuerySettings();
    this._appendSystemPrompt = text;
    if (options.clearOverride) {
      this._systemPromptOverride = undefined;
      this.persistAgentSettings({ systemPrompt: undefined });
    } else if (!options.inherited) {
      this._systemPromptOverride = text;
      this.persistAgentSettings({ systemPrompt: text });
    }
    console.log(`Append system prompt set (${text.length} chars) for session ${this.sessionId || '(pending)'}`);
  }

  setPendingTransferContext(context: string): void {
    this._pendingTransferContext = context.trim() || null;
  }

  setClaudeAutoCompact(enabled: boolean): void {
    this._autoCompactEnabled = enabled;
    this.persistAgentSettings({ claudeAutoCompact: enabled });
    if (this.activeQuery) {
      void this.activeQuery
        .applyFlagSettings({ autoCompactEnabled: enabled })
        .catch((err: unknown) => {
          console.warn(
            `Failed to apply Claude auto-compact setting live: ${claudeErrorMessage(err)}`,
          );
        });
    }
    console.log(`Claude auto-compact ${enabled ? 'enabled' : 'disabled'} for session ${this.sessionId || '(pending)'}`);
  }

  setClaudeAutoCompactWindow(
    window: number | null | undefined,
    options: { inherited?: boolean; clearOverride?: boolean } = {},
  ): void {
    const normalized = window == null ? undefined : window;
    this._autoCompactWindow = normalized;
    if (options.clearOverride) {
      this._autoCompactWindowOverride = undefined;
      this.persistAgentSettings({ claudeAutoCompactWindow: undefined });
    } else if (!options.inherited) {
      this._autoCompactWindowOverride = normalized;
      this.persistAgentSettings({ claudeAutoCompactWindow: normalized });
    }
    if (this.activeQuery) {
      void this.activeQuery
        .applyFlagSettings({ autoCompactWindow: normalized ?? null })
        .catch((err: unknown) => {
          console.warn(
            `Failed to apply Claude auto-compact window live: ${claudeErrorMessage(err)}`,
          );
        });
    }
    console.log(
      `Claude auto-compact window set to ${normalized ?? "SDK default"}`
      + `${options.inherited || options.clearOverride ? " (inherited)" : " (session override)"}`
      + ` for session ${this.sessionId || "(pending)"}`,
    );
  }

  get claudeAutoCompactWindowOverride(): number | undefined {
    return this._autoCompactWindowOverride;
  }

  private claudeFlagSettings(): Settings {
    return {
      autoCompactEnabled: this._autoCompactEnabled,
      ...(this._autoCompactWindow !== undefined
        ? { autoCompactWindow: this._autoCompactWindow }
        : {}),
    };
  }

  private _resumeSessionAt?: string;

  /** Set a message UUID to resume the conversation at (truncates conversation after this point) */
  setResumeSessionAt(uuid: string): void {
    this._resumeSessionAt = uuid;
    console.log(`Resume-at set to ${uuid}`);
  }

  private _stoppedTasks: Set<string> = new Set();  // prevent duplicate stop notifications

  /**
   * Moves the foreground Bash command, subagent or SocketAgent tool that
   * [toolUseId] started to the background. Its tool call returns at once and
   * the turn continues; the agent hears again when it settles. False when
   * nothing matches, usually because it already finished.
   */
  async backgroundTask(toolUseId: string): Promise<boolean> {
    // The result of a moved SocketAgent call goes to the main agent, so a subagent's own calls stay put.
    if (!this._toolParentIds.has(toolUseId) && this.appToolCalls.background(toolUseId)) return true;
    if (!this.activeQuery) return false;
    return this.activeQuery.backgroundTasks(toolUseId);
  }

  /** Drops the running [tool] call, so the agent carries on without it. */
  async interruptTool(tool: string): Promise<void> {
    await this.injectMessage(interruptedToolMessage(tool), "now");
  }

  /**
   * Claude reads a queued message only once every running tool returns. While
   * the message [uuid] waits, this moves each tool that was already running at
   * the last check to the background, so quick ones still finish normally.
   */
  private _makeWayForMessage(uuid: string, seen = new Set(this._foregroundToolIds)): void {
    setTimeout(() => {
      if (!this._pendingBoundaryContext.some((entry) => entry.uuid === uuid)) return;
      for (const toolUseId of this._foregroundToolIds) {
        if (!seen.has(toolUseId)) continue;
        this.backgroundTask(toolUseId).catch((error: unknown) => {
          console.warn(`[Inject] Could not move ${toolUseId} to the background: ${claudeErrorMessage(error)}`);
        });
      }
      this._makeWayForMessage(uuid);
    }, MAKE_WAY_MS).unref();
  }

  async stopTask(taskId: string): Promise<void> {
    // Deduplicate — only process the first stop request per task
    if (this.appToolCalls.stop(taskId)) return;
    if (this._stoppedTasks.has(taskId)) {
      console.log(`[StopTask] Already stopped ${taskId}, ignoring`);
      return;
    }
    this._stoppedTasks.add(taskId);
    console.log(`[StopTask] Processing stop for ${taskId}, activeQuery=${!!this.activeQuery}`);

    if (!this.activeQuery) {
      console.log(`[StopTask] No active query for task ${taskId} — task likely already finished`);
      return;
    }
    // The app sends toolUseId, but the SDK needs the agentId
    let sdkTaskId = taskId;
    for (const [agentId, toolUseId] of this._taskIdToToolUseId.entries()) {
      if (toolUseId === taskId) {
        sdkTaskId = agentId;
        break;
      }
    }
    console.log(`[StopTask] Calling SDK stopTask(${sdkTaskId})`);
    // Fire and forget — don't await, the SDK will handle it async
    this.activeQuery.stopTask(sdkTaskId).then(() => {
      console.log(`[StopTask] SDK stopped task ${sdkTaskId}`);
    }).catch((e: unknown) => {
      console.error(`[StopTask] SDK error stopping ${sdkTaskId}: ${e}`);
    });
  }

  private _startBashWatcher(filePath: string): void {
    this._stopBashWatcher();  // clean up any previous watcher
    console.log(`[BashWatcher] Starting on ${filePath}`);
    const state: NonNullable<ClaudeSession["_activeBashStream"]> = { filePath, lastSize: 0, interval: setInterval(() => {
      try {
        if (!fs.existsSync(filePath)) return;
        const stat = fs.statSync(filePath);
        if (stat.size > state.lastSize) {
          const fd = fs.openSync(filePath, "r");
          const buf = Buffer.alloc(stat.size - state.lastSize);
          fs.readSync(fd, buf, 0, buf.length, state.lastSize);
          fs.closeSync(fd);
          state.lastSize = stat.size;
          const content = buf.toString("utf8");
          this.send({
            type: "tool_stderr",
            content,
            sessionId: this.sessionId || "",
          });
        }
      } catch {}
    }, 500) };
    this._activeBashStream = state;
  }

  /**
   * Stores a finished Bash command's full output when the agent saw less of
   * it: the command filtered its own output, or the result came back
   * truncated. Returns the stored size.
   */
  private _keepBashFullOutput(toolUseId: string, shown: string): number | undefined {
    const filtered = this._filteredBashToolUseIds.delete(toolUseId);
    if (!this.sessionId) return undefined;
    const capturePath = bashCapturePath(toolUseId);
    try {
      if (!filtered && fs.statSync(capturePath).size <= Buffer.byteLength(shown, "utf8") + 1024) return undefined;
      return saveFullOutput(this.sessionId, toolUseId, capturePath, shown) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private _stopBashWatcher(): void {
    if (this._activeBashStream) {
      clearInterval(this._activeBashStream.interval);
      this._activeBashStream = null;
    }
  }

  /** Independent watcher for backgrounded bash tasks — survives when next tool starts */
  private _startBgBashWatcher(taskId: string, toolUseId: string, filePath: string): void {
    this._stopBgBashWatcher(taskId);
    console.log(`[BgBashWatcher] Starting for ${taskId} (toolUseId=${toolUseId}) on ${filePath}`);
    const state: NonNullable<ClaudeSession["_activeBashStream"]> = { filePath, lastSize: 0, interval: setInterval(() => {
      try {
        if (!fs.existsSync(filePath)) return;
        const stat = fs.statSync(filePath);
        if (stat.size > state.lastSize) {
          const fd = fs.openSync(filePath, "r");
          const buf = Buffer.alloc(stat.size - state.lastSize);
          fs.readSync(fd, buf, 0, buf.length, state.lastSize);
          fs.closeSync(fd);
          state.lastSize = stat.size;
          const content = buf.toString("utf8");
          this.send({
            type: "tool_stderr",
            toolUseId,
            content,
            sessionId: this.sessionId || "",
          });
        }
      } catch {}
    }, 1000) };
    this._bgBashWatchers.set(taskId, state);
  }

  private _stopBgBashWatcher(taskId: string): void {
    const watcher = this._bgBashWatchers.get(taskId);
    if (watcher) {
      clearInterval(watcher.interval);
      this._bgBashWatchers.delete(taskId);
    }
  }

  // ── Monitor output tailing ──

  private _startMonitorReader(taskId: string): void {
    const state = this._monitoredTasks.get(taskId);
    if (!state) return;
    this._stopMonitorReader(taskId);  // clean up any previous reader

    console.log(`[Monitor] Starting reader for ${taskId} on ${state.outputFile}`);
    state.readerInterval = setInterval(() => {
      try {
        if (!fs.existsSync(state.outputFile)) return;
        const stat = fs.statSync(state.outputFile);
        if (stat.size > state.lastSize) {
          const fd = fs.openSync(state.outputFile, "r");
          const buf = Buffer.alloc(stat.size - state.lastSize);
          fs.readSync(fd, buf, 0, buf.length, state.lastSize);
          fs.closeSync(fd);
          state.lastSize = stat.size;
          const newContent = buf.toString("utf8");
          const lines = newContent.split("\n").filter(l => l.length > 0);
          if (lines.length > 0) {
            const lineContent = lines.join("\n");
            // Persist one cumulative, revisioned card snapshot so a retry or
            // reconnect can replace state instead of duplicating chunks.
            let positioned: ReturnType<typeof appendHistory> | undefined;
            if (this.sessionId) {
              positioned = appendHistory(this.sessionId, {
                role: "monitor",
                content: fs.readFileSync(state.outputFile, "utf8"),
                taskId,
                description: state.description,
                toolInput: { snapshot: true },
                timestamp: new Date().toISOString(),
              });
            }
            this.send({
              type: "monitor_output",
              taskId,
              content: lineContent,
              snapshotContent: positioned?.content || fs.readFileSync(state.outputFile, "utf8"),
              description: state.description,
              snapshot: true,
              sessionId: this.sessionId || "",
              ...(positioned ? {
                entryId: positioned.entryId,
                sessionSeq: positioned.sessionSeq,
                revision: positioned.revision,
              } : {}),
            });
            // Accumulate for Claude injection (5s debounce)
            state.outputBuffer.push(...lines);
            if (state.debounceTimer) clearTimeout(state.debounceTimer);
            state.debounceTimer = setTimeout(() => {
              this._flushMonitorBuffer(taskId);
            }, 5000);
          }
        }
      } catch {}
    }, 500);
  }

  private _stopMonitorReader(taskId: string): void {
    const state = this._monitoredTasks.get(taskId);
    if (!state) return;
    if (state.readerInterval) {
      clearInterval(state.readerInterval);
      state.readerInterval = null;
    }
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
  }

  private _flushMonitorBuffer(taskId: string): void {
    const state = this._monitoredTasks.get(taskId);
    if (!state || state.outputBuffer.length === 0) return;

    const content = state.outputBuffer.join("\n");
    state.outputBuffer = [];
    state.debounceTimer = null;

    const text = `[Monitor: "${state.description}" (${taskId})]\n${content}`;
    console.log(`[Monitor] Flushing ${content.length} chars for ${taskId}`);

    // Inject to Claude or start new query (app already gets live output from reader)
    if (this._isRunning && this.activeQuery) {
      this.injectMessage(text, 'next').catch((e: unknown) => {
        console.error(`[Monitor] Inject error: ${e}`);
      });
    } else if (this.onMonitorOutput) {
      this.onMonitorOutput(text);
    }
  }

  private _cleanupMonitor(taskId: string, flush = false): void {
    const state = this._monitoredTasks.get(taskId);
    if (!state) return;

    console.log(`[Monitor] Cleaning up ${taskId} (flush=${flush})`);
    this._stopMonitorReader(taskId);

    if (flush && state.outputBuffer.length > 0) {
      this._flushMonitorBuffer(taskId);
    }

    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer);
      state.timeoutTimer = null;
    }

    // Kill Monitor-spawned processes
    if (state.process) {
      try {
        if (state.process.pid) {
          process.kill(-state.process.pid, "SIGTERM");
          // Force kill after 5s if still alive
          setTimeout(() => {
            try { if (state.process?.pid) process.kill(-state.process.pid, "SIGKILL"); } catch {}
          }, 5000);
        }
      } catch {}
    }

    this._monitoredTasks.delete(taskId);

    // Notify app
    this.send({
      type: "monitor_started",
      taskId,
      description: state.description,
      monitoring: false,
      sessionId: this.sessionId || "",
    });
  }

  private _cleanupAllMonitors(): void {
    for (const taskId of Array.from(this._monitoredTasks.keys())) {
      this._cleanupMonitor(taskId, false);
    }
  }

  private async _hardCleanupAllMonitors(): Promise<void> {
    const owned = [...this._monitoredTasks.entries()];
    for (const [taskId, state] of owned) {
      this._stopMonitorReader(taskId);
      if (state.timeoutTimer) {
        clearTimeout(state.timeoutTimer);
        state.timeoutTimer = null;
      }
    }
    await Promise.all(owned.map(([, state]) => {
      const child = state.process;
      if (!child) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
      if (!child.pid || child.exitCode !== null) {
        resolve();
        return;
      }
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        clearTimeout(abandonTimer);
        if (error) reject(error);
        else resolve();
      };
      const killTree = (force: boolean) => {
        if (!child.pid) return;
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/pid", String(child.pid), "/t", ...(force ? ["/f"] : [])], {
            stdio: "ignore",
            windowsHide: true,
          });
          return;
        }
        try {
          process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
        } catch {
          try { child.kill(force ? "SIGKILL" : "SIGTERM"); } catch {}
        }
      };
      const forceTimer = setTimeout(() => killTree(true), 750);
      const abandonTimer = setTimeout(() => finish(
        new Error(`Monitor process tree ${child.pid} did not exit after SIGKILL`),
      ), 2_000);
      child.once("exit", () => finish());
      killTree(false);
      });
    }));
    for (const [taskId, state] of owned) {
      if (this._monitoredTasks.get(taskId) !== state) continue;
      this._monitoredTasks.delete(taskId);
      this.send({
        type: "monitor_started",
        taskId,
        description: state.description,
        monitoring: false,
        sessionId: this.sessionId || "",
      });
    }
  }

  public stopMonitoring(taskId: string): void {
    if (stopAppMonitor(taskId, true, true)) return;
    this._cleanupMonitor(taskId, true);
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  get isRunning(): boolean {
    // A prompt waiting for the old process to exit is a run that is starting.
    return this._isRunning || this._replacingProcess;
  }

  getDelegatedLiveActivity(): DelegatedAgentLiveActivity {
    const assistantText = [...this._streamingText.entries()]
      .slice(-5)
      .map(([streamId, stream]) => ({
        stream_id: streamId,
        content: stream.content.slice(-6_000),
        ...(stream.parentToolUseId
          ? { parent_tool_use_id: stream.parentToolUseId }
          : {}),
      }));
    const activeTools =
      this._activeToolUseId && this._activeToolName
        ? [
            {
              tool_use_id: this._activeToolUseId,
              tool: this._activeToolName,
              ...(this._toolParentIds.get(this._activeToolUseId)
                ? {
                    parent_tool_use_id: this._toolParentIds.get(
                      this._activeToolUseId,
                    ),
                  }
                : {}),
            },
          ]
        : [];
    const reasoningInProgress =
      this._streamingThinking.size > 0 || this._thinkingProgress !== null;
    return {
      running: this.isBusy,
      ...(assistantText.length > 0 ? { assistant_text: assistantText } : {}),
      ...(activeTools.length > 0 ? { active_tools: activeTools } : {}),
      ...(reasoningInProgress
        ? {
            reasoning: {
              in_progress: true,
              ...(this._thinkingProgress?.estimatedTokens
                ? {
                    estimated_tokens:
                      this._thinkingProgress.estimatedTokens,
                  }
                : {}),
            },
          }
        : {}),
    };
  }

  get isWarmIdle(): boolean {
    return this._isWarmIdle;
  }

  get hasLiveBackend(): boolean {
    return this.activeQuery !== null;
  }

  get isAwaitingAuthentication(): boolean {
    return this._authRequest !== null;
  }

  /** Context usage plus the signed-in account, for the app's usage dialog. */
  async getContextUsage() {
    const query = this.activeQuery;
    if (!query) return undefined;
    const [usage, account] = await Promise.all([
      query.getContextUsage(),
      query.accountInfo().catch(() => undefined),
    ]);
    return account ? { ...usage, account } : usage;
  }

  private _hasClaudeBackgroundWork(): boolean {
    return this._sdkBackgroundTasks.size > 0
      || Array.from(this._activeSubagents.values()).some(
        (task) => task.isBackgrounded && (task.status === "pending" || task.status === "running" || task.status === "paused"),
      );
  }

  get isBusy(): boolean {
    return this._isRunning || this._isCompacting || this._replacingProcess || this._hasClaudeBackgroundWork()
      || this.appToolCalls.backgroundCount > 0;
  }

  get isCompacting(): boolean {
    return this._isCompacting;
  }

  get activeStartedAt(): string | null {
    if (this._isCompacting) return this._compactStartedAt || this._runStartedAt;
    if (this._isRunning) return this._runStartedAt;
    if (this._hasClaudeBackgroundWork()) {
      const starts = Array.from(this._activeSubagents.values())
        .filter((task) => task.isBackgrounded)
        .map((task) => task.startedAt)
        .sort();
      return starts[0] || this._runStartedAt;
    }
    return null;
  }

  /**
   * The structured /usage data: plan rate-limit windows and session totals.
   *
   * Null when the SDK is too old to offer it or the session has no live query.
   * `rate_limits_available` is false for API-key, Bedrock and Vertex sessions,
   * where plan limits do not apply.
   */
  /** Plan usage from the running query, or null when no query is running. */
  async getPlanUsage() {
    const activeQuery = this.activeQuery;
    const getUsage = activeQuery?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof getUsage !== "function") return null;
    const usage = await getUsage.call(activeQuery, { skipBehaviors: true });
    rememberClaudePlanUsage(usage);
    return usage;
  }

  private _refreshPlanRateLimits(): void {
    const activeQuery = this.activeQuery;
    const getUsage =
      activeQuery?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof getUsage !== "function") return;
    // skipBehaviors drops the scan of every transcript touched in the last
    // seven days, which this runs per turn and needs none of: the meter reads
    // two percentages. That scan is 4,000 files and ~100 MB on a busy machine.
    Promise.resolve(getUsage.call(activeQuery, { skipBehaviors: true }))
      .then((usage) => {
        rememberClaudePlanUsage(usage);
        for (const event of buildClaudeUsageRateLimitEvents(
          usage,
          this.sessionId || "",
        )) {
          recordRateLimitEvent(event);
          this.send(event);
        }
      })
      .catch(() => {
        // Usage limits are optional for API/provider sessions and older SDKs.
      });
  }

  /**
   * The mode the app sees. Super yolo runs the SDK in bypassPermissions and
   * answers every escalation itself, so it is "superYolo" only while the SDK
   * mode is still bypassPermissions; a plan excursion shows as "plan".
   */
  get permissionMode(): string | null {
    return this._superYolo && this._permissionMode === "bypassPermissions" ? "superYolo" : this._permissionMode;
  }

  private _clearWarmIdleTimer(): void {
    if (this.warmIdleTimer) {
      clearTimeout(this.warmIdleTimer);
      this.warmIdleTimer = null;
    }
  }

  private _resolvePendingTurn(): void {
    const pending = this.pendingTurns.shift();
    pending?.resolve();
  }

  private _rejectPendingTurns(err: Error): void {
    while (this.pendingTurns.length > 0) {
      const pending = this.pendingTurns.shift();
      pending?.reject(err);
    }
  }

  private _trackPendingTurn(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pendingTurns.push({ resolve, reject });
    });
  }

  private _createUserMessage(
    text: string,
    sessionId: string,
    uuid: string,
    priority?: "now" | "next" | "later",
    shouldQuery?: boolean,
  ): ClaudeQueuedUserMessage {
    return {
      type: "user",
      uuid: claudeMessageUuid(uuid),
      session_id: sessionId,
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      origin: { kind: "human" },
      ...(priority ? { priority } : {}),
      ...(shouldQuery === undefined ? {} : { shouldQuery }),
    };
  }

  private _takePendingBoundaryContext(): ClaudePendingContext[] {
    if (this._pendingBoundaryContext.length === 0) return [];
    return this._pendingBoundaryContext.splice(0);
  }

  /**
   * The SDK reported a queued turn after a result event but never sent it,
   * so the stream has been sitting idle with _isRunning stuck true. Close
   * the stuck stream so the query loop's finally block can tear it down;
   * anything the user sent in the meantime gets carried forward as a fresh
   * follow-up turn once teardown finishes (see the finally block below).
   */
  private _recoverFromStaleContinuation(): void {
    this._staleContinuationTimer = null;
    if (!this._isRunning || !this.activeQuery) return;
    console.warn(
      `[Watchdog] SDK claimed a queued turn but sent nothing for `
      + `${CLAUDE_STALE_CONTINUATION_TIMEOUT_MS / 1000}s; recovering session ${this.sessionId || this._resumeSessionId || "(pending)"}`,
    );
    const stuck = this._takePendingBoundaryContext();
    if (stuck.length > 0) {
      this._pendingStaleRecovery = {
        prompt: stuck.map((entry) => entry.text).join("\n\n"),
        messageId: stuck[0].uuid,
      };
    }
    // A graceful between-turns interrupt (not the forceful close() used by
    // abort()) so the query loop's finally block runs without surfacing a
    // scary error, and the session stays reusable for the follow-up turn.
    void this.activeQuery.interrupt().catch(() => {});
  }

  private _enterWarmIdle(): void {
    if (!this.activeQuery || !this.activeInputQueue || CLAUDE_WARM_IDLE_TIMEOUT_MS <= 0) return;
    // A root turn can finish while background subagents are still running.
    // Keep the SDK process alive until its authoritative live-task snapshot is
    // empty; closing the warm stream here would terminate those agents.
    if (this._hasClaudeBackgroundWork()) {
      this._isWarmIdle = false;
      this._clearWarmIdleTimer();
      console.log(`[WarmIdle] Deferred while ${this.activeBackgroundTasks.size} Claude background task(s) remain`);
      return;
    }
    this._isRunning = false;
    this._isWarmIdle = true;
    this._clearWarmIdleTimer();
    const sid = this.sessionId || "";
    this.warmIdleTimer = setTimeout(() => {
      if (!this._isWarmIdle) return;
      console.log(`[WarmIdle] Closing Claude SDK stream for ${sid || "(unknown)"} after ${CLAUDE_WARM_IDLE_TIMEOUT_MS}ms idle`);
      this.closeWarmIdle();
    }, CLAUDE_WARM_IDLE_TIMEOUT_MS);
    this.warmIdleTimer.unref?.();
    console.log(`[WarmIdle] Keeping Claude SDK stream open for ${sid || "(pending)"} (${CLAUDE_WARM_IDLE_TIMEOUT_MS}ms timeout)`);
  }

  private _leaveWarmIdle(): void {
    this._clearWarmIdleTimer();
    this._isWarmIdle = false;
  }

  private _retractClaudeMessages(rawUuids: unknown): void {
    if (!Array.isArray(rawUuids)) return;
    const uuids = [...new Set(unknownArray(rawUuids).map((uuid) => String(uuid || "").trim()).filter(Boolean))];
    if (uuids.length === 0) return;
    const retracted = new Set(uuids);
    for (const [streamId, stream] of this._streamingText) {
      if (stream.uuid && retracted.has(stream.uuid)) this._streamingText.delete(streamId);
    }
    for (const [streamId, stream] of this._streamingThinking) {
      if (stream.uuid && retracted.has(stream.uuid)) this._streamingThinking.delete(streamId);
    }
    const sessionId = this.sessionId || "";
    if (sessionId) {
      try {
        removeHistoryEntriesByUuids(sessionId, uuids);
      } catch (error) {
        console.error(`[SDK] Failed to retract superseded history: ${String(error)}`);
      }
      this.send({ type: "history_retracted", sessionId, uuids });
    }
  }

  /**
   * Stores the record for a conversation this stream started, titled from its
   * first prompt. A pooled stream reports init again on later turns, and by
   * then the record holds the user's rename, run stats, and settings, so only
   * the first init creates it.
   */
  private _createSessionRecord(sessionId: string, firstPrompt: string): void {
    if (getSession(sessionId)) return;
    const now = new Date().toISOString();
    saveSession({
      id: sessionId,
      title: promptTitle(firstPrompt),
      cwd: this.cwd,
      createdAt: now,
      lastActive: now,
      messagePreview: "",
      backend: "claude",
      ...(this.sessionLifetime === "fleeting" ? { lifetime: "fleeting" as const } : {}),
      agentSettings: this.getAgentSettings(),
    });
  }

  private _handleClaudeConversationReset(message: unknown): void {
    if (!isRecord(message)) return;
    const previousSessionId = this.sessionId || String(message?.session_id || "");
    const nextSessionId = String(message?.new_conversation_id || "").trim();
    if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId) return;
    const previous = getSession(previousSessionId);
    remapSession(previousSessionId, nextSessionId);
    remapSessionMemory(previousSessionId, nextSessionId);
    this.sessionId = nextSessionId;
    this._resumeSessionId = nextSessionId;
    this._streamIdentity.clear();
    this._streamingText.clear();
    this._streamingThinking.clear();
    this._thinkingProgress = null;
    this.onSessionIdChanged?.(previousSessionId, nextSessionId);
    this.send({
      type: "session_created",
      sessionId: nextSessionId,
      replacesSessionId: previousSessionId,
      cwd: previous?.cwd || this.cwd,
      title: previous?.title,
      backend: "claude",
    });
  }

  get sessionModel(): string | null {
    return this._sessionModel;
  }

  /** Active background task IDs (agentId → toolUseId) */
  get activeBackgroundTasks(): Map<string, string> {
    const active = new Map<string, string>();
    for (const [taskId, toolUseId] of this._taskIdToToolUseId) {
      if (!this._sdkTaskIds.has(taskId) || this._sdkBackgroundTasks.has(taskId)) {
        active.set(taskId, toolUseId);
      }
    }
    for (const taskId of this._sdkBackgroundTasks.keys()) {
      if (!active.has(taskId)) {
        active.set(taskId, this._taskIdToToolUseId.get(taskId) || taskId);
      }
    }
    for (const task of this._activeSubagents.values()) {
      if (!task.isBackgrounded) continue;
      const taskId = task.agentId || task.toolUseId;
      if (!active.has(taskId)) active.set(taskId, task.toolUseId);
    }
    for (const task of this.appToolCalls.backgroundTasks) active.set(task.taskId, task.toolUseId);
    return active;
  }

  /** Active subagent tasks with metadata */
  getActiveSubagents(): ActiveSubagentsServerMessage["tasks"] {
    return Array.from(this._activeSubagents.entries()).map(([toolUseId, info]) => ({
      agentId: info.agentId || toolUseId,
      toolUseId: info.toolUseId,
      description: info.description,
      subagentType: info.subagentType,
      startedAt: info.startedAt,
      status: info.status === "stopped" ? "interrupted"
        : info.status === "failed" ? "errored"
        : info.status === "paused" ? "pending"
        : info.status === "completed" ? "completed"
        : "running",
      isBackgrounded: info.isBackgrounded,
      ...(info.prompt ? { prompt: info.prompt } : {}),
      ...(info.resolvedModel ? { model: info.resolvedModel } : {}),
      ...(info.progressSummary ? { progressSummary: info.progressSummary } : {}),
      ...(info.lastToolName ? { lastToolName: info.lastToolName } : {}),
      ...(info.usage ? { usage: info.usage } : {}),
      ...(info.parentToolUseId ? { parentToolUseId: info.parentToolUseId } : {}),
    }));
  }

  /** Claude's own subagents at work, for the session list. */
  runningSubagents(): SessionSubagent[] {
    return Array.from(this._activeSubagents.values())
      .filter((task) => task.status === "running" || task.status === "pending")
      .map(({ toolUseId, description, resolvedModel, parentToolUseId }) => ({
        toolUseId,
        description,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(parentToolUseId ? { parentToolUseId } : {}),
      }));
  }

  /**
   * Notes the model a subagent's reply came from. The launch reports one for a
   * background subagent only, and a refusal fallback can change it later.
   */
  private _noteSubagentModel(toolUseId: string, model: unknown): void {
    const subagent = this._activeSubagents.get(toolUseId);
    if (!subagent || typeof model !== "string" || !model || model.startsWith("<")) return;
    if (subagent.resolvedModel === model) return;
    subagent.resolvedModel = model;
    this._emitActiveSubagentsSnapshot();
    this.onActivity?.();
  }

  private _taskUsage(raw: unknown): ClaudeSubagentState["usage"] | undefined {
    if (!isRecord(raw)) return undefined;
    const totalTokens = Number(raw.total_tokens ?? raw.totalTokens);
    const toolUses = Number(raw.tool_uses ?? raw.toolUses);
    const durationMs = Number(raw.duration_ms ?? raw.durationMs);
    if (![totalTokens, toolUses, durationMs].some(Number.isFinite)) return undefined;
    return {
      totalTokens: Number.isFinite(totalTokens) ? totalTokens : 0,
      toolUses: Number.isFinite(toolUses) ? toolUses : 0,
      durationMs: Number.isFinite(durationMs) ? durationMs : 0,
    };
  }

  private _isSubagentTask(taskType: unknown, subagentType?: unknown): boolean {
    if (typeof subagentType === "string" && subagentType.length > 0) return true;
    const normalized = String(taskType || "").toLowerCase();
    return normalized.includes("agent") || normalized === "subagent";
  }

  private _findSubagentByTaskId(taskId: string): [string, ClaudeSubagentState] | undefined {
    for (const entry of this._activeSubagents.entries()) {
      if (entry[1].agentId === taskId) return entry;
    }
    return undefined;
  }

  private _emitActiveSubagentsSnapshot(): void {
    this.send({
      type: "active_subagents",
      tasks: this.getActiveSubagents(),
      sessionId: this.sessionId || "",
      backend: "claude",
      replace: true,
    });
  }

  private _publishWorkflowRun(
    run: ClaudeWorkflowRun,
    force = false,
    statusOverride?: string,
    summaryOverride?: string,
  ): WorkflowStatePayload {
    let raw: unknown;
    if (run.statePath) {
      try {
        if (fs.existsSync(run.statePath)) {
          raw = JSON.parse(fs.readFileSync(run.statePath, "utf8"));
        }
      } catch (error) {
        console.warn(
          `[Workflow] Failed to read ${run.statePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const snapshot = sanitizeClaudeWorkflowState(raw, {
      taskId: run.taskId,
      toolUseId: run.toolUseId,
      runId: run.runId,
      workflowName: run.workflowName,
      summary: summaryOverride || run.summary,
      status: statusOverride || run.lastSnapshot?.status || "running",
      scriptPath: run.scriptPath,
      transcriptDir: run.transcriptDir,
      statePath: run.statePath,
    });
    if (statusOverride) snapshot.status = statusOverride;
    if (summaryOverride) {
      snapshot.summary = boundedWorkflowString(summaryOverride, 2_000)
        || snapshot.summary;
    }
    const signature = JSON.stringify(snapshot);
    if (!force && signature === run.lastSignature) return run.lastSnapshot || snapshot;
    run.lastSignature = signature;
    run.lastSnapshot = snapshot;
    this.send({
      type: "workflow_state",
      ...snapshot,
      sessionId: this.sessionId || "",
    });
    const active = snapshot.status === "running"
      || snapshot.status === "pending"
      || snapshot.status === "paused";
    this._persistTaskState({
      taskId: run.taskId,
      taskKind: "workflow",
      status: snapshot.status,
      content: snapshot.resultPreview || snapshot.summary,
      taskDescription: snapshot.summary,
      originToolUseId: run.toolUseId,
      taskType: "local_workflow",
      isBackgrounded: active,
      workflowState: snapshot,
    }, active ? 1_500 : 0);
    this.onActivity?.();
    return snapshot;
  }

  private _trackWorkflowLaunch(output: Record<string, unknown>, toolUseId: string): void {
    const taskId = String(output.taskId || "");
    if (!taskId || !toolUseId) return;
    const previous = this._workflowRuns.get(taskId);
    if (previous?.interval) clearInterval(previous.interval);
    const run: ClaudeWorkflowRun = {
      taskId,
      toolUseId,
      runId: String(output.runId || "") || undefined,
      workflowName: String(output.workflowName || "") || undefined,
      summary: String(output.summary || output.workflowName || "Workflow"),
      scriptPath: String(output.scriptPath || "") || undefined,
      transcriptDir: String(output.transcriptDir || "") || undefined,
      statePath: workflowStatePathForLaunch(output),
    };
    this._workflowRuns.set(taskId, run);
    this._sdkTaskIds.add(taskId);
    this._taskIdToToolUseId.set(taskId, toolUseId);
    this._sdkBackgroundTasks.set(taskId, {
      taskId,
      taskType: "local_workflow",
      description: run.summary,
    });
    this._publishWorkflowRun(run, true);
    run.interval = setInterval(() => {
      this._publishWorkflowRun(run);
    }, 400);
    run.interval.unref?.();
  }

  private _finishWorkflowRun(
    taskId: string,
    status: string,
    summary?: string,
  ): WorkflowStatePayload | undefined {
    const run = this._workflowRuns.get(taskId);
    if (!run) return undefined;
    if (run.interval) {
      clearInterval(run.interval);
      run.interval = undefined;
    }
    const snapshot = this._publishWorkflowRun(run, true, status, summary);
    this._workflowRuns.delete(taskId);
    return snapshot;
  }

  private _settleWorkflowRuns(status: "stopped" | "failed", summary: string): void {
    for (const taskId of [...this._workflowRuns.keys()]) {
      this._finishWorkflowRun(taskId, status, summary);
    }
  }

  private _handleSdkTaskStarted(ts: SDKTaskStartedMessage): void {
    if (ts.ambient === true) return;
    const taskId = String(ts.task_id || "");
    const directToolUseId = String(ts.tool_use_id || "") || undefined;
    const toolUseId = directToolUseId || this._taskIdToToolUseId.get(taskId);
    const isBackgrounded = typeof ts.is_backgrounded === "boolean"
      ? ts.is_backgrounded
      : true;
    if (taskId) {
      this._sdkTaskIds.add(taskId);
      if (toolUseId) this._taskIdToToolUseId.set(taskId, toolUseId);
      if (isBackgrounded) {
        this._sdkBackgroundTasks.set(taskId, {
          taskId,
          taskType: String(ts.task_type || ""),
          description: String(ts.description || ""),
        });
      }
    }

    const isWorkflow = String(ts.task_type || "") === "local_workflow";
    const isSubagent = this._isSubagentTask(ts.task_type, ts.subagent_type);
    if (toolUseId && isSubagent) {
      const previous = this._activeSubagents.get(toolUseId);
      this._activeSubagents.set(toolUseId, {
        toolUseId,
        agentId: taskId || previous?.agentId,
        description: String(ts.description || previous?.description || "Agent"),
        subagentType: String(ts.subagent_type || previous?.subagentType || ""),
        startedAt: previous?.startedAt || new Date().toISOString(),
        isBackgrounded,
        status: "running",
        ...(String(ts.prompt || previous?.prompt || "") ? { prompt: String(ts.prompt || previous?.prompt || "") } : {}),
        ...(previous?.parentToolUseId ? { parentToolUseId: previous.parentToolUseId } : {}),
        ...(previous?.resolvedModel ? { resolvedModel: previous.resolvedModel } : {}),
        ...(previous?.progressSummary ? { progressSummary: previous.progressSummary } : {}),
        ...(previous?.lastToolName ? { lastToolName: previous.lastToolName } : {}),
        ...(previous?.usage ? { usage: previous.usage } : {}),
      });
    }

    this._persistTaskState({
      taskId,
      taskKind: isWorkflow ? "workflow" : isSubagent ? "subagent" : "background",
      status: "running",
      content: String(ts.description || ""),
      taskDescription: String(ts.description || "") || undefined,
      originToolUseId: toolUseId,
      taskType: String(ts.task_type || "") || undefined,
      subagentType: String(ts.subagent_type || "") || undefined,
      prompt: String(ts.prompt || "") || undefined,
      isBackgrounded,
      skipTranscript: ts.skip_transcript === true || undefined,
      ...(isWorkflow ? {
        workflowState: this._workflowRuns.get(taskId)?.lastSnapshot
          || sanitizeClaudeWorkflowState(undefined, {
            taskId,
            toolUseId,
            workflowName: String(ts.workflow_name || "") || undefined,
            summary: String(ts.description || "Workflow"),
            status: "running",
          }),
      } : {}),
    });
    this.send({
      type: "task_started",
      taskId,
      toolUseId,
      description: String(ts.description || ""),
      taskType: String(ts.task_type || "") || undefined,
      subagentType: String(ts.subagent_type || "") || undefined,
      workflowName: String(ts.workflow_name || "") || undefined,
      prompt: String(ts.prompt || "") || undefined,
      skipTranscript: ts.skip_transcript === true || undefined,
      isBackgrounded,
      ...(Number.isFinite(Number(ts.spawn_depth))
        ? { spawnDepth: Number(ts.spawn_depth) }
        : {}),
      sessionId: this.sessionId || "",
    });
    this._emitActiveSubagentsSnapshot();
    this.onActivity?.();
  }

  private _handleSdkTaskProgress(tp: SDKTaskProgressMessage): void {
    const taskId = String(tp.task_id || "");
    const toolUseId = String(tp.tool_use_id || "")
      || this._taskIdToToolUseId.get(taskId)
      || undefined;
    const usage = this._taskUsage(tp.usage);
    if (taskId) this._sdkTaskIds.add(taskId);
    if (taskId && toolUseId) this._taskIdToToolUseId.set(taskId, toolUseId);

    const taskType = this._sdkBackgroundTasks.get(taskId)?.taskType;
    const isWorkflow = taskType === "local_workflow";
    const isSubagent = Boolean(
      (toolUseId && this._activeSubagents.has(toolUseId))
      || this._isSubagentTask(undefined, tp.subagent_type),
    );
    // A subagent's progress describes what it is doing now ("Running npm test").
    // Its name stays the one it started with.
    const known = toolUseId ? this._activeSubagents.get(toolUseId) : undefined;
    const description = known?.description || String(tp.description || "");
    const summary = String(tp.summary || (known && tp.description !== known.description ? tp.description : "") || "");
    if (toolUseId && isSubagent) {
      const previous = known;
      this._activeSubagents.set(toolUseId, {
        toolUseId,
        agentId: taskId || previous?.agentId,
        description: description || "Agent",
        subagentType: String(tp.subagent_type || previous?.subagentType || ""),
        startedAt: previous?.startedAt || new Date().toISOString(),
        isBackgrounded: previous?.isBackgrounded ?? this._sdkBackgroundTasks.has(taskId),
        status: "running",
        ...(previous?.prompt ? { prompt: previous.prompt } : {}),
        ...(previous?.parentToolUseId ? { parentToolUseId: previous.parentToolUseId } : {}),
        ...(previous?.resolvedModel ? { resolvedModel: previous.resolvedModel } : {}),
        ...(summary || previous?.progressSummary ? { progressSummary: summary || previous?.progressSummary } : {}),
        ...(String(tp.last_tool_name || previous?.lastToolName || "") ? { lastToolName: String(tp.last_tool_name || previous?.lastToolName || "") } : {}),
        ...(usage || previous?.usage ? { usage: usage || previous?.usage } : {}),
      });
    }

    const subagent = toolUseId ? this._activeSubagents.get(toolUseId) : undefined;
    this._persistTaskState({
      taskId,
      taskKind: isWorkflow ? "workflow" : isSubagent ? "subagent" : "background",
      status: "running",
      content: summary || description,
      taskDescription: description || undefined,
      originToolUseId: toolUseId,
      parentToolUseId: subagent?.parentToolUseId || null,
      taskType: this._sdkBackgroundTasks.get(taskId)?.taskType || undefined,
      subagentType: String(tp.subagent_type || subagent?.subagentType || "") || undefined,
      prompt: subagent?.prompt,
      progressSummary: summary || undefined,
      lastToolName: String(tp.last_tool_name || "") || undefined,
      usage: usage || subagent?.usage,
      isBackgrounded: this._sdkBackgroundTasks.has(taskId) || subagent?.isBackgrounded,
      ...(isWorkflow && this._workflowRuns.get(taskId)?.lastSnapshot
        ? { workflowState: this._workflowRuns.get(taskId)!.lastSnapshot }
        : {}),
    }, 1_500);
    this.send({
      type: "bg_task_progress",
      taskId,
      toolUseId,
      description,
      subagentType: String(tp.subagent_type || "") || undefined,
      usage,
      lastToolName: String(tp.last_tool_name || "") || undefined,
      summary: summary || undefined,
      sessionId: this.sessionId || "",
    });
    this.onActivity?.();
  }

  private _handleSdkTaskUpdated(tu: SDKTaskUpdatedMessage): void {
    const taskId = String(tu.task_id || "");
    const toolUseId = this._taskIdToToolUseId.get(taskId)
      || this._findSubagentByTaskId(taskId)?.[0];
    const rawPatch = tu.patch && typeof tu.patch === "object" ? tu.patch : {};
    const rawStatus = String(rawPatch.status || "");
    const state = toolUseId ? this._activeSubagents.get(toolUseId) : undefined;
    if (state) {
      if (rawPatch.description) state.description = String(rawPatch.description);
      if (typeof rawPatch.is_backgrounded === "boolean") {
        state.isBackgrounded = rawPatch.is_backgrounded;
      }
      if (rawStatus === "killed") state.status = "stopped";
      else if (rawStatus === "pending" || rawStatus === "running" || rawStatus === "completed"
        || rawStatus === "failed" || rawStatus === "paused") {
        state.status = rawStatus;
      }
    }

    const normalizedStatus = rawStatus === "killed" ? "stopped" : rawStatus || state?.status || "running";
    const taskType = this._sdkBackgroundTasks.get(taskId)?.taskType;
    const isWorkflow = taskType === "local_workflow";
    this._persistTaskState({
      taskId,
      taskKind: isWorkflow ? "workflow" : state ? "subagent" : "background",
      status: normalizedStatus,
      content: String(rawPatch.error || rawPatch.description || state?.progressSummary || state?.description || ""),
      taskDescription: String(rawPatch.description || state?.description || "") || undefined,
      originToolUseId: toolUseId,
      parentToolUseId: state?.parentToolUseId || null,
      taskType: this._sdkBackgroundTasks.get(taskId)?.taskType || undefined,
      subagentType: state?.subagentType || undefined,
      prompt: state?.prompt,
      progressSummary: state?.progressSummary,
      lastToolName: state?.lastToolName,
      usage: state?.usage,
      isBackgrounded: typeof rawPatch.is_backgrounded === "boolean"
        ? rawPatch.is_backgrounded
        : state?.isBackgrounded ?? this._sdkBackgroundTasks.has(taskId),
      ...(isWorkflow && this._workflowRuns.get(taskId)?.lastSnapshot
        ? { workflowState: this._workflowRuns.get(taskId)!.lastSnapshot }
        : {}),
    });
    this.send({
      type: "task_updated",
      taskId,
      toolUseId,
      patch: {
        ...(rawStatus === "pending" || rawStatus === "running" || rawStatus === "completed" || rawStatus === "failed" || rawStatus === "paused" || rawStatus === "killed" ? { status: rawStatus } : {}),
        ...(rawPatch.description ? { description: String(rawPatch.description) } : {}),
        ...(Number.isFinite(Number(rawPatch.end_time)) ? { endTime: Number(rawPatch.end_time) } : {}),
        ...(Number.isFinite(Number(rawPatch.total_paused_ms)) ? { totalPausedMs: Number(rawPatch.total_paused_ms) } : {}),
        ...(rawPatch.error ? { error: String(rawPatch.error) } : {}),
        ...(typeof rawPatch.is_backgrounded === "boolean" ? { isBackgrounded: rawPatch.is_backgrounded } : {}),
      },
      sessionId: this.sessionId || "",
    });
    this._emitActiveSubagentsSnapshot();
    this.onActivity?.();
  }

  private _handleSdkBackgroundTasksChanged(message: unknown): void {
    if (!isRecord(message)) return;
    const tasks = unknownArray(message.tasks).filter(isRecord).filter((task) => task.ambient !== true);
    const replacement = new Map<string, ClaudeSdkBackgroundTask>();
    for (const task of tasks) {
      const taskId = String(task?.task_id || "");
      if (!taskId) continue;
      replacement.set(taskId, {
        taskId,
        taskType: String(task?.task_type || ""),
        description: String(task?.description || ""),
      });
      this._sdkTaskIds.add(taskId);
      const mapped = this._taskIdToToolUseId.get(taskId);
      const subagent = mapped ? this._activeSubagents.get(mapped) : this._findSubagentByTaskId(taskId)?.[1];
      if (subagent) {
        subagent.isBackgrounded = true;
        subagent.status = "running";
        if (task?.description) subagent.description = String(task.description);
      }
    }

    const liveIds = new Set(replacement.keys());
    for (const [toolUseId, state] of this._activeSubagents) {
      if (state.isBackgrounded && state.agentId && !liveIds.has(state.agentId)) {
        // The level snapshot is authoritative for liveness but carries no
        // terminal outcome. Retain the identity until task_notification so
        // its summary/output can still be attributed; expose it as settled.
        state.isBackgrounded = false;
        if (state.status === "running" || state.status === "pending" || state.status === "paused") {
          state.status = "completed";
        }
      }
    }
    this._sdkBackgroundTasks = replacement;
    this._sendBackgroundTasks();
    this._emitActiveSubagentsSnapshot();
    if (!this._isRunning && !this._hasClaudeBackgroundWork()) this._enterWarmIdle();
    this.onActivity?.();
  }

  private _sendBackgroundTasks(): void {
    this.send({
      type: "background_tasks_changed",
      tasks: [
        ...Array.from(this._sdkBackgroundTasks.values()).map((task) => {
          const toolUseId = this._taskIdToToolUseId.get(task.taskId);
          return {
            taskId: task.taskId,
            taskType: task.taskType,
            description: task.description,
            ...(toolUseId ? { toolUseId } : {}),
          };
        }),
        ...this.appToolCalls.backgroundTasks,
      ],
      sessionId: this.sessionId || "",
    });
  }

  private _resetSdkTaskTracking(
    status: "stopped" | "failed",
    summary: string,
    notify = true,
  ): void {
    this._settleWorkflowRuns(status, summary);
    const states = Array.from(this._activeSubagents.entries()).filter(([, state]) =>
      state.status === "pending" || state.status === "running" || state.status === "paused"
    );
    if (notify) {
      for (const [toolUseId, state] of states) {
        const taskId = state.agentId || toolUseId;
        this._persistTaskState({
          taskId,
          taskKind: "subagent",
          status,
          content: summary,
          taskDescription: state.description,
          originToolUseId: toolUseId,
          parentToolUseId: state.parentToolUseId || null,
          subagentType: state.subagentType || undefined,
          prompt: state.prompt,
          progressSummary: state.progressSummary,
          lastToolName: state.lastToolName,
          usage: state.usage,
          isBackgrounded: false,
        });
        this.send({
          type: "tool_result",
          toolUseId,
          output: summary,
          backgroundPending: false,
          parentToolUseId: state.parentToolUseId || null,
          sessionId: this.sessionId || "",
        });
        this.send({
          type: "task_notification",
          taskId,
          status,
          summary,
          originToolUseId: toolUseId,
          parentToolUseId: state.parentToolUseId || null,
          subagentType: state.subagentType || undefined,
          sessionId: this.sessionId || "",
        });
        if (this.sessionId) {
          appendHistory(this.sessionId, {
            role: "tool_result",
            content: "",
            toolUseId,
            toolOutput: summary,
            backgroundPending: false,
            parentToolUseId: state.parentToolUseId || null,
            timestamp: new Date().toISOString(),
          });
          appendHistory(this.sessionId, {
            role: "notification",
            content: summary,
            status,
            taskId,
            originToolUseId: toolUseId,
            parentToolUseId: state.parentToolUseId || null,
            subagentType: state.subagentType || undefined,
            timestamp: new Date().toISOString(),
          });
        }
      }
    }
    for (const taskId of this._sdkTaskIds) {
      this._taskIdToToolUseId.delete(taskId);
    }
    this._sdkTaskIds.clear();
    this._sdkBackgroundTasks.clear();
    this._activeSubagents.clear();
    this._taskStatePersistedAt.clear();
    if (notify) {
      this._sendBackgroundTasks();
      this._emitActiveSubagentsSnapshot();
    }
    this.onActivity?.();
  }

  private _persistTaskState(state: {
    taskId: string;
    taskKind: "claude_task" | "subagent" | "workflow" | "background";
    status: string;
    content?: string;
    taskSubject?: string;
    taskDescription?: string;
    teammateName?: string;
    originToolUseId?: string;
    parentToolUseId?: string | null;
    taskType?: string;
    subagentType?: string;
    prompt?: string;
    progressSummary?: string;
    lastToolName?: string;
    usage?: ClaudeSubagentState["usage"];
    isBackgrounded?: boolean;
    skipTranscript?: boolean;
    workflowState?: WorkflowStatePayload;
  }, throttleMs = 0): void {
    if (!this.sessionId || !state.taskId) return;
    const persistenceKey = `${state.taskKind}:${state.taskId}`;
    const nowMs = Date.now();
    const previousMs = this._taskStatePersistedAt.get(persistenceKey) || 0;
    if (throttleMs > 0 && nowMs - previousMs < throttleMs) return;
    this._taskStatePersistedAt.set(persistenceKey, nowMs);
    const model = state.originToolUseId
      ? this._activeSubagents.get(state.originToolUseId)?.resolvedModel
      : undefined;
    appendHistory(this.sessionId, {
      role: "task_state",
      content: state.content || state.taskDescription || state.taskSubject || "",
      taskId: state.taskId,
      taskKind: state.taskKind,
      status: state.status,
      taskSubject: state.taskSubject,
      taskDescription: state.taskDescription,
      teammateName: state.teammateName,
      originToolUseId: state.originToolUseId,
      parentToolUseId: state.parentToolUseId,
      taskType: state.taskType,
      subagentType: state.subagentType,
      toolInput: state.prompt || model ? {
        ...(state.prompt ? { prompt: state.prompt } : {}),
        ...(model ? { model } : {}),
      } : undefined,
      progressSummary: state.progressSummary,
      lastToolName: state.lastToolName,
      taskUsage: state.usage,
      isBackgrounded: state.isBackgrounded,
      skipTranscript: state.skipTranscript,
      workflowState: state.workflowState,
      timestamp: new Date(nowMs).toISOString(),
    });
    if (state.status === "completed"
      || state.status === "failed"
      || state.status === "stopped"
      || state.status === "deleted") {
      this._taskStatePersistedAt.delete(persistenceKey);
    }
  }

  private _memoryWatcherInstance?: ClaudeMemoryWatcher;

  /**
   * Claude Code keys auto-memory on the folder the session started in, so the
   * watcher is pinned to the cwd of the first tool call and ignores later cd's.
   */
  private _memoryWatcher(): ClaudeMemoryWatcher {
    this._memoryWatcherInstance ??= new ClaudeMemoryWatcher(claudeMemoryDir(this.cwd));
    return this._memoryWatcherInstance;
  }

  /** The user changed a memory from its card; that is not an agent change. */
  resetMemoryBaseline(): void {
    this._memoryWatcherInstance?.reset();
  }

  /** One transcript card per memory file the last tool call created, changed or removed. */
  private _publishMemoryChanges(): void {
    if (!this.sessionId) return;
    try {
      for (const memory of this._memoryWatcher().collect()) {
        const verb = memory.change === "created" ? "Saved" : memory.change === "edited" ? "Updated" : "Deleted";
        const positioned = appendHistory(this.sessionId, {
          role: "memory",
          content: `${verb} memory: ${memory.name}`,
          questionId: `memory_${crypto.randomUUID()}`,
          memory,
          timestamp: new Date().toISOString(),
        });
        this.send({
          type: "memory_card",
          sessionId: this.sessionId,
          memory,
          ...(positioned.entryId ? { entryId: positioned.entryId } : {}),
          ...(positioned.sessionSeq ? { sessionSeq: positioned.sessionSeq } : {}),
          ...(positioned.revision ? { revision: positioned.revision } : {}),
          ...(positioned.timestamp ? { timestamp: positioned.timestamp } : {}),
        });
      }
    } catch (error) {
      console.warn(`[Hook] Failed to publish memory changes: ${error}`);
    }
  }

  private _publishClaudeTaskUpdate(update: ClaudeTaskStateUpdate): void {
    if (!this.sessionId) return;
    const current = unknownArray(getTodos(this.sessionId)).filter(isRecord);
    const next = reduceClaudeTaskTodos(current, update);
    const task = next.find(
      (item) => item?.source === "claude_tasks"
        && String(item?.id ?? item?.taskId ?? "") === update.taskId,
    ) || current.find(
      (item) => item?.source === "claude_tasks"
        && String(item?.id ?? item?.taskId ?? "") === update.taskId,
    );
    this._persistTaskState({
      taskId: update.taskId,
      taskKind: "claude_task",
      status: update.status || String(task?.status || "pending"),
      content: update.subject || String(task?.content || `Task #${update.taskId}`),
      taskSubject: update.subject || (typeof task?.content === "string" ? task.content : undefined),
      taskDescription: update.description ?? (typeof task?.description === "string" ? task.description : undefined),
      teammateName: update.teammateName ?? (typeof task?.teammateName === "string" ? task.teammateName : undefined),
      isBackgrounded: false,
    });
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      this.send({
        type: "todos",
        todos: saveTodos(this.sessionId, next),
        sessionId: this.sessionId,
      });
    }
    this.onActivity?.();
  }

  private _publishClaudeTaskSnapshot(tasks: unknown[]): void {
    if (!this.sessionId) return;
    const current = unknownArray(getTodos(this.sessionId)).filter(isRecord);
    const next = replaceClaudeTaskTodos(current, tasks);
    const nextNativeIds = new Set(
      next
        .filter((item) => item?.source === "claude_tasks")
        .map((item) => String(item?.id ?? item?.taskId ?? "")),
    );
    for (const previous of current.filter((item) => item?.source === "claude_tasks")) {
      const taskId = String(previous?.id ?? previous?.taskId ?? "");
      if (taskId && !nextNativeIds.has(taskId)) {
        this._persistTaskState({
          taskId,
          taskKind: "claude_task",
          status: "deleted",
          content: String(previous.content || `Task #${taskId}`),
          taskSubject: String(previous.content || "") || undefined,
          taskDescription: typeof previous.description === "string" ? previous.description : undefined,
          teammateName: typeof previous.teammateName === "string" ? previous.teammateName : undefined,
          isBackgrounded: false,
        });
      }
    }
    for (const task of next.filter((item) => item?.source === "claude_tasks")) {
      const taskId = String(task?.id ?? task?.taskId ?? "");
      this._persistTaskState({
        taskId,
        taskKind: "claude_task",
        status: String(task.status || "pending"),
        content: String(task.content || `Task #${taskId}`),
        taskSubject: String(task.content || "") || undefined,
        taskDescription: typeof task.description === "string" ? task.description : undefined,
        teammateName: typeof task.teammateName === "string" ? task.teammateName : undefined,
        isBackgrounded: false,
      });
    }
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      this.send({
        type: "todos",
        todos: saveTodos(this.sessionId, next),
        sessionId: this.sessionId,
      });
    }
    this.onActivity?.();
  }

  private _streamLane(message: unknown): string {
    return String((isRecord(message) ? message.parent_tool_use_id : "") || "") || "main";
  }

  private _streamKey(message: unknown): string {
    return this._streamIdentity.streamKey(message);
  }

  private _finishSdkMessageStream(_message: unknown): void {
    // Completed block snapshots may follow message_stop. Retain their mappings.
  }

  private _appendLiveStream(
    streams: Map<string, { content: string; parentToolUseId?: string; uuid?: string; startedAtMs?: number }>,
    message: unknown,
    content: string,
  ): string {
    const key = this._streamKey(message);
    const record = isRecord(message) ? message : {};
    const parentToolUseId = String(record.parent_tool_use_id || "") || undefined;
    const uuid = String(record.uuid || "") || undefined;
    const existing = streams.get(key);
    streams.set(key, {
      content: (existing?.content || "") + content,
      startedAtMs: existing?.startedAtMs || Date.now(),
      ...(parentToolUseId ? { parentToolUseId } : {}),
      ...(uuid ? { uuid } : {}),
    });
    return key;
  }

  private _clearLiveStreamsForMessage(message: unknown): void {
    const key = this._streamKey(message);
    this._streamingText.delete(key);
    this._streamingThinking.delete(key);
  }

  private _publishCompletedClaudeBlocks(message: import("@anthropic-ai/claude-agent-sdk").SDKAssistantMessage): string[] {
    const keys = this._streamIdentity.completedKeys(message);
    const blocks: Array<{ type: string; text?: string; thinking?: string }> = [...message.message.content];
    const textParts: string[] = [];
    const isRoot = !message.parent_tool_use_id;
    if (isRoot && this._thinkingProgress && !blocks.some((block) => block.type === "thinking")) {
      blocks.push({ type: "thinking", thinking: "" });
      keys.push(`main:${message.message?.id || message.uuid}:thinking-progress`);
    }
    for (const [index, block] of blocks.entries()) {
      if (block.type !== "text" && block.type !== "thinking") continue;
      const thinking = block.type === "thinking";
      const streamId = keys[index];
      const stream = (thinking ? this._streamingThinking : this._streamingText).get(streamId);
      const content = String(thinking ? block.thinking || block.text || stream?.content || "" : block.text || "");
      const progress = thinking && isRoot ? this._thinkingProgress : null;
      const timestamp = new Date(stream?.startedAtMs || progress?.startedAtMs || Date.now()).toISOString();
      const thinkingMetadata = thinking ? {
        thinkingDurationMs: Math.max(1, Date.now() - Date.parse(timestamp)),
        ...(progress?.estimatedTokens ? { thinkingTokens: progress.estimatedTokens } : {}),
      } : {};
      const common = {
        streamId, uuid: message.uuid, parentToolUseId: message.parent_tool_use_id || null,
        ...(isRoot ? this._turnCorrelation : {}), ...thinkingMetadata, timestamp,
      };
      this.send({
        type: thinking ? "thinking" : "text", content, sessionId: this.sessionId || "",
        snapshot: true, finalSnapshot: true, ...common,
      });
      if (this.sessionId && !this._authErrorSent) {
        appendHistory(this.sessionId, { role: "assistant", content, ...(thinking ? { thinking: true } : {}), ...common });
      }
      this._streamingText.delete(streamId);
      this._streamingThinking.delete(streamId);
      if (thinking && isRoot) this._thinkingProgress = null;
      if (!thinking) textParts.push(content);
    }
    return textParts;
  }

  private _waitForQuestion(questionId: string, message: ServerMessage, signal?: AbortSignal, permission?: PermissionRequest) {
    return waitForInteractiveAnswer(this.pendingQuestions, questionId, message, signal, () => {
      const sessionId = String(("sessionId" in message ? message.sessionId : undefined) || this.sessionId || "");
      if (sessionId) markQuestionAnswered(sessionId, questionId, {});
      this.send({ type: "question_answered", questionId, sessionId, answers: {} });
    }, permission);
  }

  /**
   * Waits for a card the user may answer either on the card or by sending a
   * chat message. Claude stays blocked inside the tool call until one of
   * them happens, so a message cannot wait behind the card.
   */
  private async _waitForReplyableQuestion(
    questionId: string,
    message: ServerMessage,
    signal?: AbortSignal,
    permission?: PermissionRequest,
  ): Promise<{ answers: Record<string, string> } | { reply: string } | null> {
    this._replyableQuestionIds.add(questionId);
    try {
      const answers = await this._waitForQuestion(questionId, message, signal, permission);
      const reply = this._questionReplies.get(questionId);
      if (reply !== undefined) return { reply };
      return answers ? { answers } : null;
    } finally {
      this._replyableQuestionIds.delete(questionId);
      this._questionReplies.delete(questionId);
    }
  }

  /**
   * Answers every open replyable card with a chat message. The cards show
   * "Replied in chat"; Claude receives the message as the tool's result.
   * Returns false when no card was waiting.
   */
  private _answerOpenQuestionsWithReply(text: string): boolean {
    let replied = false;
    for (const questionId of [...this._replyableQuestionIds]) {
      const data = this.pendingQuestions.get(questionId)?.questionData;
      if (data?.type !== "question") continue;
      const answers = Object.fromEntries(data.questions.map((q) => [q.question, "Replied in chat"]));
      this._questionReplies.set(questionId, text);
      if (!this.resolveQuestion(questionId, answers)) {
        this._questionReplies.delete(questionId);
        continue;
      }
      this.send({ type: "question_answered", questionId, sessionId: data.sessionId || this.sessionId || "", answers });
      replied = true;
    }
    return replied;
  }

  private _cancelPendingQuestions(): void {
    for (const pending of [...this.pendingQuestions.values()]) {
      if (pending.cancel) pending.cancel();
      else {
        this.pendingQuestions.delete(pending.questionId);
        pending.resolve({});
        if (this.sessionId) markQuestionAnswered(this.sessionId, pending.questionId, {});
        this.send({ type: "question_answered", questionId: pending.questionId, sessionId: this.sessionId || "", answers: {} });
      }
    }
  }

  private async _requestClaudeToolApproval(toolName: string, input: Record<string, unknown>, signal?: AbortSignal, reason?: string) {
    if (signal?.aborted) return { behavior: "deny" as const, message: "Request cancelled" };
    // Reaching canUseTool means the SDK requires a decision, including explicit
    // ask rules and Claude Code's own safety checks in bypass mode. Super yolo
    // answers those itself. Every other mode asks the user, except for an rm
    // warning the agent can fix on its own (below).
    if (this.permissionMode === "superYolo") {
      console.log(`[SuperYolo] Allowed ${toolName} without asking${reason ? `: ${reason}` : ""}`);
      return { behavior: "allow" as const, updatedInput: input };
    }
    // The hook already rewrote a Bash command for capture; show the one the agent wrote.
    const command = toolName === "Bash" && typeof input.command === "string" ? unwrapBashCapture(input.command) : undefined;
    // An rm that Claude Code flags goes back to the agent with the warning, to
    // be rewritten. The user is asked only when the agent sends it again.
    const refusal = command === undefined ? undefined : rmRewriteRefusal(reason);
    if (command !== undefined && refusal && !this._rmRewriteRefusals.has(command)) {
      this._rmRewriteRefusals.add(command);
      console.log(`[Tool approval] Sent rm back for a rewrite without asking: ${reason}`);
      return { behavior: "deny" as const, message: refusal };
    }
    const questionId = createInteractiveRequestId("approval");
    const shown = command === undefined ? input : { ...input, command };
    const question = toolApprovalMarkdown(toolName, shown, reason);
    const message: QuestionServerMessage = {
      type: "question", questionId, sessionId: this.sessionId || "",
      questions: [{ question, header: "Tool approval", options: [{ label: "Approve" }, { label: "Decline" }], multiSelect: false }],
    };
    if (this.sessionId) appendHistory(this.sessionId, {
      role: "question", content: "", questionId, questions: message.questions, timestamp: new Date().toISOString(),
    });
    const waiting = this._waitForReplyableQuestion(questionId, message, signal, { kind: "tool" });
    this.send(message);
    const result = await waiting;
    if (!result) return { behavior: "deny" as const, message: "Request cancelled" };
    if ("reply" in result) {
      return { behavior: "deny" as const, message: chatReplyResult("didn't approve this tool call, so it did not run", result.reply) };
    }
    return result.answers[question] === "Approve"
      ? { behavior: "allow" as const, updatedInput: input }
      : { behavior: "deny" as const, message: "User declined the tool request" };
  }

  /** Shows Claude's AskUserQuestion as a card and returns the user's answers. */
  private async _askClaudeQuestion(
    input: Record<string, unknown>,
    signal?: AbortSignal,
    agentId?: string,
    decisionReason?: string,
  ) {
    const qId = createInteractiveRequestId("q");
    const questions: QuestionItem[] = [];
    for (const q of unknownArray(input.questions).filter(isRecord)) {
      questions.push({
        question: typeof q.question === "string" ? q.question : "",
        header: typeof q.header === "string" ? q.header : undefined,
        options: unknownArray(q.options).filter(isRecord).map((option) => ({
          label: typeof option.label === "string" ? option.label : "",
          description: typeof option.description === "string" ? option.description : undefined,
          preview: typeof option.preview === "string" ? option.preview || undefined : undefined,
        })),
        multiSelect: q.multiSelect === true,
      });
    }

    const questionMsg: ServerMessage = {
      type: "question",
      questionId: qId,
      questions,
      sessionId: this.sessionId || "",
      agentId: agentId || undefined,
      decisionReason: decisionReason || undefined,
    };
    // Persist to history so questions survive reconnects
    if (this.sessionId) {
      appendHistory(this.sessionId, {
        role: "question",
        content: "",
        questionId: qId,
        questions,
        timestamp: new Date().toISOString(),
      });
    }
    const waiting = this._waitForReplyableQuestion(qId, questionMsg, signal);
    this.send(questionMsg);
    const result = await waiting;
    if (!result) return { behavior: "deny" as const, message: "Request cancelled" };
    if ("reply" in result) {
      return { behavior: "deny" as const, message: chatReplyResult("didn't pick an answer", result.reply) };
    }
    return {
      behavior: "allow" as const,
      updatedInput: { ...input, answers: result.answers },
    };
  }

  /** Shows the plan from ExitPlanMode for approval. */
  private async _requestClaudePlanApproval(
    planContent: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const qId = createInteractiveRequestId("q");
    const planQuestions: QuestionItem[] = [
      {
        question: planContent || "Claude has proposed a plan. Approve or reject?",
        header: "Plan Review",
        options: [
          { label: "Approve", description: "Accept this plan and proceed with implementation" },
          { label: "Reject", description: "Reject this plan" },
        ],
        multiSelect: false,
      },
    ];
    const questionMsg: ServerMessage = {
      type: "question",
      questionId: qId,
      questions: planQuestions,
      sessionId: this.sessionId || "",
    };
    // Persist to history so plan reviews survive reconnects
    if (this.sessionId) {
      appendHistory(this.sessionId, {
        role: "question",
        content: "",
        questionId: qId,
        questions: planQuestions,
        timestamp: new Date().toISOString(),
      });
    }
    const waiting = this._waitForReplyableQuestion(qId, questionMsg, signal);
    this.send(questionMsg);
    const result = await waiting;
    if (!result) return { behavior: "deny" as const, message: "Request cancelled" };
    if ("reply" in result) {
      return { behavior: "deny" as const, message: chatReplyResult("didn't approve or reject the plan", result.reply) };
    }
    const firstAnswer = Object.values(result.answers)[0] || "";
    return firstAnswer.toLowerCase().includes("approve")
      ? { behavior: "allow" as const, updatedInput: input }
      : { behavior: "deny" as const, message: "User rejected the plan." };
  }

  private async _handleClaudeElicitation(request: ElicitationRequest, signal?: AbortSignal): Promise<ElicitationResult> {
    if (signal?.aborted) return { action: "cancel" };
    const prepared = prepareCodexMcpElicitation(request);
    const questionId = createInteractiveRequestId("elicit");
    const sessionId = this.sessionId || "";
    if (prepared.mode === "url" && !prepared.url) return { action: "decline" };
    const message: ServerMessage = prepared.mode === "url" && prepared.url ? {
      type: "elicitation_url", questionId, sessionId, mcpServerName: prepared.serverName,
      message: prepared.message, url: prepared.url, elicitationId: prepared.elicitationId,
    } : {
      type: "question", questionId, sessionId, questions: prepared.questions, mcpServerName: prepared.serverName,
    };
    if (sessionId) appendHistory(sessionId, {
      role: prepared.mode === "url" ? "elicitation_url" : "question",
      content: prepared.message, questionId, questions: prepared.questions,
      mcpServerName: prepared.serverName, url: prepared.url, timestamp: new Date().toISOString(),
    });
    // A request with no form fields is an approve or decline card.
    const waiting = this._waitForQuestion(questionId, message, signal,
      prepared.fallbackApproval ? USER_ONLY_APPROVAL : undefined);
    this.send(message);
    const answers = await waiting;
    if (!answers) return { action: "cancel" };
    if (prepared.mode === "url") {
      const answer = String(Object.values(answers)[0] || "");
      return { action: /cancel|decline/i.test(answer) || !answer ? "decline" : "accept" };
    }
    try {
      const response = resolveCodexMcpElicitation(prepared, answers);
      return ElicitResultSchema.parse({ action: response.action, ...(response.action === "accept" ? { content: response.content } : {}) });
    } catch (error) {
      this.send({ type: "error", message: `Form response was invalid: ${String(error)}`, sessionId });
      return { action: "decline" };
    }
  }

  /** Currently-executing tool call info (null if no tool is running) */
  getActiveToolCall(): { toolUseId: string; name: string } | null {
    if (this._activeToolUseId && this._activeToolName) {
      return { toolUseId: this._activeToolUseId, name: this._activeToolName };
    }
    return null;
  }

  /** Read accumulated bash output from the live log file (for replay on reconnect) */
  getAccumulatedBashOutput(): string | null {
    if (!this._activeBashStream) return null;
    try {
      if (!fs.existsSync(this._activeBashStream.filePath)) return null;
      const content = fs.readFileSync(this._activeBashStream.filePath, "utf8");
      return content.length > 0 ? content : null;
    } catch {
      return null;
    }
  }

  get lastPreview(): string {
    return this._lastPreview;
  }

  getCwd(): string {
    return this.cwd;
  }

  /** Swap the WebSocket so a reconnecting client receives future messages */
  setWebSocket(ws: ClientTransport, deferLiveReplay = false): void {
    this.attachWebSocket(ws);
    // Re-send cached session init and models so app UI populates immediately
    if (this._lastSessionInit) this.sendTo(ws, this._lastSessionInit);
    if (this._lastSupportedModels) this.sendTo(ws, this._lastSupportedModels);
    if (this._lastSupportedCommands) this.sendTo(ws, this._lastSupportedCommands);
    if (this._lastSupportedAgents) this.sendTo(ws, this._lastSupportedAgents);
    if (!deferLiveReplay) {
      this.replayPendingInteractions(ws);
      this.sessionEventDelivery.replayTo((message) => {
        this.sendTo(ws, message);
      });
    }
  }

  acknowledgeSessionEvent(deliveryId: string): boolean {
    return this.sessionEventDelivery.acknowledge(deliveryId);
  }

  replayLiveState(ws: ClientTransport = this.ws): void {
    this.sessionEventDelivery.replayTo((message) => {
      this.sendTo(ws, message);
    });
    const activeTool = this.getActiveToolCall();
    if (activeTool && !this.sessionEventDelivery.hasPending("tool_call", activeTool.toolUseId)) {
      this.sendTo(ws, {
        type: "tool_call",
        tool: activeTool.name,
        input: {},
        toolUseId: activeTool.toolUseId,
        sessionId: this.sessionId || "",
        replay: true,
      });
    }
    for (const [streamId, stream] of this._streamingThinking) {
      if (!stream.content.trim()) continue;  // signature-only thinking, nothing to show
      this.sendTo(ws, {
        type: "thinking",
        content: stream.content,
        sessionId: this.sessionId || "",
        streamId,
        ...(stream.parentToolUseId ? { parentToolUseId: stream.parentToolUseId } : {}),
        ...(stream.uuid ? { uuid: stream.uuid } : {}),
        replay: true,
      });
    }
    for (const [streamId, stream] of this._streamingText) {
      this.sendTo(ws, {
        type: "text",
        content: stream.content,
        sessionId: this.sessionId || "",
        streamId,
        ...(stream.parentToolUseId ? { parentToolUseId: stream.parentToolUseId } : {}),
        ...(stream.uuid ? { uuid: stream.uuid } : {}),
        replay: true,
      });
    }
    // setWebSocket may run before session_history is delivered. Replay these
    // again afterward so a history replacement cannot hide an open card.
    this.replayPendingInteractions(ws);
  }

  private replayPendingInteractions(ws: ClientTransport = this.ws): void {
    // Re-send any pending (unanswered) questions so the reconnecting client can respond
    for (const [, pending] of this.pendingQuestions) {
      if (pending.questionData) {
        this.sendTo(ws, pending.questionData);
      }
    }
    for (const pendingSecureInput of pendingSecureInputMessagesForSession(this.sessionId || "")) {
      this.sendTo(ws, pendingSecureInput);
    }
    // Workflow snapshots are cumulative state, not append-only stream frames.
    // Re-send the latest snapshot after history restoration so a reconnect
    // immediately resumes the live phase/agent view.
    for (const run of this._workflowRuns.values()) {
      if (!run.lastSnapshot) continue;
      this.sendTo(ws, {
        type: "workflow_state",
        ...run.lastSnapshot,
        sessionId: this.sessionId || "",
        replay: true,
      });
    }
    // Send active subagent tasks so the app can render SubAgentCards
    const activeSubagents = this.getActiveSubagents();
    if (activeSubagents.length > 0) {
      console.log(`[Resume] Sending ${activeSubagents.length} active subagents`);
    }
    this.sendTo(ws, {
      type: "active_subagents",
      tasks: activeSubagents,
      sessionId: this.sessionId || "",
      backend: "claude",
      replace: true,
    });
  }

  /** Detach the WebSocket so this session stops sending to the client.
   *  The session continues running in the background (history is still logged). */
  detachWebSocket(): void {
    // Live output is session-scoped and the app filters by sessionId. Keep
    // attached sockets until they close so reconnects/probes don't steal the
    // stream from another visible client.
  }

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

  getSessionContext(): SessionContext {
    const sid = this.sessionId || "";
    return {
      sessionId: sid,
      cwd: this.cwd,
      send: (msg) => this.send(msg),
      appendHistory: (entry) => { if (sid) appendHistory(sid, entry); },
      pendingQuestions: this.pendingQuestions,
      questionCounter: { next: () => createInteractiveRequestId("q") },
    };
  }

  /** Shows the Transcript access card to this chat's user and waits, whatever the permission mode. */
  askTranscriptAccess(request: TranscriptAccessRequest, signal?: AbortSignal): Promise<TranscriptAccessChoice> {
    if (this._stopRequested) return Promise.resolve("deny");
    return requestTranscriptAccess(this.getSessionContext(), request, signal ?? this.abortController?.signal);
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
    if (pending) {
      pending.resolve(answers);
      this.pendingQuestions.delete(questionId);
      // A native resume dialog can arrive before the SDK emits session init.
      const questionSessionId = this.sessionId || (pending.questionData && "sessionId" in pending.questionData ? pending.questionData.sessionId : undefined);
      if (questionSessionId) {
        markQuestionAnswered(questionSessionId, questionId, answers);
      }
      return true;
    }
    return false;
  }

  async abort(): Promise<void> {
    this._stopRequested = true;
    this.appToolCalls.stopAll();
    this._foregroundToolIds.clear();
    this._pendingBoundaryContext = [];
    if (this._staleContinuationTimer) {
      clearTimeout(this._staleContinuationTimer);
      this._staleContinuationTimer = null;
    }
    this._pendingStaleRecovery = null;
    this._selfStartedRun = false;
    this.streamSnapshots.flushAll();
    this._leaveWarmIdle();
    this._cancelPendingQuestions();
    this.abortController?.abort();
    this.activeInputQueue?.close();
    this.activeInputQueue = null;
    // close() forcefully terminates the CLI subprocess and all its children
    if (this.activeQuery) {
      try { this.activeQuery.close(); } catch {}
      this.activeQuery = null;
    }
    this._resetSdkTaskTracking("stopped", "Stopped by user");
    this._rejectPendingTurns(new Error("Claude session aborted"));
    this._isRunning = false;
    this._isCompacting = false;
    this._runStartedAt = null;
    this._compactStartedAt = null;
    // Kill both legacy task-tail monitors and durable Monitor-owned commands.
    await Promise.all([
      this._hardCleanupAllMonitors(),
      (this.sessionId || this._resumeSessionId)
        ? stopAppMonitorsForSession((this.sessionId || this._resumeSessionId)!)
        : Promise.resolve(0),
    ]);
    // Stop all background bash watchers
    for (const [taskId] of this._bgBashWatchers) {
      this._stopBgBashWatcher(taskId);
    }
  }

  closeWarmIdle(): void {
    if (!this._isWarmIdle) return;
    this.streamSnapshots.flushAll();
    this._leaveWarmIdle();
    this._idleProcessClosing = this.activeQuery !== null;
    this.activeInputQueue?.close();
    try { this.activeQuery?.close(); } catch {}
  }

  /** Gracefully stop the current query between turns — session stays alive and can continue */
  interrupt(): void {
    this._stopRequested = true;
    this._pendingBoundaryContext = [];
    if (this._staleContinuationTimer) {
      clearTimeout(this._staleContinuationTimer);
      this._staleContinuationTimer = null;
    }
    this._pendingStaleRecovery = null;
    this._cancelPendingQuestions();
    if (this.activeQuery) {
      void this.activeQuery.interrupt().catch((error: unknown) => {
        this.send({ type: "error", message: `Could not interrupt Claude: ${String(error)}`, sessionId: this.sessionId || "" });
      });
    }
  }

  /**
   * A tool call came back with Claude Code's cancellation sentinel instead of
   * running. If we asked for the stop that is expected. If we did not, the
   * backend aborted the turn on its own — the abort signal stays set, so every
   * remaining tool call this run is cancelled the same way while the model keeps
   * generating. The model reads the sentinel as a refusal from the user and
   * reports being blocked, which is not what happened, so say so explicitly.
   */
  private _reportCancelledTool(toolUseId: string, parentToolUseId: string | null): void {
    if (this._stopRequested) {
      console.log(`[Cancelled] Tool ${toolUseId} cancelled by requested stop`);
      return;
    }
    this._unexpectedCancellations++;
    console.warn(
      `[Cancelled] Tool ${toolUseId} was cancelled by the backend without a stop request `
      + `(#${this._unexpectedCancellations} this run). The turn's abort signal is set; `
      + `further tool calls will also be cancelled.`,
    );
    if (this._unexpectedCancellations !== 1) return;  // one card per run

    const summary =
      "Claude Code cancelled this tool call before running it. This was not a permission "
      + "denial and you did not stop anything — the backend aborted the turn. Remaining tool "
      + "calls this turn will be cancelled too, so send a new message to continue.";
    this.send({
      type: "task_notification",
      taskId: "",
      status: "cancelled",
      summary,
      originToolUseId: toolUseId,
      parentToolUseId: parentToolUseId || null,
      sessionId: this.sessionId || "",
    });
    if (this.sessionId) {
      appendHistory(this.sessionId, {
        role: "notification",
        content: summary,
        status: "cancelled",
        originToolUseId: toolUseId,
        parentToolUseId: parentToolUseId || null,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Shows the fallback notice in chat. A session-scope fallback swaps the
   * CLI's model for the rest of the session, so the next prompt switches back.
   */
  private _noteRefusalFallback(message: SDKModelRefusalFallbackMessage): void {
    if (message.scope !== "local") this._modelBeforeFallback = message.original_model;
    const original = claudeModelVersion(message.original_model);
    const fallback = claudeModelVersion(message.fallback_model);
    const originalLabel = original ? claudeVersionLabel(original) : message.original_model;
    const fallbackLabel = fallback ? claudeVersionLabel(fallback) : message.fallback_model;
    const category = message.api_refusal_category ? ` (${message.api_refusal_category})` : "";
    const content = message.scope === "local"
      ? `${originalLabel} safeguards flagged a subagent${category}. ${fallbackLabel} answered for it.`
      : `${originalLabel} safeguards flagged this turn${category}. ${fallbackLabel} answered instead. Your next message goes back to ${originalLabel}.`;
    console.warn(`[Model] Refusal fallback ${message.original_model} -> ${message.fallback_model} scope=${message.scope ?? "session"} category=${message.api_refusal_category ?? "none"}`);
    if (this.sessionId) this.send(recordModelNotice(this.sessionId, "refusal", content));
  }

  /** Adds a warning card when this turn used a model older than the newest of its family. */
  private _warnAboutOldModels(): void {
    const used = [...this._turnModels];
    this._turnModels.clear();
    const catalog = this._lastSupportedModels?.models ?? getCachedModelCatalog("claude")?.models ?? [];
    const content = outdatedModelWarning(used, catalog);
    if (content && this.sessionId) this.send(recordModelNotice(this.sessionId, "old_model", content));
  }

  /** Switch model mid-session. Pass undefined to reset to default. */
  /** Applies a model to this and later turns, and records a model-change card. */
  async setModel(model?: string): Promise<void> {
    const previous = this._requestedModel || this._sessionModel;
    this._requestedModel = model ?? null;
    this._sessionModel = model ?? null;
    if (this.activeQuery) {
      await this.activeQuery.setModel(model);
      console.log(`[Model] Set to ${model || 'default'} for session ${this.sessionId || '(pending)'}`);
    }
    this.persistAgentSettings({ model });
    const change = recordModelChange(this.sessionId || this._resumeSessionId, previous, model, this._lastSupportedModels?.models ?? []);
    if (change) this.send(change);
  }

  private publishSupportedModels(
    models: Array<Record<string, unknown>>,
    options: { cached?: boolean; updatedAt?: string } = {},
  ): void {
    if (models.length === 0) return;
    const currentModel = this._requestedModel || this._sessionModel || undefined;
    const message: SupportedModelsServerMessage = {
      type: "supported_models",
      models,
      ...(currentModel ? { currentModel } : {}),
      sessionId: this.sessionId || this._resumeSessionId || "",
      backend: "claude",
      ...options,
    };
    this._lastSupportedModels = message;
    this.send(message);
  }

  async refreshSupportedModels(force = false): Promise<void> {
    const cached = getCachedModelCatalog("claude");
    if (cached) {
      this.publishSupportedModels(cached.models, {
        cached: true,
        updatedAt: cached.updatedAt,
      });
      if (!force && modelCatalogIsFresh(cached)) return;
    }
    try {
      const models = await discoverClaudeSupportedModels(this.cwd);
      if (models.length === 0) return;
      const saved = saveCachedModelCatalog("claude", models);
      this.publishSupportedModels(saved.models, { updatedAt: saved.updatedAt });
    } catch (err: unknown) {
      console.warn(`[ClaudeModels] Failed to discover models before a turn: ${claudeErrorMessage(err)}`);
    }
  }

  getAgentSettings(): AgentSessionSettings {
    return {
      ...(this._requestedModel || this._sessionModel ? { model: this._requestedModel || this._sessionModel || undefined } : {}),
      effort: this._effort,
      thinking: this._thinking,
      claudeAutoCompact: this._autoCompactEnabled,
      ...(this._autoCompactWindowOverride !== undefined
        ? { claudeAutoCompactWindow: this._autoCompactWindowOverride }
        : {}),
      disallowedTools: [...this._disallowedTools],
      additionalDirectories: [...this._additionalDirectories],
      ...(this._systemPromptOverride !== undefined ? { systemPrompt: this._systemPromptOverride } : {}),
    };
  }

  private persistAgentSettings(patch: Partial<AgentSessionSettings>): void {
    const sid = this.sessionId || this._resumeSessionId;
    if (sid) updateSessionAgentSettings(sid, patch);
  }

  /**
   * Switch permission mode mid-session (e.g., 'plan', 'default', 'superYolo').
   * `recordHistory: false` restores a persisted mode without a transcript card.
   */
  async setPermissionMode(mode: string, options: { recordHistory?: boolean } = {}): Promise<void> {
    if (mode !== "default" && mode !== "acceptEdits" && mode !== "bypassPermissions"
      && mode !== "plan" && mode !== "dontAsk" && mode !== "auto" && mode !== "superYolo") {
      throw new Error(`Unsupported Claude permission mode: ${mode}`);
    }
    this._superYolo = mode === "superYolo";
    const sdkMode = mode === "superYolo" ? "bypassPermissions" : mode;
    this._permissionMode = sdkMode;
    this.persistPermissionMode(mode, options.recordHistory !== false);
    if (this.activeQuery) {
      await this.activeQuery.setPermissionMode(sdkMode);
      console.log(`[PermissionMode] Set to ${mode} for session ${this.sessionId || '(pending)'}`);
    }
    if (this._superYolo) this._approvePendingToolApprovals();
  }

  private persistPermissionMode(mode: string, recordHistory = true): void {
    if (!this.sessionId) return;
    const session = getSession(this.sessionId);
    if (session) {
      session.permissionMode = mode;
      saveSession(session);
    }
    if (!recordHistory) return;
    appendHistory(this.sessionId, {
      role: "permission_mode",
      content: "",
      permissionMode: mode,
      timestamp: new Date().toISOString(),
    });
  }

  /** Switching to super yolo approves the tool cards still waiting on the phone. */
  private _approvePendingToolApprovals(): void {
    for (const pending of [...this.pendingQuestions.values()]) {
      const data = pending.questionData;
      if (!pending.questionId.startsWith("approval_") || data?.type !== "question") continue;
      const question = data.questions[0]?.question;
      if (!question) continue;
      const answers = { [question]: "Approve" };
      this.resolveQuestion(pending.questionId, answers);
      this.send({ type: "question_answered", questionId: pending.questionId, sessionId: this.sessionId || "", answers });
    }
  }

  /** Get MCP server health status */
  async mcpServerStatus() {
    if (this.activeQuery) {
      return this.activeQuery.mcpServerStatus();
    }
    return null;
  }

  /** Reconnect a failed MCP server */
  async reconnectMcpServer(name: string) {
    if (this.activeQuery) {
      return this.activeQuery.reconnectMcpServer(name);
    }
    return null;
  }

  /** Toggle an MCP server on/off */
  async toggleMcpServer(name: string, enabled: boolean) {
    if (this.activeQuery) {
      return this.activeQuery.toggleMcpServer(name, enabled);
    }
    return null;
  }

  /**
   * The Agent SDK has no MCP sign-in call, and reconnectMcpServer refuses a
   * needs-auth server, so the sign-in has to happen in Claude Code's own
   * terminal. The app shows this message.
   */
  async loginMcpServer(name: string): Promise<void> {
    throw new Error(`Claude Code signs in to ${name} from its own terminal: run /mcp there. The Agent SDK has no sign-in call.`);
  }

  /** Rewind files to a specific message UUID (requires file checkpointing) */
  async rewindFiles(uuid: string, dryRun = false) {
    if (this.activeQuery) {
      return this.activeQuery.rewindFiles(uuid, { dryRun });
    }
    return null;
  }

  /**
   * Inject a user message into the running conversation.
   *
   *  'now'   - priority 'now'. The backend aborts the running tool to deliver it.
   *  'next'  - held by SocketAgent until PostToolBatch, whose additionalContext
   *            is inserted after every tool in the batch resolves and before the
   *            next model request. If the turn ends first, the message starts a
   *            seamless follow-up turn. We deliberately do not call streamInput
   *            while Claude is generating: even shouldQuery:false can hit the
   *            SDK's cancellation path at that timing.
   *  'later' - priority 'later'. The backend holds it until the whole task ends.
   *
   * Set `fromUser` only for messages the user typed. Claude is blocked inside
   * the tool call while a question, plan or approval card is open, so a queued
   * message would never be read; it answers those cards instead. A 'next'
   * message also moves long-running tools to the background to get read.
   */
  async injectMessage(
    text: string,
    priority: 'now' | 'next' | 'later' = 'next',
    messageId?: string,
    options: { fromUser?: boolean } = {},
  ): Promise<void> {
    if (!this.isRunning) return;
    // A run whose process is not up yet holds the message until it is.
    const runningQuery = this._replacingProcess ? null : this.activeQuery;
    const atNextBoundary = priority === 'next' || !runningQuery;
    console.log(
      `[Inject] Queuing message (${atNextBoundary ? 'SocketAgent boundary queue' : `priority=${priority}`}):`
      + ` ${text.slice(0, 80)}...`,
    );

    // A resumed chat reports its ID only at init, a second or so into the
    // run. A message injected before then still belongs to the resumed ID,
    // and without a history entry its sender never gets prompt_received.
    const sessionId = this.sessionId || this._resumeSessionId || "";
    // Stable caller IDs let durable external events reuse one
    // transcript/backend identity when delivery is replayed.
    const userMsgUuid = claudeMessageUuid(messageId || crypto.randomUUID());

    // Log injected message to history so it persists across sessions
    if (sessionId) {
      this.send(recordUserPrompt({
        sessionId,
        content: text,
        uuid: userMsgUuid,
        clientMessageId: messageId,
      }));
    }

    if (options.fromUser && priority !== "later" && this._answerOpenQuestionsWithReply(text)) {
      console.log(`[Inject] Message answered the open card`);
      return;
    }

    if (atNextBoundary) {
      this._pendingBoundaryContext.push({ text, uuid: userMsgUuid });
      console.log(`[Inject] Message retained for the next safe boundary`);
      if (options.fromUser) this._makeWayForMessage(userMsgUuid);
      return;
    }

    const userMessage = this._createUserMessage(
      text,
      sessionId,
      userMsgUuid,
      priority,
    );
    const singleMessageStream = async function* () {
      yield userMessage;
    };

    try {
      await runningQuery.streamInput(singleMessageStream());
      console.log(`[Inject] Message injected successfully`);
    } catch (e) {
      console.error(`[Inject] streamInput error: ${e}`);
    }
  }

  private async _runWarmPrompt(
    prompt: string,
    resumeSessionId?: string,
    messageId?: string,
  ): Promise<void> {
    if (!this.activeQuery || !this.activeInputQueue) {
      throw new Error("Claude warm session is not available");
    }
    this._leaveWarmIdle();
    this._isRunning = true;
    this._runStartedAt = new Date().toISOString();
    this._authErrorSent = false;
    this._turnModels.clear();
    if (this._modelBeforeFallback) {
      const restore = this._requestedModel || this._modelBeforeFallback;
      this._modelBeforeFallback = null;
      await this.activeQuery.setModel(restore);
      console.log(`[Model] Restored ${restore} after a refusal fallback for ${this.sessionId || "(pending)"}`);
    }
    this._streamingText.clear();
    this._streamingThinking.clear();
    this._thinkingProgress = null;
    this._lastPreview = "";
    this.onActivity?.();

    const sid = resumeSessionId || this.sessionId || "";
    const userMsgUuid = claudeMessageUuid(messageId || crypto.randomUUID());
    // Pulled after the running flag is set, so a second prompt cannot start alongside.
    const boardTurn = await prepareBoardTurn(sid, this.projectBoardHint, this._boardDigest);
    const turnPromise = this._trackPendingTurn();

    if (sid) {
      this.send(recordUserPrompt({
        sessionId: sid,
        content: prompt,
        uuid: userMsgUuid,
        clientMessageId: messageId,
      }));
    }

    this.activeInputQueue.push(this._createUserMessage(withBoardBlock(prompt, boardTurn), sid, userMsgUuid));
    this._commitBoardTurn(sid, boardTurn);
    console.log(`[WarmIdle] Reusing Claude SDK stream for ${sid || "(pending)"}, prompt chars=${prompt.length}`);
    return turnPromise;
  }

  /** Records that the board block in [turn] went out with this chat's prompt. */
  private _commitBoardTurn(sessionId: string, turn: BoardTurn): void {
    this._boardDigest = turn.digest;
    this._boardDigestUnsaved = !sessionId;
    commitBoardTurn(sessionId, turn.digest);
  }

  private _deferQuerySettings(): void {
    if (!this.activeQuery || this._querySettingsDirty) return;
    this._querySettingsDirty = true;
    if (this.sessionId) {
      const content = "Settings saved for the next prompt. The current Claude run keeps its existing settings. Background tasks must finish or be stopped before the new settings can apply.";
      const uuid = crypto.randomUUID();
      const streamId = `settings:${uuid}`;
      this.send({ type: "text", content, streamId, snapshot: true, finalSnapshot: true, sessionId: this.sessionId });
      appendHistory(this.sessionId, { role: "assistant", content, streamId, uuid, timestamp: new Date().toISOString() });
    }
  }

  /**
   * Waits out a process the next prompt cannot use, either because its
   * settings changed or because it is already closing after sitting idle.
   */
  private async _retireStaleProcess(): Promise<void> {
    if (!this.activeQuery || (!this._querySettingsDirty && !this._idleProcessClosing)) return;
    if (!this._idleProcessClosing && (this._isRunning || this._hasClaudeBackgroundWork())) {
      throw new Error("Claude settings are pending. Finish or stop the current run and background tasks before sending a new prompt.");
    }
    const consumer = this._queryConsumer;
    this._replacingProcess = true;
    this._stopRequested = false;
    try {
      this.activeInputQueue?.close();
      this.activeQuery.close();
      if (consumer) await consumer;
      this.activeQuery = null;
      this.activeInputQueue = null;
      this._idleProcessClosing = false;
    } finally { this._replacingProcess = false; }
    if (this._stopRequested) throw new Error("Claude session aborted");
  }

  async runQuery(
    prompt: string,
    resumeSessionId?: string,
    messageId?: string,
  ): Promise<void> {
    this.connectionFailures.reset();
    this.onBeforeRun?.(resumeSessionId);
    // The SDK stream also remains reusable while a completed root turn waits
    // for background work. A new phone prompt must join that process rather
    // than replacing activeQuery and orphaning its task lifecycle events.
    const boardSessionId = resumeSessionId || this.sessionId || "";
    if (this._boardDigestUnsaved && boardSessionId) {
      commitBoardTurn(boardSessionId, this._boardDigest);
      this._boardDigestUnsaved = false;
    }
    const toolset = chatToolset(boardSessionId, this.projectBoardHint);
    // The SDK fixes a process's tools when it starts. When this
    // chat's optional tools changed, start a fresh process unless background
    // work still needs the old one; the change then arrives on a later turn.
    if (this.activeQuery && this.activeInputQueue && !this._isRunning && this._queryToolset
      && JSON.stringify(this._queryToolset) !== JSON.stringify(toolset) && !this._hasClaudeBackgroundWork()) {
      this._querySettingsDirty = true;
    }
    await this._retireStaleProcess();
    this.onBeforeRun?.(resumeSessionId);
    if (this.activeQuery && this.activeInputQueue && !this._isRunning) {
      return this._runWarmPrompt(prompt, resumeSessionId, messageId);
    }

    if (this._activeSubagents.size > 0 || this._sdkBackgroundTasks.size > 0) {
      this._resetSdkTaskTracking("failed", "Previous Claude SDK process ended", false);
    }
    this.abortController = new AbortController();
    this._stopRequested = false;
    this._unexpectedCancellations = 0;
    this._turnModels.clear();
    const coldModel = this._requestedModel || this._modelBeforeFallback;
    this._modelBeforeFallback = null;
    this._lastThinkingTokensSentAt = 0;
    this._isRunning = true;
    this._runStartedAt = new Date().toISOString();
    this._isWarmIdle = false;
    this._clearWarmIdleTimer();
    this._authErrorSent = false;
    this._streamingText.clear();
    this._streamingThinking.clear();
    this._thinkingProgress = null;
    this._lastPreview = "";
    this.onActivity?.();

    try {
      const boardTurn = await prepareBoardTurn(boardSessionId, this.projectBoardHint, this._boardDigest);
      // Strip CLAUDECODE env var to allow running inside a Claude Code session
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k !== "CLAUDECODE" && v !== undefined) {
          cleanEnv[k] = v;
        }
      }
      // Inject session ID for tools that need to reach the app
      const sid = resumeSessionId || this.sessionId || "";
      if (sid) cleanEnv["CLAUDE_SESSION_ID"] = sid;
      // Enable file checkpointing for rewind support
      cleanEnv["CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"] = "1";
      // Give MCP tool results more time to propagate before stream closes
      cleanEnv["CLAUDE_CODE_STREAM_CLOSE_TIMEOUT"] = "10000";
      // Force-enable prompt suggestions
      cleanEnv["CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION"] = "1";
      // Enable fine-grained tool output streaming (streams bash output incrementally)
      cleanEnv["CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING"] = "1";
      // Enable bash_progress events in tool_progress (SDK only emits in remote/container mode)
      cleanEnv["CLAUDE_CODE_CONTAINER_ID"] = "socketagent";
      // Enable session state change events (idle/running/requires_action)
      cleanEnv["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"] = "1";
      // Newer Claude models hide task/todo tools by default. SocketAgent has a
      // durable task pane for these events, so keep the SDK surface explicit.
      cleanEnv["CLAUDE_CODE_ENABLE_TASKS"] = "1";
      cleanEnv["CLAUDE_CODE_ENABLE_TODO_TOOLS"] = "1";

      // Merge plugin environment variables
      for (const plugin of this.plugins) {
        if (plugin.envVars) {
          Object.assign(cleanEnv, plugin.envVars());
        }
      }

      const appToolContext: AppToolContext = {
        getSessionId: () => this.sessionId || "",
        getDelegationSupervisorSessionId: () =>
          String(
            this._delegationSupervisorSessionId ||
              getSession(this.sessionId || "")?.delegationSupervisorSessionId ||
              this.sessionId ||
              "",
          ),
        getCwd: () => this.cwd,
        getBackend: () => "claude",
        getPermissionMode: () => this.permissionMode,
        send: (msg) => this.send(msg),
        appendHistory: (entry) => {
          if (this.sessionId) return appendHistory(this.sessionId, entry);
        },
        getTtsEngine: () => this._ttsEngine,
        getKokoroVoice: () => this._kokoroVoice,
        getKokoroSpeed: () => this._kokoroSpeed,
        isRunning: () => this._isRunning,
        injectMessage: (text, priority) => this.injectMessage(text, priority),
        onMonitorOutput: (text) => {
        if (!this.onMonitorOutput) return false;
        this.onMonitorOutput(text);
        return true;
      },
        requestTranscriptAccess: (request) => this.askTranscriptAccess(request),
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
        getAbortSignal: () => this.abortController?.signal,
        getProjectBoardHint: () => this.projectBoardHint,
      };
      this._queryToolset = toolset;

      const appToolCalls = this.appToolCalls;
      // Build the MCP server with app-facing tools.
      const appTools = createSdkMcpServer({
        name: "app",
        tools: [
          tool(
            "HtmlPlan",
            HTML_PLAN_TOOL_DESCRIPTION,
            {
              title: z.string().describe("Short descriptive plan title"),
              html: z.string().describe("Complete polished HTML document for the detailed implementation/design plan. SocketAgent preserves and displays this value exactly. Inline assets and HTTPS resources are supported; viewer JavaScript is disabled."),
              plan_id: z.string().optional().describe("Existing plan ID to update. Omit when creating a new plan."),
            },
            async (args, extra) => appToolCalls.run("HtmlPlan", args, extra, appToolContext, (ctx) => handleHtmlPlanTool(ctx, args))
          ),
          tool(
            "BrowserSession",
            BROWSER_SESSION_DESCRIPTION,
            BROWSER_SESSION_INPUT,
            async (args, extra) => appToolCalls.run("BrowserSession", args, extra, appToolContext, (ctx) => handleBrowserSessionTool(ctx, args))
          ),
          tool(
            "Speak",
            "Speak text aloud to the user via text-to-speech. Use this to provide a concise spoken summary of your response. Keep it natural and conversational — no markdown, no code, no formatting. Summarize rather than reading everything verbatim. Only call this once per response. Avoid starting with a very short sentence — lead with a substantial opening sentence so audio playback begins with meaningful content.",
            { text: z.string().describe("The text to speak aloud to the user") },
            async (args, extra) => appToolCalls.run("Speak", args, extra, appToolContext, (ctx) => handleSpeakTool(ctx, args))
          ),
          tool(
            "SendFile",
            "Send a file to the user's mobile device for download. Registers the file so the user can download it on-demand from the app. Use this when the user asks you to send, share, or transfer a file to their phone. NOTE: If this tool returns 'Stream closed' or similar transport error, the file was ALREADY sent successfully — do NOT retry.",
            {
              file_path: z.string().describe("Absolute path to the file to send"),
            },
            async (args, extra) => appToolCalls.run("SendFile", args, extra, appToolContext, (ctx) => handleSendFileTool(ctx, args))
          ),
          tool(
            "RequestSecureInput",
            "Ask the user to enter a credential, API key, token, or other secret through a secure app card. Returns at once without waiting: keep working, and the outcome arrives later in this session as a message starting with [Secure input]. A saved secret goes to a local 0600 file on the server and the message holds only its file path and metadata. Use this instead of asking the user to paste secrets into chat. Not for plain identifiers such as email addresses or usernames; keep those in normal config.",
            {
              label: z.string().describe("Short label for the secret, e.g. OPENAI_API_KEY or GitHub token"),
              reason: z.string().optional().describe("Why you need this secret, shown to the user"),
              envHint: z.string().optional().describe("Suggested environment variable name"),
              scope: z.enum(["session", "project", "global"]).optional().describe("Where to store it. Default: session"),
              timeoutSeconds: z.number().optional().describe("How long the card stays open, 30-86400 seconds. Default: 3600"),
            },
            async (args, extra) => appToolCalls.run("RequestSecureInput", args, extra, appToolContext, (ctx) => handleRequestSecureInputTool(ctx, args))
          ),
          tool(
            "ScheduleReminder",
            "Schedule a reminder notification on the user's mobile device. The notification will fire at the specified time even if the app is backgrounded. Use this when the user asks to be reminded about something at a specific time.",
            {
              title: z.string().describe("Short title for the reminder notification"),
              body: z.string().describe("Optional longer description for the notification body. Use empty string if not needed."),
              scheduledTime: z.string().describe("When to fire the reminder, in ISO 8601 format (e.g. 2026-02-18T15:30:00)"),
            },
            async (args, extra) => appToolCalls.run("ScheduleReminder", args, extra, appToolContext, (ctx) => handleScheduleReminderTool(ctx, args))
          ),
          tool(
            "NotifyUser",
            "Send an immediate notification to the user's mobile device. Use this when the user needs to know about an important result, especially from quiet scheduled tasks. Do not use for routine success messages unless the user explicitly asked to be notified.",
            {
              title: z.string().describe("Short notification title"),
              body: z.string().describe("Optional notification body. Use empty string if not needed."),
            },
            async (args, extra) => appToolCalls.run("NotifyUser", args, extra, appToolContext, (ctx) => handleNotifyUserTool(ctx, args))
          ),
          ...(toolset.callUser ? [
            tool(
              "CallUser",
              CALL_USER_TOOL_DESCRIPTION,
              CALL_USER_TOOL_INPUT,
              async (args, extra) => appToolCalls.run("CallUser", args, extra, appToolContext, (ctx) => handleCallUserTool(ctx, args))
            ),
          ] : []),
          tool(
            "ScheduleTask",
            "Schedule a Claude or Codex prompt to run automatically at a future time. Creates a new session in the specified directory and executes the prompt when the scheduled time arrives. The server runs 24/7 so the task will execute even if the app is closed. Use this when the user wants to defer a task to run later. Supports provider, model, effort, permission, recurrence, and session-reuse settings. With inSession, the prompt instead arrives in this session as a message when due, so this agent follows up itself with its full context and no separate run.",
            {
              name: z.string().optional().describe("Short human-readable label for the task, used in task lists and notifications"),
              prompt: z.string().describe("The prompt/instructions for Claude to execute at the scheduled time"),
              cwd: z.string().optional().describe("Working directory for the scheduled run (absolute path). Required unless inSession."),
              backend: z.enum(BACKENDS).optional().describe("Agent provider. Defaults to Claude."),
              model: z.string().optional().describe("Provider model ID. Omit to use the provider default."),
              effort: z.enum(["minimal", "low", "medium", "high", "max", "xhigh", "ultra"]).optional().describe("Reasoning effort for the scheduled run."),
              permissionMode: z.enum(["plan", "default", "auto", "acceptEdits", "bypassPermissions", "superYolo"]).optional().describe("Sandbox/permission mode for the scheduled run. It cannot be above your own."),
              scheduledTime: z.string().describe("When to run the task, in ISO 8601 format (e.g. 2026-03-13T09:00:00)"),
              recurrenceType: z.enum(["once", "daily", "weekly", "monthly", "custom"]).optional().describe("How often to repeat. Default: once (no recurrence)"),
              customIntervalMs: z.number().optional().describe("Custom interval in milliseconds (custom only, at least 60000)"),
              daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().describe("Weekly only: weekdays to run on, 0=Sunday to 6=Saturday. Default: the scheduled time's weekday"),
              reuseSession: z.boolean().optional().describe("If true and recurring, start each occurrence in a fresh session with summaries from the two most recent runs"),
              linkToSession: z.boolean().optional().describe("If true, link to this session and automatically return each run result here so this agent can continue. The task still runs independently. Omit or false for a standalone task."),
              inSession: z.boolean().optional().describe("If true, start no run: when due, send the prompt into this session as a message so this agent handles it here, for example a follow-up to check a reply. Backend, model, effort, permission and reuseSession are ignored."),
              notificationMode: z.enum(["completion", "quiet"]).optional().describe("completion sends the normal completion notification. quiet sends no automatic notifications; the scheduled agent must call NotifyUser if the user should be alerted."),
            },
            async (args, extra) => appToolCalls.run("ScheduleTask", args, extra, appToolContext, (ctx) => handleScheduleTaskTool(ctx, args)),
          ),
          ...(toolset.taskBatch ? [
            tool(
              "TaskBatch",
              "Manage SocketAgent session working tasks in bulk. Use one call for two or more task changes instead of repeatedly calling TaskCreate or TaskUpdate. Modes: replace the managed task set, upsert several tasks, delete several IDs, clear completed tasks, or list the managed set. Native Claude tasks remain untouched.",
              {
                mode: z.enum(["replace", "upsert", "delete", "clear_completed", "list"]).describe("Bulk operation to perform"),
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
              async (args, extra) => appToolCalls.run("TaskBatch", args, extra, appToolContext, (ctx) => handleTaskBatchTool(ctx, args))
            ),
          ] : []),
          ...(toolset.projectBoard ? [
            tool(
              "ProjectBoard",
              PROJECT_BOARD_TOOL_DESCRIPTION,
              PROJECT_BOARD_TOOL_INPUT,
              async (args, extra) => appToolCalls.run("ProjectBoard", args, extra, appToolContext, (ctx) => handleProjectBoardTool(ctx, args)),
            ),
          ] : []),
          tool(
            "AgentSession",
            AGENT_SESSION_TOOL_DESCRIPTION,
            {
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
            async (args, extra) => appToolCalls.run("AgentSession", args, extra, appToolContext, (ctx) => handleAgentSessionTool(ctx, args))
          ),
          tool(
            "Computers",
            COMPUTERS_TOOL_DESCRIPTION,
            COMPUTERS_TOOL_INPUT,
            async (args, extra) => appToolCalls.run("Computers", args, extra, appToolContext, (ctx) => handleComputersTool(ctx, args))
          ),
          tool(
            "Remember",
            REMEMBER_TOOL_DESCRIPTION,
            {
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
            async (args, extra) => appToolCalls.run("Remember", args, extra, appToolContext, (ctx) => handleRememberTool(ctx, args))
          ),
          tool(
            "Monitor",
            "Monitor background process output. Two modes:\n1. Start a NEW background process with monitoring: provide command + description.\n2. Toggle monitoring on/off for an EXISTING background task: provide taskId.\nWhen monitoring is on, process output is debounced (5s batching) and delivered to you automatically so you can react. Timeout stops monitoring only — the process keeps running. To stop the process itself, use the existing task stop mechanism.",
            {
              command: z.string().optional().describe("Shell command to run in background with monitoring enabled (spawn mode)"),
              description: z.string().optional().describe("Human-readable description of what this process does"),
              timeoutSeconds: z.number().optional().describe("Auto-stop monitoring after N seconds (process keeps running)"),
              taskId: z.string().optional().describe("Existing background task ID to toggle monitoring for (toggle mode)"),
              enabled: z.boolean().optional().describe("Enable (true) or disable (false) monitoring. Default: true"),
            },
            async (args) => {
              // Monitor-owned commands run in the durable worker. Existing
              // background task IDs keep the legacy output-file tailer.
              if (args.command || args.taskId?.startsWith("monitor-")) {
                return handleMonitorTool(appToolContext, args);
              }
              try {
                const isSpawn = !!args.command;
                const isToggle = !!args.taskId && !args.command;

                if (!isSpawn && !isToggle) {
                  return { content: [{ type: "text" as const, text: "Monitor requires either 'command' (spawn mode) or 'taskId' (toggle mode)." }], isError: true };
                }

                if (isToggle) {
                  // ── Toggle mode: enable/disable monitoring on an existing background task ──
                  const taskId = args.taskId!;
                  const enabled = args.enabled !== false;

                  if (!enabled) {
                    if (this._monitoredTasks.has(taskId)) {
                      this._cleanupMonitor(taskId, true);
                      return { content: [{ type: "text" as const, text: `Monitoring disabled for task ${taskId}. Process continues running.` }] };
                    }
                    return { content: [{ type: "text" as const, text: `Task ${taskId} is not being monitored.` }] };
                  }

                  if (this._monitoredTasks.has(taskId)) {
                    return { content: [{ type: "text" as const, text: `Already monitoring task ${taskId}.` }] };
                  }

                  // Look up the output file for this task
                  const outputFile = this._taskOutputFiles.get(taskId);
                  if (!outputFile) {
                    // Also check by toolUseId (app sends toolUseId, SDK uses taskId)
                    let foundTaskId: string | undefined;
                    for (const [tid, tuid] of this._taskIdToToolUseId.entries()) {
                      if (tuid === taskId) { foundTaskId = tid; break; }
                    }
                    if (foundTaskId && this._taskOutputFiles.has(foundTaskId)) {
                      // Re-call with the correct SDK taskId
                      const realOutputFile = this._taskOutputFiles.get(foundTaskId)!;
                      const desc = args.description || `Task ${foundTaskId}`;
                      const monitorState: MonitorState = {
                        monitoring: true,
                        description: desc,
                        outputFile: realOutputFile,
                        lastSize: 0,
                        readerInterval: null,
                        debounceTimer: null,
                        outputBuffer: [],
                        timeoutTimer: null,
                        timeoutSeconds: args.timeoutSeconds || null,
                      };
                      this._monitoredTasks.set(foundTaskId, monitorState);
                      this._startMonitorReader(foundTaskId);
                      if (args.timeoutSeconds) {
                        monitorState.timeoutTimer = setTimeout(() => {
                          console.log(`[Monitor] Timeout reached for ${foundTaskId}`);
                          this._cleanupMonitor(foundTaskId!, true);
                        }, args.timeoutSeconds * 1000);
                      }
                      this.send({ type: "monitor_started", taskId: foundTaskId, description: desc, monitoring: true, sessionId: this.sessionId || "" });
                      return { content: [{ type: "text" as const, text: `Monitoring enabled for task ${foundTaskId}.${args.timeoutSeconds ? ` Timeout: ${args.timeoutSeconds}s.` : ""}` }] };
                    }
                    return { content: [{ type: "text" as const, text: `No output file found for task ${taskId}. The task may not be a backgrounded bash command, or it may have already completed.` }], isError: true };
                  }

                  const desc = args.description || `Task ${taskId}`;
                  const monitorState: MonitorState = {
                    monitoring: true,
                    description: desc,
                    outputFile,
                    lastSize: 0,
                    readerInterval: null,
                    debounceTimer: null,
                    outputBuffer: [],
                    timeoutTimer: null,
                    timeoutSeconds: args.timeoutSeconds || null,
                  };
                  this._monitoredTasks.set(taskId, monitorState);
                  this._startMonitorReader(taskId);
                  if (args.timeoutSeconds) {
                    monitorState.timeoutTimer = setTimeout(() => {
                      console.log(`[Monitor] Timeout reached for ${taskId}`);
                      this._cleanupMonitor(taskId, true);
                    }, args.timeoutSeconds * 1000);
                  }
                  this.send({ type: "monitor_started", taskId, description: desc, monitoring: true, sessionId: this.sessionId || "" });
                  return { content: [{ type: "text" as const, text: `Monitoring enabled for task ${taskId}.${args.timeoutSeconds ? ` Timeout: ${args.timeoutSeconds}s.` : ""}` }] };
                }

                // ── Spawn mode: start a new background process with monitoring ──
                const command = args.command!;
                const description = args.description || command.slice(0, 60);
                const taskId = `monitor-${crypto.randomUUID().slice(0, 8)}`;
                const outputFile = `/tmp/claude-monitor-${taskId}.log`;
                const syntheticToolUseId = `monitor-${taskId}`;

                console.log(`[Monitor] Spawning: ${command} → ${outputFile}`);

                // Create output file and spawn process
                const fd = fs.openSync(outputFile, "w");
                const child = spawn(command, [], {
                  shell: true,
                  detached: true,
                  stdio: ["ignore", fd, fd],
                  cwd: this.cwd,
                  windowsHide: true,
                });
                child.unref();
                fs.closeSync(fd);

                // Register in task tracking so it appears in the task pane
                this._taskIdToToolUseId.set(taskId, syntheticToolUseId);
                this._taskOutputFiles.set(taskId, outputFile);

                // Create monitor state
                const monitorState: MonitorState = {
                  monitoring: true,
                  description,
                  outputFile,
                  lastSize: 0,
                  readerInterval: null,
                  debounceTimer: null,
                  outputBuffer: [],
                  timeoutTimer: null,
                  timeoutSeconds: args.timeoutSeconds || null,
                  process: child,
                };
                this._monitoredTasks.set(taskId, monitorState);
                this._startMonitorReader(taskId);

                // Set timeout if specified
                if (args.timeoutSeconds) {
                  monitorState.timeoutTimer = setTimeout(() => {
                    console.log(`[Monitor] Timeout reached for ${taskId}`);
                    this._cleanupMonitor(taskId, true);
                  }, args.timeoutSeconds * 1000);
                }

                // Notify app about the new task + monitoring state
                this.send({ type: "task_started", taskId, toolUseId: syntheticToolUseId, description, taskType: "monitor", sessionId: this.sessionId || "" });
                this.send({ type: "monitor_started", taskId, description, monitoring: true, command, sessionId: this.sessionId || "" });

                // Listen for process exit
                child.on("exit", (code, signal) => {
                  console.log(`[Monitor] Process ${taskId} exited: code=${code} signal=${signal}`);
                  const state = this._monitoredTasks.get(taskId);
                  if (state) {
                    // Stop reader and flush remaining output
                    this._stopMonitorReader(taskId);
                    // Read any remaining output from file
                    try {
                      if (fs.existsSync(outputFile)) {
                        const stat = fs.statSync(outputFile);
                        if (stat.size > state.lastSize) {
                          const fd2 = fs.openSync(outputFile, "r");
                          const buf = Buffer.alloc(stat.size - state.lastSize);
                          fs.readSync(fd2, buf, 0, buf.length, state.lastSize);
                          fs.closeSync(fd2);
                          const remaining = buf.toString("utf8").split("\n").filter(l => l.length > 0);
                          if (remaining.length > 0) state.outputBuffer.push(...remaining);
                        }
                      }
                    } catch {}

                    // Flush buffer + send final exit message
                    if (state.outputBuffer.length > 0) {
                      this._flushMonitorBuffer(taskId);
                    }

                    const exitMsg = `[Monitor: "${description}" (${taskId})] Process exited with code ${code ?? "unknown"} (signal: ${signal || "none"})`;
                    if (this._isRunning && this.activeQuery) {
                      this.injectMessage(exitMsg, 'next').catch(() => {});
                    } else if (this.onMonitorOutput) {
                      this.onMonitorOutput(exitMsg);
                    }

                    // Clean up (don't flush again)
                    this._cleanupMonitor(taskId, false);
                  }

                  // Clean up task tracking
                  this._taskIdToToolUseId.delete(taskId);
                  this._taskOutputFiles.delete(taskId);

                  // Notify app task completed
                  this.send({
                    type: "task_notification",
                    taskId,
                    status: code === 0 ? "completed" : "failed",
                    summary: `Process exited with code ${code ?? "unknown"}`,
                    sessionId: this.sessionId || "",
                  });
                });

                return { content: [{ type: "text" as const, text: `Process started and monitoring enabled. Task ID: ${taskId}. PID: ${child.pid || "unknown"}.${args.timeoutSeconds ? ` Monitoring timeout: ${args.timeoutSeconds}s.` : ""}` }] };
              } catch (e: unknown) {
                console.error(`[Monitor] Error: ${claudeErrorMessage(e)}`, e instanceof Error ? e.stack : undefined);
                return { content: [{ type: "text" as const, text: `Monitor error: ${claudeErrorMessage(e)}` }], isError: true };
              }
            }
          ),
        ],
      });

      // Prepend tool context to the first prompt in a session
      const ttsInstruction = this._ttsEnabled
        ? `\n\nIMPORTANT: Text-to-speech is enabled. Before writing your final text response, you MUST call the Speak tool with a concise, natural spoken summary. Keep it brief and conversational — don't read code, URLs, or markdown aloud. If your response is short and simple, speak it nearly verbatim. If it's long or technical, summarize the key points. Always still write your full text response after speaking.`
        : "";

      // Collect plugin tool context fragments
      let pluginContext = "";
      for (const plugin of this.plugins) {
        if (plugin.toolContextFragment) {
          const fragment = plugin.toolContextFragment();
          if (fragment) pluginContext += "\n" + fragment;
        }
      }

      const secureInputInventory = secureInputInventoryForAgent(this.sessionId || undefined, this.cwd);
      const toolContext = `${buildSocketAgentIntegrationInstructions({
        mcpServerName: "app",
        toolNames: [
          "HtmlPlan",
          "BrowserSession",
          "SendFile",
          "RequestSecureInput",
          "Speak",
          "ScheduleReminder",
          "NotifyUser",
          ...(toolset.callUser ? ["CallUser"] : []),
          "ScheduleTask",
          ...(toolset.taskBatch ? ["TaskBatch"] : []),
          ...(toolset.projectBoard ? ["ProjectBoard"] : []),
          "AgentSession",
          "Computers",
          "Remember",
          "Monitor",
          "SearchSkills",
          "ReadSkill",
        ],
        secureInventory: secureInputInventory,
        monitorToolReference: "mcp__app__Monitor",
      })}${ttsInstruction}${pluginContext}`;

      const resumeTarget = resumeSessionId || this.sessionId || undefined;

      // Consume resumeSessionAt (conversation rewind point)
      const resumeAt = this._resumeSessionAt;
      this._resumeSessionAt = undefined;

      // Pre-assign a UUID for this user message so we can wire up rewind support
      // immediately, without waiting for the SDK to echo it back. (Recent SDK versions stopped
      // emitting a `user` message echo for string prompts; we control the UUID here
      // and pass it via streaming-input mode so it lands in the SDK transcript with
      // the same ID we hand to the app.)
      const userMsgUuid = claudeMessageUuid(messageId || crypto.randomUUID());
      this._turnCorrelation = {};
      const promptSessionId = resumeTarget || this.sessionId || "";
      const transferContext = this._pendingTransferContext;
      const nativePrompt = withBoardBlock(transferContext
        ? `<socketagent_session_handoff>\n${transferContext}\n</socketagent_session_handoff>\n\nCurrent user message:\n${prompt}`
        : prompt, boardTurn);
      const promptStream = new ClaudeInputQueue();
      this.activeInputQueue = promptStream;
      promptStream.push(this._createUserMessage(nativePrompt, promptSessionId, userMsgUuid));
      this._commitBoardTurn(promptSessionId, boardTurn);
      // Validate and persist resumed-session history before query() launches a
      // Claude subprocess. A corrupt crash snapshot must not strand an orphan.
      // SocketAgent's restart continuation reaches the model but is not one of
      // the user's turns, so it is never written to history. Marking it logged
      // also keeps the late-session_id fallback below from writing it.
      let promptLogged = isRestartContinuationPrompt(prompt);
      if (!promptLogged && (this.sessionId || resumeSessionId)) {
        const sid = this.sessionId || resumeSessionId || "";
        this.send(recordUserPrompt({
          sessionId: sid,
          content: prompt,
          uuid: userMsgUuid,
          clientMessageId: messageId,
        }));
        promptLogged = true;
      }

      console.log(`Starting query: resume=${resumeTarget || 'none'}${resumeAt ? ` resumeAt=${resumeAt}` : ''}, effort=${this._effort}, thinking=${JSON.stringify(this._thinking)}, prompt chars=${prompt.length}, uuid=${userMsgUuid}, cwd=${this.cwd}`);

      const initialPermissionMode = this._permissionMode || "bypassPermissions";

      const q = this.activeQuery = query({
        prompt: promptStream,
        options: {
          cwd: this.cwd,
          ...(this._additionalDirectories.length ? { additionalDirectories: this._additionalDirectories } : {}),
          ...claudeExecutableQueryOptions(),
          permissionMode: initialPermissionMode,
          // Lets the user switch to Yolo later in the session; without it the
          // Claude process the SDK starts refuses
          // setPermissionMode("bypassPermissions") unless the session started
          // in that mode. It does not bypass anything itself.
          allowDangerouslySkipPermissions: true,
          includePartialMessages: true,
          includeHookEvents: true,
          // Complete subagent messages carry parent_tool_use_id. Forward their
          // text/thinking so the app can render the nested transcript instead
          // of receiving only otherwise-contextless child tool cards.
          forwardSubagentText: true,
          resume: resumeTarget,
          resumeSessionAt: resumeAt,
          abortController: this.abortController,
          effort: this._effort,
          thinking: this._thinking,
          ...(coldModel ? { model: coldModel } : {}),
          systemPrompt: { type: "preset", preset: "claude_code", append: this._appendSystemPrompt ? toolContext + '\n\n' + this._appendSystemPrompt : toolContext },
          tools: { type: "preset", preset: "claude_code" },
          disallowedTools: claudeDisallowedTools(this._disallowedTools),
          settings: this.claudeFlagSettings(),
          enableFileCheckpointing: true,
          promptSuggestions: true,
          agentProgressSummaries: true,
          perTaskStopAffordance: true,
          toolConfig: { askUserQuestion: { previewFormat: 'markdown' } },
          settingSources: ["user", "project", "local"],
          mcpServers: (() => {
            const servers: Record<string, McpServerConfig> = { "app": appTools };
            for (const plugin of this.plugins) {
              if (plugin.mcpServers) Object.assign(servers, plugin.mcpServers());
            }
            return servers;
          })(),
          allowedTools: (() => {
            const tools = ["mcp__app__*", ...CLAUDE_TASK_TOOLS];
            for (const plugin of this.plugins) {
              if (plugin.allowedTools) tools.push(...plugin.allowedTools());
            }
            return tools;
          })(),
          env: cleanEnv,
          hooks: {
            PreToolUse: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "PreToolUse") return { continue: true };
                this._memoryWatcher().prime();
                const toolName = input.tool_name || "";
                const toolInput = isRecord(input.tool_input) ? input.tool_input : {};

                // Run plugin interceptors
                const sessionCtx = this.getSessionContext();
                let pluginAllowed = false;
                console.log(`[Hook] PreToolUse: tool=${toolName} plugins=${this.plugins.length} cmd chars=${toolName === 'Bash' ? String(toolInput.command || '').length : 0}`);
                for (const plugin of this.plugins) {
                  if (plugin.canUseToolInterceptor) {
                    console.log(`[Hook] Running plugin interceptor: ${plugin.name || 'unnamed'}`);
                    const result = await plugin.canUseToolInterceptor(toolName, toolInput, sessionCtx);
                    console.log(`[Hook] Plugin result: ${JSON.stringify(result)?.slice(0, 200)}`);
                    if (result !== null && result !== undefined) {
                      if (result.behavior === "deny") {
                        console.log(`[Hook] PreToolUse DENIED by plugin: ${toolName}`);
                        return {
                          hookSpecificOutput: {
                            hookEventName: "PreToolUse",
                            permissionDecision: "deny",
                            permissionDecisionReason: result.message || "Blocked by plugin",
                          },
                        };
                      }
                      // Plugin explicitly allowed — continue to bash wrapping check
                      console.log(`[Hook] PreToolUse ALLOWED by plugin: ${toolName}`);
                      pluginAllowed = true;
                      break;
                    }
                  }
                }

                // Stop our file watcher before TaskOutput reads the same file
                if (toolName === "TaskOutput") {
                  console.log(`[Hook] PreToolUse TaskOutput — stopping bash watcher to avoid conflict`);
                  this._stopBashWatcher();
                  return { continue: true };
                }

                // Wrap Bash commands with tee for live streaming output
                if (toolName === "Bash" && toolInput.command) {
                  const toolUseId = input.tool_use_id || "unknown";
                  let wrapped: string;
                  try {
                    const capture = wrapBashForCapture(String(toolInput.command), toolUseId);
                    wrapped = capture.command;
                    if (capture.filtered) this._filteredBashToolUseIds.add(toolUseId);
                  } catch (err) {
                    // No capture file means no live output, but the command still runs.
                    console.warn(`[Hook] Bash capture unavailable for ${toolUseId}: ${String(err)}`);
                    return { continue: true };
                  }
                  console.log(`[Hook] Bash tee: toolUseId=${toolUseId} outFile=${bashCapturePath(toolUseId)}`);
                  const result = {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse" as const,
                      updatedInput: { ...toolInput, command: wrapped },
                    },
                  };
                  console.log(`[Hook] Bash returning updatedInput command length=${wrapped.length}`);
                  return result;
                }

                // No modification needed — allow
                if (pluginAllowed) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "allow",
                    },
                  };
                }
                return { continue: true };
              }],
            }],
            PostToolUse: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "PostToolUse") return { continue: true };
                try {
                  const toolName = String(input.tool_name || "");
                  const toolInput = isRecord(input.tool_input)
                    ? input.tool_input
                    : {};
                  const toolResponse = isRecord(input.tool_response)
                    ? input.tool_response
                    : {};
                  if (toolName === "TaskCreate") {
                    const task = isRecord(toolResponse.task)
                      ? toolResponse.task
                      : {};
                    this._publishClaudeTaskUpdate({
                      taskId: String(task.id || ""),
                      subject: String(task.subject || toolInput.subject || ""),
                      description: String(toolInput.description || "") || undefined,
                      status: "pending",
                    });
                  } else if (toolName === "TaskUpdate" && toolResponse.success !== false) {
                    const status = String(
                      (isRecord(toolResponse.statusChange) ? toolResponse.statusChange.to : undefined)
                      || toolInput.status
                      || "",
                    );
                    this._publishClaudeTaskUpdate({
                      taskId: String(toolResponse.taskId || toolInput.taskId || ""),
                      subject: String(toolInput.subject || "") || undefined,
                      status: status === "pending"
                        || status === "in_progress"
                        || status === "completed"
                        || status === "deleted"
                        ? status
                        : undefined,
                    });
                  } else if (toolName === "TaskGet" && isRecord(toolResponse.task)) {
                    const task = toolResponse.task;
                    this._publishClaudeTaskUpdate({
                      taskId: String(task.id || ""),
                      subject: String(task.subject || ""),
                      description: String(task.description || "") || undefined,
                      teammateName: String(task.owner || "") || undefined,
                      status: claudeTaskStatus(task.status),
                    });
                  } else if (toolName === "TaskList" && Array.isArray(toolResponse.tasks)) {
                    this._publishClaudeTaskSnapshot(toolResponse.tasks);
                  }
                } catch (error) {
                  console.warn(`[Hook] Failed to persist Claude task state: ${error}`);
                }
                this._publishMemoryChanges();
                return { continue: true };
              }],
            }],
            PostToolBatch: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "PostToolBatch") return { continue: true };
                // Subagent batches belong to their own context. Only feed
                // phone-authored context into the main thread.
                if (input.agent_id) return { continue: true };
                const pending = this._takePendingBoundaryContext();
                if (pending.length === 0) return { continue: true };
                console.log(
                  `[Inject] Delivering ${pending.length} queued message(s) through PostToolBatch`,
                );
                return {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: "PostToolBatch" as const,
                    additionalContext: formatClaudeBoundaryContext(pending),
                  },
                };
              }],
            }],
            SubagentStart: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "SubagentStart") return { continue: true };
                try {
                  const agentId = input.agent_id || "";
                  const agentType = input.agent_type || "";
                  console.log(`[Hook] SubagentStart: agentId=${agentId} type=${agentType}`);
                } catch {}
                return { continue: true };
              }],
            }],
            SubagentStop: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "SubagentStop") return { continue: true };
                try {
                  const agentId = input.agent_id || "";
                  const agentType = input.agent_type || "";
                  console.log(`[Hook] SubagentStop: agentId=${agentId} type=${agentType}`);
                } catch {}
                return { continue: true };
              }],
            }],
            SessionStart: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "SessionStart") return { continue: true };
                try {
                  const source = input.source || "unknown";
                  const model = input.model || "";
                  const agentType = input.agent_type || "";
                  console.log(`[Hook] SessionStart: source=${source} model=${model} agentType=${agentType}`);
                  // Claude Code fires this after every compaction. The session
                  // continues, so it gets the compaction marker, not a card.
                  if (source === "compact") return { continue: true };
                  // Display only. A refusal fallback reports the fallback model
                  // here, and saving it would pin the session to that model.
                  if (model) this._sessionModel = model;
                  this.send({
                    type: "session_lifecycle",
                    event: "start",
                    source,
                    model: model || undefined,
                    agentType: agentType || undefined,
                    sessionId: this.sessionId || "",
                  });
                  // Persist in history for restore on session resume
                  if (this.sessionId) {
                    appendHistory(this.sessionId, {
                      role: "assistant",
                      content: `[session_lifecycle:start:${source}${model ? ':' + model : ''}]`,
                      timestamp: new Date().toISOString(),
                    });
                  }
                } catch {}
                return { continue: true };
              }],
            }],
            SessionEnd: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "SessionEnd") return { continue: true };
                try {
                  const reason = input.reason || "unknown";
                  console.log(`[Hook] SessionEnd: reason=${reason}`);
                  this.send({
                    type: "session_lifecycle",
                    event: "end",
                    reason,
                    sessionId: this.sessionId || "",
                  });
                  // Persist in history for restore on session resume
                  if (this.sessionId) {
                    appendHistory(this.sessionId, {
                      role: "assistant",
                      content: `[session_lifecycle:end:${reason}]`,
                      timestamp: new Date().toISOString(),
                    });
                  }
                } catch {}
                return { continue: true };
              }],
            }],
            TaskCreated: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "TaskCreated") return { continue: true };
                try {
                  const taskId = input.task_id || "";
                  const subject = input.task_subject || "";
                  const description = input.task_description || "";
                  const teammateName = input.teammate_name || "";
                  console.log(`[Hook] TaskCreated: id=${taskId} subject=${subject}`);
                  this._publishClaudeTaskUpdate({
                    taskId,
                    subject,
                    description: description || undefined,
                    teammateName: teammateName || undefined,
                    status: "pending",
                  });
                } catch {}
                return { continue: true };
              }],
            }],
            TaskCompleted: [{
              hooks: [async (input) => {
                if (input.hook_event_name !== "TaskCompleted") return { continue: true };
                try {
                  const taskId = input.task_id || "";
                  const subject = input.task_subject || "";
                  const description = input.task_description || "";
                  const teammateName = input.teammate_name || "";
                  console.log(`[Hook] TaskCompleted: id=${taskId} desc chars=${description?.length ?? 0}`);
                  this._publishClaudeTaskUpdate({
                    taskId,
                    subject,
                    description: description || undefined,
                    teammateName: teammateName || undefined,
                    status: "completed",
                  });
                } catch {}
                return { continue: true };
              }],
            }],
          },
          stderr: (data: string) => {
            const trimmed = data.trimEnd();
            if (trimmed) {
              // Filter out SDK internal errors (stream closing race conditions).
              // The CLI dumps multi-line source context between the header and the
              // trailing `error: Stream closed`, so we match across newlines.
              if (/Error in hook callback.*Stream closed/is.test(trimmed)
                  || /^error: Stream closed\b[\s\S]*at sendRequest/i.test(trimmed)) {
                console.warn(`[Claude stderr] (suppressed SDK hook error) ${trimmed.slice(0, 100)}`);
                return;
              }
              console.error(`[Claude stderr] ${trimmed}`);
              // Forward stderr as streaming tool output to the app
              this.send({
                type: "tool_stderr",
                content: trimmed,
                sessionId: this.sessionId || "",
              });
            }
          },
          canUseTool: async (toolName, input, { signal, suggestions, blockedPath, decisionReason, toolUseID, agentID }) => {
            console.log(`canUseTool called: ${toolName}${agentID ? ` (agent: ${agentID})` : ''}${decisionReason ? ` reason: ${decisionReason}` : ''}`);

            // NOTE: Plugin interceptors run in PreToolUse hook (not here).
            // Even bypass mode can reach this callback through explicit ask rules.
            if (signal?.aborted) return { behavior: "deny" as const, message: "Request cancelled" };

            if (toolName === "AskUserQuestion") {
              return this._askClaudeQuestion(input, signal, agentID, decisionReason);
            }

            // Intercept ExitPlanMode — show plan to user for approval
            if (toolName === "ExitPlanMode") {
              // Use planFilePath from SDK input (v0.2.76+), fall back to directory search
              const planFilePath = typeof input.planFilePath === "string" ? input.planFilePath : undefined;
              let planContent = "";
              try {
                if (planFilePath && fs.existsSync(planFilePath)) {
                  planContent = fs.readFileSync(planFilePath, "utf-8");
                  console.log(`[Plan] Read plan from SDK planFilePath: ${planFilePath}`);
                } else {
                  // Fallback: search plans directory for most recent .md file
                  const homeDir = process.env.HOME || os.homedir();
                  const plansDir = path.join(homeDir, ".claude", "plans");
                  if (fs.existsSync(plansDir)) {
                    const files = fs.readdirSync(plansDir)
                      .filter(f => f.endsWith(".md"))
                      .map(f => ({
                        name: f,
                        mtime: fs.statSync(path.join(plansDir, f)).mtimeMs,
                      }))
                      .sort((a, b) => b.mtime - a.mtime);
                    if (files.length > 0) {
                      planContent = fs.readFileSync(
                        path.join(plansDir, files[0].name), "utf-8"
                      );
                    }
                  }
                }
              } catch (e) {
                console.error(`[Plan] Error reading plan file: ${e}`);
              }

              return this._requestClaudePlanApproval(planContent, input, signal);
            }

            return this._requestClaudeToolApproval(toolName, input, signal, decisionReason);
          },
          supportedDialogKinds: messageId ? ["resume_return"] : [],
          onUserDialog: (request, { signal }) => handleClaudeResumeDialog(request, signal, async (question) => {
            const questionId = createInteractiveRequestId("resume_context");
            const message: ServerMessage = {
              type: "question", questionId, sessionId: this.sessionId || resumeSessionId || "",
              questions: [question],
            };
            if (this.sessionId || resumeSessionId) appendHistory((this.sessionId || resumeSessionId)!, {
              role: "question", content: "", questionId, questions: [question],
              timestamp: new Date().toISOString(),
            });
            const waiting = this._waitForQuestion(questionId, message, signal);
            this.send(message);
            const answers = await waiting;
            if (!answers) this.abortController?.abort();
            else this.send({ type: "question_answered", questionId,
              sessionId: this.sessionId || resumeSessionId || "", answers });
            return answers;
          }),
          onElicitation: (request, { signal }) => this._handleClaudeElicitation(request, signal),
        },
      });
      this._querySettingsDirty = false;
      this._pendingTransferContext = null;
      if (transferContext) {
        const transferSessionId = this.sessionId || this.replacesSessionId || resumeTarget;
        if (transferSessionId) clearSessionPendingHandoffContext(transferSessionId);
      }

      let currentText = "";
      let sawMainAssistantText = false;
      let lastResultContent = "";
      const now = () => new Date().toISOString();

      // SDK event persistence: coalesce content block deltas independently for
      // the main agent and every concurrently streaming subagent.
      const sdkBlocks = new Map<string, {
        text: string;
        index: number | null;
        type: string | null;
        toolName: string | null;
        toolUseId: string | null;
        deltaCount: number;
      }>();

      // Track per-turn usage from stream events to get current context size
      let lastTurnInputTokens = 0;
      let lastTurnOutputTokens = 0;
      let lastTurnCacheReadTokens = 0;
      let lastTurnCacheCreateTokens = 0;

      const initialTurnPromise = this._trackPendingTurn();

      const consumeQuery = async () => {
        try {
          for await (const message of q) {
        const rawMessage: Record<string, unknown> = message;
        const nativeParentToolUseId = typeof rawMessage.parent_tool_use_id === "string" ? rawMessage.parent_tool_use_id : null;
        // The SDK sent something, so a previously claimed queued turn is
        // making progress after all — the stale-continuation watchdog no
        // longer applies to this wait.
        if (this._staleContinuationTimer) {
          clearTimeout(this._staleContinuationTimer);
          this._staleContinuationTimer = null;
        }
        if (!nativeParentToolUseId) {
          const correlation = claudeTurnCorrelation(message);
          if (correlation.triggerUserMessageUuid) this._turnCorrelation = correlation;
        }
        // Debug: log all message types to understand SDK event flow
        const msgType = message.type;
        const subtype = ("subtype" in message ? message.subtype : message.type === "stream_event" ? message.event.type : "");
        if (msgType === 'stream_event') {
          const evt = message.event;
          if (evt?.type && evt.type !== 'content_block_delta' && evt.type !== 'message_start' && evt.type !== 'message_delta') {
            console.log(`[SDK stream] event=${evt.type} ${JSON.stringify(evt).slice(0, 200)}`);
          }
        } else if (msgType === 'tool_progress') {
          const tp = message;
          console.log(`[SDK msg] type=tool_progress tool=${tp.tool_name} elapsed=${tp.elapsed_time_seconds}s id=${tp.tool_use_id}`);
        } else {
          console.log(`[SDK msg] type=${msgType} subtype=${subtype}`);
        }

        if (message.type === "assistant") {
          this._retractClaudeMessages(message.supersedes);
          const usedModel = message.message.model;
          if (usedModel && usedModel !== "<synthetic>") {
            this._turnModels.add(usedModel);
            if (this.sessionId && !message.parent_tool_use_id) noteSessionModel(this.sessionId, usedModel);
          }
        }
        if (message.type === "system" && message.subtype === "model_refusal_fallback") {
          this._retractClaudeMessages(message.retracted_message_uuids);
          this._noteRefusalFallback(message);
        }
        if (message.type === "system" && message.subtype === "model_refusal_no_fallback" && this.sessionId) {
          const version = claudeModelVersion(message.original_model);
          const category = message.api_refusal_category ? ` (${message.api_refusal_category})` : "";
          this.send(recordModelNotice(this.sessionId, "refusal",
            `${version ? claudeVersionLabel(version) : message.original_model} safeguards stopped this turn${category}. No other model answered.`));
        }
        if (message.type === "conversation_reset") {
          this._handleClaudeConversationReset(message);
        }

        // Forward raw SDK event to app for debug mode + persist to JSONL
        try {
          const sdkPayload: SdkEventServerMessage = { type: "sdk_event", sdkType: msgType };
          if (msgType === "stream_event") {
            const evt = message.event;
            sdkPayload.event = evt;

            // Coalesced persistence: accumulate deltas, write on block_stop
            const sid = this.sessionId;
            if (sid && evt) {
              const evtType = evt.type;
              const blockKey = `${this._streamKey(message)}:${"index" in evt ? evt.index : "current"}`;
              if (evtType === "content_block_start") {
                const cb = evt.content_block || {};
                sdkBlocks.set(blockKey, {
                  text: "",
                  index: evt.index ?? null,
                  type: cb.type || null,
                  toolName: "name" in cb ? cb.name : null,
                  toolUseId: "id" in cb ? cb.id : null,
                  deltaCount: 0,
                });
              } else if (evtType === "content_block_delta") {
                const block = sdkBlocks.get(blockKey) || {
                  text: "",
                  index: evt.index ?? null,
                  type: null,
                  toolName: null,
                  toolUseId: null,
                  deltaCount: 0,
                };
                const delta = evt.delta || {};
                if (delta.type === "text_delta") block.text += delta.text || "";
                else if (delta.type === "input_json_delta") block.text += delta.partial_json || "";
                else if (delta.type === "thinking_delta") block.text += delta.thinking || "";
                block.deltaCount++;
                sdkBlocks.set(blockKey, block);
              } else if (evtType === "content_block_stop") {
                const block = sdkBlocks.get(blockKey);
                if (block) {
                  // Write coalesced content block entry
                  appendSdkEvent(sid, {
                    ts: now(),
                    sdkType: "content_block",
                    blockIndex: block.index,
                    blockType: block.type,
                    toolName: block.toolName,
                    toolUseId: block.toolUseId,
                    text: block.text,
                    deltaCount: block.deltaCount,
                  });
                  sdkBlocks.delete(blockKey);
                }
              } else if (evtType === "message_start") {
                const msg2 = evt.message || {};
                appendSdkEvent(sid, {
                  ts: now(),
                  sdkType: "message_start",
                  model: msg2.model,
                  usage: msg2.usage,
                });
              } else if (evtType === "message_delta") {
                appendSdkEvent(sid, {
                  ts: now(),
                  sdkType: "message_delta",
                  usage: evt.usage,
                  stopReason: evt.delta?.stop_reason,
                });
              } else if (evtType === "message_stop") {
                appendSdkEvent(sid, { ts: now(), sdkType: "message_stop" });
              }
            }
          } else {
            // Shallow copy, skip huge fields
            const raw = rawMessage;
            sdkPayload.subtype = raw.subtype;
            if (typeof raw.session_id === "string") sdkPayload.sessionId = raw.session_id;
            // assistant/user messages store content under .message.content
            const contentSource = raw.content || (isRecord(raw.message) ? raw.message.content : undefined);
            if (contentSource) {
              const blocks = unknownArray(contentSource).filter(isRecord);
              sdkPayload.blocks = blocks.map((b) => {
                if (b.type === "text") return { type: "text", text: typeof b.text === "string" ? b.text.slice(0, 200) : undefined };
                if (b.type === "tool_use") return { type: "tool_use", name: b.name, id: b.id };
                if (b.type === "tool_result") return { type: "tool_result", tool_use_id: b.tool_use_id, content: typeof b.content === 'string' ? b.content.slice(0, 200) : '(structured)' };
                return { type: b.type };
              });
            }
            if (raw.tool_name) sdkPayload.toolName = raw.tool_name;
            if (raw.tool_use_id) sdkPayload.toolUseId = raw.tool_use_id;
            if (raw.elapsed_time_seconds) sdkPayload.elapsed = raw.elapsed_time_seconds;
            if (raw.duration_ms) sdkPayload.durationMs = raw.duration_ms;
            if (raw.cost_usd) sdkPayload.cost = raw.cost_usd;
            if (raw.num_turns) sdkPayload.numTurns = raw.num_turns;
            if (raw.is_error) sdkPayload.isError = raw.is_error;
            if (raw.model_usage) sdkPayload.modelUsage = raw.model_usage;
            // System event fields
            if (raw.status) sdkPayload.status = raw.status;
            if (raw.compact_metadata) sdkPayload.compactMetadata = raw.compact_metadata;
            if (raw.task_id) sdkPayload.taskId = raw.task_id;
            if (typeof raw.summary === "string") sdkPayload.summary = raw.summary.slice(0, 300);
            if (raw.trigger) sdkPayload.trigger = raw.trigger;

            // Persist non-stream events directly
            const sid = this.sessionId;
            if (sid) {
              appendSdkEvent(sid, { ts: now(), ...sdkPayload, type: undefined });
            }
          }
          this.sendSdkEvent(sdkPayload);
        } catch (_) {}

        if (message.type === "system" && message.subtype === "init") {
          const previousSessionId = resumeSessionId || this.sessionId;
          this.sessionId = message.session_id;
          const replacesSessionId = this.replacesSessionId;
          // Announce a session only when its ID is new. Every socket that has
          // opened this session still receives its output, and an app sitting
          // in a new, unsent chat takes the next announcement as that chat's
          // own. A later turn of a session that keeps its ID must stay quiet.
          if (replacesSessionId || previousSessionId !== message.session_id) {
            this.send({
              type: "session_created",
              sessionId: message.session_id,
              ...(replacesSessionId ? { replacesSessionId } : {}),
              cwd: this.cwd,
              backend: "claude",
            });
          }

          if (replacesSessionId) {
            // Context was cleared — remap old session ID to this new one
            remapSession(replacesSessionId, message.session_id);
            remapSessionMemory(replacesSessionId, message.session_id);
            this.onSessionIdChanged?.(replacesSessionId, message.session_id);
            this.replacesSessionId = undefined;
          } else if (!resumeSessionId) {
            this._createSessionRecord(message.session_id, prompt);
          }

          this.send({
            type: "session_settings",
            sessionId: message.session_id,
            settings: this.getAgentSettings(),
          });

          // Forward init data to app (available agents, tools, MCP servers, model, etc.)
          const initMsg = message;
          this._terminalSlashCommands = new Set(
            (Array.isArray(initMsg.terminal_slash_commands)
              ? initMsg.terminal_slash_commands
              : [])
              .map((command: unknown) => String(command).replace(/^\//, "").trim())
              .filter(Boolean),
          );
          // The SDK reports its own mode; super yolo shows through as "superYolo".
          const sdkInitMode = initMsg.permissionMode;
          if (sdkInitMode) this._permissionMode = sdkInitMode;
          const initPermissionMode = sdkInitMode ? this.permissionMode : null;
          if (initPermissionMode) {
            const session = getSession(this.sessionId || "");
            if (session) {
              session.permissionMode = initPermissionMode;
              saveSession(session);
            }
            if (!resumeSessionId && this.sessionId) {
              appendHistory(this.sessionId, {
                role: "permission_mode",
                content: "",
                permissionMode: initPermissionMode,
                timestamp: new Date().toISOString(),
              });
            }
          }
          this._lastSessionInit = {
            type: "session_init",
            agents: initMsg.agents || undefined,
            tools: initMsg.tools || undefined,
            mcpServers: initMsg.mcp_servers || undefined,
            model: initMsg.model || undefined,
            claudeCodeVersion: initMsg.claude_code_version || undefined,
            permissionMode: initPermissionMode || undefined,
            sessionId: this.sessionId || "",
          };
          this.send(this._lastSessionInit!);

          // Query available models and forward to app for model picker
          if (this.activeQuery) {
            this.activeQuery.supportedModels().then((models) => {
              if (Array.isArray(models) && models.length > 0) {
                const saved = saveCachedModelCatalog("claude", models);
                this.publishSupportedModels(saved.models, { updatedAt: saved.updatedAt });
              }
            }).catch((e: unknown) => {
              console.error(`[Init] Failed to get supported models: ${e}`);
            });

            // Query available commands and agents (#18)
            // Wrapped in try-catch: older SDK versions may not have these methods,
            // and a synchronous TypeError would crash the message processing loop.
            try {
              console.log(`[Init] Querying supportedCommands...`);
              this.activeQuery.supportedCommands().then((commands) => {
                console.log(`[Init] supportedCommands returned: ${Array.isArray(commands) ? commands.length + ' commands' : typeof commands}`);
                if (commands && Array.isArray(commands) && commands.length > 0) {
                  const phoneCommands = filterClaudePhoneCommands(
                    commands,
                    this._terminalSlashCommands,
                  );
                  this._lastSupportedCommands = {
                    type: "supported_commands",
                    commands: phoneCommands,
                    sessionId: this.sessionId || "",
                  };
                  this.send(this._lastSupportedCommands!);
                }
              }).catch((e: unknown) => {
                console.error(`[Init] Failed to get supported commands: ${e}`);
              });
            } catch (e) {
              console.warn(`[Init] supportedCommands not available: ${e}`);
            }

            try {
              console.log(`[Init] Querying supportedAgents...`);
              this.activeQuery.supportedAgents().then((agents) => {
                console.log(`[Init] supportedAgents returned: ${Array.isArray(agents) ? agents.length + ' agents' : typeof agents}`);
                if (agents && Array.isArray(agents) && agents.length > 0) {
                  this._lastSupportedAgents = {
                    type: "supported_agents",
                    agents,
                    sessionId: this.sessionId || "",
                  };
                  this.send(this._lastSupportedAgents!);
                }
              }).catch((e: unknown) => {
                console.error(`[Init] Failed to get supported agents: ${e}`);
              });
            } catch (e) {
              console.warn(`[Init] supportedAgents not available: ${e}`);
            }

            // Fetch initial context usage
            this.activeQuery.getContextUsage({ detail: "summary" }).then((ctx) => {
              if (ctx) {
                this.send({
                  type: "context_usage",
                  sessionId: this.sessionId || "",
                  ...ctx,
                });
                if (this.sessionId) updateSessionContextUsage(this.sessionId, ctx);
              }
            }).catch(() => {});
            this._refreshPlanRateLimits();
          }

          // Log user prompt now that we have the session ID (for new sessions)
          if (!promptLogged) {
            // Forward the prompt once we know which session it belongs to.
            this.send(recordUserPrompt({
              sessionId: message.session_id,
              content: prompt,
              uuid: userMsgUuid,
              clientMessageId: messageId,
              timestamp: now(),
            }));
            promptLogged = true;
          }
        }

        // Forward tool_progress to the app — shows elapsed time while tools run
        if (message.type === "tool_progress") {
          const tp = message;
          this.send({
            type: "tool_progress",
            toolUseId: tp.tool_use_id || "",
            toolName: tp.tool_name || "",
            elapsedSeconds: tp.elapsed_time_seconds || 0,
            sessionId: this.sessionId || "",
            parentToolUseId: tp.parent_tool_use_id || null,
            uuid: tp.uuid || undefined,
            taskId: tp.task_id || undefined,
            heartbeat: tp.heartbeat === true || undefined,
            subagentType: tp.subagent_type || undefined,
            ...(tp.subagent_retry ? {
              subagentRetry: {
                agentId: String(tp.subagent_retry.agent_id || ""),
                attempt: Number(tp.subagent_retry.attempt || 0),
                maxRetries: Number(tp.subagent_retry.max_retries || 0),
                retryDelayMs: Number(tp.subagent_retry.retry_delay_ms || 0),
                errorStatus: tp.subagent_retry.error_status ?? undefined,
                errorCategory: String(tp.subagent_retry.error_category || ""),
              },
            } : {}),
          });
        }

        // Forward files_persisted events — tells the app which files were written
        if (message.type === "system" && message.subtype === "files_persisted") {
          const fp = message;
          console.log(`[SDK] Files persisted: ${fp.files?.length || 0} files, ${fp.failed?.length || 0} failed`);
          this.send({
            type: "files_persisted",
            files: fp.files || [],
            failed: fp.failed || [],
            sessionId: this.sessionId || "",
          });
        }

        if (message.type === "system" && message.subtype === "commands_changed") {
          const rawCommands = Array.isArray(message.commands)
            ? message.commands
            : [];
          const phoneCommands = filterClaudePhoneCommands(
            rawCommands,
            this._terminalSlashCommands,
          );
          this._lastSupportedCommands = {
            type: "supported_commands",
            commands: phoneCommands,
            sessionId: this.sessionId || "",
          };
          if (this._lastSupportedCommands) this.send(this._lastSupportedCommands);
        }

        // Live thinking progress. When extended thinking is redacted the API
        // streams pings rather than text, so thinking_delta carries no words and
        // the only signal that reasoning is happening is this running token
        // estimate. Forward it so the app can show progress instead of either an
        // empty bubble or nothing at all.
        if (message.type === "system" && message.subtype === "thinking_tokens") {
          const tt = message;
          this._thinkingProgress ??= {
            startedAtMs: Date.now(),
            estimatedTokens: 0,
            ...(tt.uuid ? { uuid: String(tt.uuid) } : {}),
          };
          this._thinkingProgress.estimatedTokens = Math.max(
            this._thinkingProgress.estimatedTokens,
            Number(tt.estimated_tokens || 0),
          );
          // These arrive once or twice a second for the whole thinking phase.
          // Coalesce so a phone on the relay isn't woken for every ping.
          const nowMs = Date.now();
          if (nowMs - this._lastThinkingTokensSentAt >= THINKING_TOKENS_MIN_INTERVAL_MS) {
            this._lastThinkingTokensSentAt = nowMs;
            this.send({
              type: "thinking_tokens",
              estimatedTokens: tt.estimated_tokens || 0,
              estimatedTokensDelta: tt.estimated_tokens_delta || 0,
              sessionId: this.sessionId || "",
              uuid: tt.uuid || undefined,
              ...this._turnCorrelation,
            });
          }
        }

        // Forward auth status changes (authenticating state)
        if (message.type === "auth_status") {
          const auth = message;
          console.log(`[SDK] Auth status: isAuthenticating=${auth.isAuthenticating}`);
          this.send({
            type: "auth_status",
            isAuthenticating: auth.isAuthenticating || false,
            output: auth.output || [],
            error: auth.error || undefined,
            sessionId: this.sessionId || "",
          });
        }

        // Detect context compaction status changes
        if (message.type === "system" && message.subtype === "status") {
          const status = message.status;
          const permMode = message.permissionMode;
          console.log(`[SDK] Status change: ${status}${permMode ? ` permissionMode=${permMode}` : ''}`);
          this._isCompacting = status === "compacting";
          if (this._isCompacting) {
            this._compactStartedAt ||= new Date().toISOString();
          } else {
            this._compactStartedAt = null;
          }
          this.send({
            type: "compacting",
            active: this._isCompacting,
            sessionId: this.sessionId || "",
          });
          // Forward permission mode changes (e.g., entering/exiting plan mode).
          // Compare the modes the app sees, so super yolo is not reported as yolo.
          if (permMode) {
            const previousMode = this.permissionMode;
            this._permissionMode = permMode;
            const shownMode = this.permissionMode ?? permMode;
            if (previousMode !== shownMode) {
              this.persistPermissionMode(shownMode);
            }
            this.send({
              type: "permission_mode_changed",
              permissionMode: shownMode,
              sessionId: this.sessionId || "",
            });
          }
        }

        // Forward compact boundary events (token count before compaction)
        if (message.type === "system" && message.subtype === "compact_boundary") {
          const meta = message.compact_metadata || {};
          // The summary may drop the board block; the next turn delivers it again.
          this._boardDigest = null;
          this._boardDigestUnsaved = false;
          forgetBoardDelivery(this.sessionId || "");
          console.log(`[SDK] Compact boundary: trigger=${meta.trigger} preTokens=${meta.pre_tokens}`);
          // Saved first so the live marker carries the history row's position;
          // the app then keeps one marker when a history reload replays it.
          const positioned = this.sessionId
            ? appendHistory(this.sessionId, {
              role: "assistant",
              content: `[compact_boundary:${meta.pre_tokens || 0}:${meta.trigger || "auto"}]`,
              timestamp: new Date().toISOString(),
            })
            : undefined;
          this.send({
            type: "compact_boundary",
            trigger: meta.trigger || "auto",
            preTokens: meta.pre_tokens || 0,
            sessionId: this.sessionId || "",
            ...(positioned?.entryId ? { entryId: positioned.entryId } : {}),
            ...(positioned?.sessionSeq ? { sessionSeq: positioned.sessionSeq } : {}),
            ...(positioned?.revision ? { revision: positioned.revision } : {}),
            ...(positioned?.timestamp ? { timestamp: positioned.timestamp } : {}),
          });
        }

        // Forward background task notifications (type=system, subtype=task_notification)
        if (message.type === "system" && message.subtype === "task_notification") {
          const tn = message;
          const sdkTaskId = tn.task_id || "";
          // Prefer SDK's direct tool_use_id, fall back to our mapping
          const originToolUseId = tn.tool_use_id || this._taskIdToToolUseId.get(sdkTaskId) || undefined;
          const workflowRun = this._workflowRuns.get(sdkTaskId);
          const parentToolUseId = originToolUseId
            ? this._toolParentIds.get(originToolUseId)
            : undefined;
          const subagentState = originToolUseId
            ? this._activeSubagents.get(originToolUseId)
            : this._findSubagentByTaskId(sdkTaskId)?.[1];
          const taskUsage = this._taskUsage(tn.usage);
          if (tn.ambient === true) {
            if (originToolUseId) this._activeSubagents.delete(originToolUseId);
            if (sdkTaskId) {
              this._sdkBackgroundTasks.delete(sdkTaskId);
              this._sdkTaskIds.delete(sdkTaskId);
              this._taskIdToToolUseId.delete(sdkTaskId);
            }
            continue;
          }
          console.log(`[SDK] Task notification: id=${sdkTaskId} status=${tn.status} originToolUseId=${originToolUseId}`);
          // If this task was being monitored, flush output and send final notification
          if (sdkTaskId && this._monitoredTasks.has(sdkTaskId)) {
            const mState = this._monitoredTasks.get(sdkTaskId)!;
            this._stopMonitorReader(sdkTaskId);
            // Read any remaining output
            try {
              if (fs.existsSync(mState.outputFile)) {
                const fStat = fs.statSync(mState.outputFile);
                if (fStat.size > mState.lastSize) {
                  const mFd = fs.openSync(mState.outputFile, "r");
                  const mBuf = Buffer.alloc(fStat.size - mState.lastSize);
                  fs.readSync(mFd, mBuf, 0, mBuf.length, mState.lastSize);
                  fs.closeSync(mFd);
                  const remaining = mBuf.toString("utf8").split("\n").filter(l => l.length > 0);
                  if (remaining.length > 0) mState.outputBuffer.push(...remaining);
                }
              }
            } catch {}
            if (mState.outputBuffer.length > 0) {
              this._flushMonitorBuffer(sdkTaskId);
            }
            const exitMsg = `[Monitor: "${mState.description}" (${sdkTaskId})] Process ${tn.status || "completed"}. ${tn.summary || ""}`;
            if (this._isRunning && this.activeQuery) {
              this.injectMessage(exitMsg, 'next').catch(() => {});
            } else if (this.onMonitorOutput) {
              this.onMonitorOutput(exitMsg);
            }
            this._cleanupMonitor(sdkTaskId, false);
          }

          // Read a bash task's output file before cleaning up (for history
          // persistence). An agent task's file is its transcript, not a
          // result; its summary is the report.
          const terminal = claudeTaskTerminalOutput({
            status: tn.status || "completed",
            summary: String(tn.summary || ""),
            taskType: this._sdkBackgroundTasks.get(sdkTaskId)?.taskType,
            outputFile: tn.output_file || (sdkTaskId ? this._taskOutputFiles.get(sdkTaskId) : undefined),
            isSubagent: Boolean(subagentState),
            readFile: (filePath) => fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : "",
          });
          const bgOutputFile = terminal.outputFile;
          const hasTerminalOutput = Boolean(bgOutputFile || subagentState || workflowRun);

          if (sdkTaskId) this._taskOutputFiles.delete(sdkTaskId);
          if (sdkTaskId) this._stopBgBashWatcher(sdkTaskId);

          // The terminal task event, not the Agent tool's async-launch
          // acknowledgement, completes a background card. Always emit a final
          // tool result for subagents so live UI and history settle identically,
          // including failed/stopped tasks with no output file.
          const terminalOutput = appendClaudeResourceLinks(terminal.output, tn.resource_links);
          if (originToolUseId && hasTerminalOutput) {
            this.send({
              type: "tool_result",
              toolUseId: originToolUseId,
              output: terminalOutput,
              backgroundPending: false,
              parentToolUseId: parentToolUseId || null,
              sessionId: this.sessionId || "",
            });
          }
          if (originToolUseId && hasTerminalOutput && this.sessionId) {
            appendHistory(this.sessionId, {
              role: "tool_result",
              content: "",
              toolUseId: originToolUseId,
              toolOutput: terminalOutput,
              backgroundPending: false,
              parentToolUseId: parentToolUseId || null,
              timestamp: new Date().toISOString(),
            });
          }

          const workflowSnapshot = workflowRun
            ? this._finishWorkflowRun(
              sdkTaskId,
              tn.status || "completed",
              String(tn.summary || workflowRun.summary),
            )
            : undefined;
          this._persistTaskState({
            taskId: sdkTaskId,
            taskKind: workflowSnapshot
              ? "workflow"
              : subagentState
                ? "subagent"
                : "background",
            status: tn.status || "completed",
            content: terminalOutput,
            taskDescription: subagentState?.description || String(tn.summary || "") || undefined,
            originToolUseId,
            parentToolUseId: parentToolUseId || null,
            taskType: this._sdkBackgroundTasks.get(sdkTaskId)?.taskType || undefined,
            subagentType: subagentState?.subagentType || undefined,
            prompt: subagentState?.prompt,
            progressSummary: subagentState?.progressSummary,
            lastToolName: subagentState?.lastToolName,
            usage: taskUsage || subagentState?.usage,
            isBackgrounded: false,
            skipTranscript: tn.skip_transcript === true || undefined,
            workflowState: workflowSnapshot,
          });
          this.send({
            type: "task_notification",
            taskId: sdkTaskId,
            status: tn.status || "completed",
            outputFile: bgOutputFile || undefined,
            summary: tn.summary || "",
            originToolUseId,
            parentToolUseId: parentToolUseId || null,
            subagentType: subagentState?.subagentType || undefined,
            usage: taskUsage,
            skipTranscript: tn.skip_transcript === true || undefined,
            sessionId: this.sessionId || "",
          });
          if (this.sessionId) {
            appendHistory(this.sessionId, {
              role: "notification",
              content: tn.summary || `Task ${tn.status}`,
              status: tn.status || "completed",
              originToolUseId,
              parentToolUseId: parentToolUseId || null,
              subagentType: subagentState?.subagentType || undefined,
              taskUsage,
              timestamp: new Date().toISOString(),
            });
          }
          if (originToolUseId) this._activeSubagents.delete(originToolUseId);
          else {
            const entry = this._findSubagentByTaskId(sdkTaskId);
            if (entry) this._activeSubagents.delete(entry[0]);
          }
          if (sdkTaskId) {
            this._sdkBackgroundTasks.delete(sdkTaskId);
            this._sdkTaskIds.delete(sdkTaskId);
            this._taskIdToToolUseId.delete(sdkTaskId);
          }
          if (originToolUseId) this._toolParentIds.delete(originToolUseId);
          this._emitActiveSubagentsSnapshot();
          if (!this._isRunning && !this._hasClaudeBackgroundWork()) this._enterWarmIdle();
          this.onActivity?.();
        }

        // Handle tool use summaries — clean human-readable summaries of tool groups
        if (message.type === "tool_use_summary") {
          const summary = message;
          console.log(`[SDK] Tool use summary (${summary.summary?.length ?? 0} chars)`);
          this.send({
            type: "tool_summary",
            summary: summary.summary || "",
            precedingToolUseIds: summary.preceding_tool_use_ids || [],
            parentToolUseId: nativeParentToolUseId,
            sessionId: this.sessionId || "",
            uuid: summary.uuid || undefined,
          });
          if (this.sessionId) {
            appendHistory(this.sessionId, {
              role: "assistant",
              content: summary.summary || "",
              toolSummary: true,
              precedingToolUseIds: summary.preceding_tool_use_ids || [],
              parentToolUseId: nativeParentToolUseId,
              uuid: summary.uuid || undefined,
              timestamp: now(),
            });
          }
        }

        // Forward rate limit events to app (#7)
        if (message.type === "rate_limit_event") {
          const info = message.rate_limit_info || {};
          console.log(`[SDK] Rate limit raw: ${JSON.stringify(message.rate_limit_info)}`);
          const event = buildClaudeRateLimitEvent(info, this.sessionId || "");
          recordRateLimitEvent(event);
          this.send(event);
        }

        // Forward background task lifecycle events (#8, #9)
        if (message.type === "system" && message.subtype === "task_started") {
          const ts = message;
          console.log(`[SDK] Task started: id=${ts.task_id} toolUseId=${ts.tool_use_id} desc=${ts.description} type=${ts.task_type}`);
          this._handleSdkTaskStarted(ts);
        }

        if (message.type === "system" && message.subtype === "task_progress") {
          const tp = message;
          console.log(`[SDK] Task progress: id=${tp.task_id} toolUseId=${tp.tool_use_id || this._taskIdToToolUseId.get(tp.task_id)} tool=${tp.last_tool_name}`);
          this._handleSdkTaskProgress(tp);
        }

        if (message.type === "system" && message.subtype === "task_updated") {
          const tu = message;
          console.log(`[SDK] Task updated: id=${tu.task_id} fields=${Object.keys(tu.patch || {}).join(",")}`);
          this._handleSdkTaskUpdated(tu);
        }

        if (message.type === "system" && message.subtype === "background_tasks_changed") {
          const btc = message;
          console.log(`[SDK] Background task snapshot: count=${Array.isArray(btc.tasks) ? btc.tasks.length : 0}`);
          this._handleSdkBackgroundTasksChanged(btc);
        }

        // Forward API retry events (#10 — defensive, needs SDK v0.2.77+)
        if (message.type === "system" && message.subtype === "api_retry") {
          const ar = message;
          const delayMs = claudeApiRetryDelayMs(ar);
          console.log(`[SDK] API retry: attempt=${ar.attempt}/${ar.max_retries} delay=${delayMs}ms`);
          // A retry with no HTTP status never reached Anthropic. The second
          // one in a row is worth a network check and a card naming the cause.
          if (ar.error_status == null && (ar.attempt || 0) >= 2) {
            void this.connectionFailures.report({ retrying: true });
          }
          this.send({
            type: "api_retry",
            attempt: ar.attempt || 0,
            maxRetries: ar.max_retries || 0,
            delayMs,
            errorStatus: ar.error_status || undefined,
            sessionId: this.sessionId || "",
          });
        }

        // Forward hook lifecycle messages
        if (message.type === "system" && message.subtype === "hook_started") {
          const hs = message;
          console.log(`[SDK] Hook started: ${hs.hook_name} (${hs.hook_event})`);
          this.send({
            type: "hook_started",
            hookId: hs.hook_id || "",
            hookName: hs.hook_name || "",
            hookEvent: hs.hook_event || "",
            sessionId: this.sessionId || "",
          });
        }

        if (message.type === "system" && message.subtype === "hook_progress") {
          const hp = message;
          this.send({
            type: "hook_progress",
            hookId: hp.hook_id || "",
            hookName: hp.hook_name || "",
            hookEvent: hp.hook_event || "",
            stdout: hp.stdout || "",
            stderr: hp.stderr || "",
            sessionId: this.sessionId || "",
          });
        }

        if (message.type === "system" && message.subtype === "hook_response") {
          const hr = message;
          console.log(`[SDK] Hook response: ${hr.hook_name} (${hr.hook_event}) outcome=${hr.outcome}`);
          this.send({
            type: "hook_response",
            hookId: hr.hook_id || "",
            hookName: hr.hook_name || "",
            hookEvent: hr.hook_event || "",
            stdout: hr.stdout || "",
            stderr: hr.stderr || "",
            exitCode: hr.exit_code,
            outcome: hr.outcome || "success",
            sessionId: this.sessionId || "",
          });
        }

        // Forward session state changes (idle/running/requires_action)
        if (message.type === "system" && message.subtype === "session_state_changed") {
          const sc = message;
          const state = sc.state || "idle";
          console.log(`[SDK] Session state: ${state} (${this.sessionId || "pending"})`);
          // The harness also starts turns nobody prompted for: a background
          // task or a subagent finishing wakes it back up on its own. Track
          // those as real runs, otherwise the session reads as idle in the
          // app while Claude is visibly working.
          const runTransition = claudeHarnessRunTransition(
            state,
            this._isRunning,
            this._selfStartedRun,
          );
          if (runTransition === "start") {
            this._leaveWarmIdle();
            this._selfStartedRun = true;
            this._isRunning = true;
            this._runStartedAt = new Date().toISOString();
            console.log(`[SelfRun] Harness resumed ${this.sessionId || "(pending)"} with no prompt`);
            this.onHarnessRunStateChanged?.(true);
            this.onActivity?.();
          } else if (runTransition === "end") {
            this._selfStartedRun = false;
            this._isRunning = false;
            this._runStartedAt = null;
            // A result event re-arms warm idle on its way out. Ending on the
            // state event alone skips that, which would leave the SDK stream
            // open with no idle timeout to ever close it.
            if (!this._isWarmIdle) this._enterWarmIdle();
            this.onHarnessRunStateChanged?.(false);
            this.onActivity?.();
          }
          this.send({
            type: "session_state_changed",
            state,
            sessionId: this.sessionId || "",
            ...(this.activeStartedAt ? { activeStartedAt: this.activeStartedAt } : {}),
          });
        }

        // Forward CWD changes to app
        if (message.type === "system" && rawMessage.subtype === "cwd_changed") {
          const oldCwd = typeof rawMessage.old_cwd === "string" ? rawMessage.old_cwd : "";
          const newCwd = typeof rawMessage.new_cwd === "string" && rawMessage.new_cwd ? rawMessage.new_cwd : typeof rawMessage.cwd === "string" ? rawMessage.cwd : "";
          if (newCwd) {
            console.log(`[SDK] CWD changed: ${oldCwd} → ${newCwd}`);
            this.cwd = newCwd;
            this.send({
              type: "cwd_changed",
              oldCwd,
              newCwd,
              sessionId: this.sessionId || "",
            });
            // Persist to history for restore on resume
            if (this.sessionId) {
              appendHistory(this.sessionId, {
                role: "assistant",
                content: `[cwd_changed:${newCwd}]`,
                timestamp: new Date().toISOString(),
              });
            }
            // Update session store
            const sessionInfo = this.sessionId ? getSession(this.sessionId) : undefined;
            if (sessionInfo) {
              sessionInfo.cwd = newCwd;
              saveSession(sessionInfo);
            }
          }
        }

        // Forward local command output (#11)
        if (message.type === "system" && message.subtype === "local_command_output") {
          const lco = message;
          console.log(`[SDK] Local command output (${lco.content?.length ?? 0} chars)`);
          this.send({
            type: "local_command_output",
            content: lco.content || "",
            sessionId: this.sessionId || "",
          });
        }

        // Forward prompt suggestions (#12)
        if (message.type === "prompt_suggestion") {
          const ps = message;
          const suggestion = ps.suggestion || "";
          console.log(`[SDK] Prompt suggestion (${suggestion.length} chars)`);
          this.send({
            type: "prompt_suggestion",
            suggestion,
            sessionId: this.sessionId || "",
          });
          // Persist in session history so it can be restored on resume
          if (this.sessionId && suggestion) {
            appendHistory(this.sessionId, {
              role: "prompt_suggestion",
              content: suggestion,
              timestamp: new Date().toISOString(),
            });
          }
        }

        if (message.type === "stream_event") {
          const event = message.event;
          if (
            event?.type === "content_block_delta" &&
            event.delta?.type === "text_delta"
          ) {
            const parentToolUseId = message.parent_tool_use_id || null;
            if (!parentToolUseId) currentText += event.delta.text;
            const streamId = this._appendLiveStream(
              this._streamingText,
              message,
              event.delta.text,
            );
            const accumulated = this._streamingText.get(streamId)?.content || event.delta.text;
            this._streamingThinking.delete(streamId);
            this.send({
              type: "text",
              content: accumulated,
              sessionId: this.sessionId || "",
              streamId,
              snapshot: true,
              parentToolUseId,
              uuid: message.uuid || undefined,
              ...(!parentToolUseId ? this._turnCorrelation : {}),
            });
          }

          // Stream thinking deltas to client
          if (
            event?.type === "content_block_delta" &&
            event.delta?.type === "thinking_delta"
          ) {
            const streamId = this._appendLiveStream(
              this._streamingThinking,
              message,
              event.delta.thinking || "",
            );
            const accumulated = this._streamingThinking.get(streamId)?.content
              || event.delta.thinking
              || "";
            // The API emits thinking_delta events carrying only a signature when
            // the thinking text itself is withheld. Forwarding those would render
            // an empty thinking bubble that never fills in.
            if (accumulated.trim()) {
              this.send({
                type: "thinking",
                content: accumulated,
                sessionId: this.sessionId || "",
                streamId,
                snapshot: true,
                parentToolUseId: message.parent_tool_use_id || null,
                uuid: message.uuid || undefined,
                ...(!message.parent_tool_use_id ? this._turnCorrelation : {}),
              });
            }
          }

          // Track per-turn usage from message_start (input tokens for this turn)
          if (
            !message.parent_tool_use_id &&
            event?.type === "message_start" &&
            event.message?.usage
          ) {
            const u = event.message.usage;
            lastTurnInputTokens = u.input_tokens || 0;
            lastTurnCacheReadTokens = u.cache_read_input_tokens || 0;
            lastTurnCacheCreateTokens = u.cache_creation_input_tokens || 0;
            lastTurnOutputTokens = 0; // Reset, will be set by message_delta
            console.log(`[Usage] message_start: input=${lastTurnInputTokens} cacheRead=${lastTurnCacheReadTokens} cacheCreate=${lastTurnCacheCreateTokens}`);
            // Send mid-query usage update to the app
            this.send({
              type: "usage_update",
              inputTokens: lastTurnInputTokens,
              outputTokens: 0,
              cacheReadTokens: lastTurnCacheReadTokens,
              cacheCreateTokens: lastTurnCacheCreateTokens,
              contextWindow: this._lastContextWindow,
              sessionId: this.sessionId || "",
            });
          }

          // Track output tokens from message_delta (end of turn)
          if (
            !message.parent_tool_use_id &&
            event?.type === "message_delta" &&
            event.usage
          ) {
            lastTurnOutputTokens = event.usage.output_tokens || 0;
            console.log(`[Usage] message_delta: output=${lastTurnOutputTokens}`);
            // Send updated usage with output tokens so the app can display them in real-time
            this.send({
              type: "usage_update",
              inputTokens: lastTurnInputTokens,
              outputTokens: lastTurnOutputTokens,
              cacheReadTokens: lastTurnCacheReadTokens,
              cacheCreateTokens: lastTurnCacheCreateTokens,
              contextWindow: this._lastContextWindow,
              sessionId: this.sessionId || "",
            });
          }

          if (event?.type === "message_stop") {
            this._finishSdkMessageStream(message);
          }
        }

        if (message.type === "assistant") {
          // Surface per-message error types (rate_limit, auth_failed, billing_error, etc.)
          const assistantError = message.error;
          if (assistantError) {
            console.error(`[SDK] Assistant error: ${assistantError}`);
            if (assistantError === 'authentication_failed') {
              this._authErrorSent = true;
              // Claude Code renews its sign-in through CLAUDE_SIGN_IN_HOST.
              // When the renewal cannot get through, the API answers 401
              // just as for a sign-in that ran out, so check the network
              // before asking the user to sign in again.
              void this.connectionFailures.report({ host: CLAUDE_SIGN_IN_HOST }).then((covered) => {
                if (!covered) this._offerClaudeSignIn();
              });
            } else {
              this.send({
                type: "error",
                message: `Assistant error: ${assistantError}`,
                errorType: assistantError,
                sessionId: this.sessionId || "",
              });
            }
          }

          const apiMessage = message.message;
          if (message.parent_tool_use_id) this._noteSubagentModel(message.parent_tool_use_id, apiMessage?.model);
          const completedTextParts = this._publishCompletedClaudeBlocks(message);
          if (completedTextParts.length && !message.parent_tool_use_id) {
            sawMainAssistantText = true;
            this._lastPreview = completedTextParts.join("").slice(0, 200);
            this.onActivity?.();
          }
          if (apiMessage?.content && Array.isArray(apiMessage.content)) {
            for (const block of apiMessage.content) {
              if (block.type === "tool_use") {
                const toolInput = isRecord(block.input) ? block.input : {};
                if (message.parent_tool_use_id) {
                  this._toolParentIds.set(block.id, message.parent_tool_use_id);
                } else {
                  this._foregroundToolIds.add(block.id);
                }
                // Don't send AskUserQuestion as a tool_call — it's handled
                // via canUseTool and rendered as a proper question card
                if (block.name === "AskUserQuestion") {
                  this._suppressedToolResultIds.add(block.id);
                  continue;
                }

                // Intercept TodoWrite — diff against stored state, only send if changed
                if (block.name === "TodoWrite") {
                  this._suppressedToolResultIds.add(block.id);
                  const todos = toolInput.todos;
                  if (Array.isArray(todos)) {
                    const prev = this.sessionId ? getTodos(this.sessionId) : [];
                    const replaced = replaceClaudeTodoWriteTodos(prev, todos);
                    const next = this.sessionId ? saveTodos(this.sessionId, replaced) : replaced;
                    const changed = JSON.stringify(next) !== JSON.stringify(prev);
                    if (this.sessionId) {
                      if (changed) {
                        appendHistory(this.sessionId, {
                          role: "todos_update",
                          content: JSON.stringify(next),
                          timestamp: now(),
                        });
                      }
                    }
                    if (changed) {
                      this.send({
                        type: "todos",
                        todos: next,
                        sessionId: this.sessionId || "",
                      });
                    }
                  }
                  continue;
                }

                // Send MCP tool calls (Speak, SendFile, ScheduleReminder) for UI display
                const mcpName = block.name.replace("mcp__app__", "");
                if (mcpName === "Speak" || mcpName === "SendFile" || mcpName === "ScheduleReminder") {
                  this.send({
                    type: "tool_call",
                    tool: mcpName,
                    input: toolInput,
                    toolUseId: block.id,
                    sessionId: this.sessionId || "",
                    parentToolUseId: message.parent_tool_use_id || null,
                    uuid: message.uuid || undefined,
                  });
                  if (this.sessionId) {
                    appendHistory(this.sessionId, {
                      role: "tool_call",
                      content: "",
                      toolName: mcpName,
                      toolInput: toolInput,
                      toolUseId: block.id,
                      parentToolUseId: message.parent_tool_use_id || null,
                      uuid: message.uuid || undefined,
                      timestamp: now(),
                    });
                  }
                  continue;
                }

                console.log(`[SDK] >>> tool_call: ${block.name} toolUseId=${block.id}`);
                // Track the currently-executing tool call
                this._activeToolUseId = block.id;
                this._activeToolName = block.name;
                this.send({
                  type: "tool_call",
                  tool: block.name,
                  input: toolInput,
                  toolUseId: block.id,
                  sessionId: this.sessionId || "",
                  parentToolUseId: message.parent_tool_use_id || null,
                  uuid: message.uuid || undefined,
                });

                // The session list shows what the agent is doing in words.
                if (!message.parent_tool_use_id) {
                  this._lastPreview = toolCallPreview(block.name, toolInput).slice(0, 200);
                }
                this.onActivity?.();

                // Track Read tool file paths for image extraction
                if (block.name === "Read") {
                  const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path : "";
                  if (filePath) {
                    this._readToolPaths.set(block.id, filePath);
                  }
                }

                // Stream the capture file the PreToolUse hook tees this command into
                if (block.name === "Bash") {
                  this._startBashWatcher(bashCapturePath(block.id));
                }

                // Track all Agent (subagent) tool calls (renamed from "Task" in SDK 0.2.76)
                if (block.name === "Agent" || block.name === "Task") {
                  const desc = String(toolInput.description || "Agent");
                  const subagentType = String(toolInput.subagent_type || "");
                  // Claude Code 2.1.198+ backgrounds Agent calls by default.
                  // Only an explicit false means this invocation is foreground.
                  const isBackgrounded = claudeAgentRunsInBackground(block.input);
                  const mappedAgentId = Array.from(this._taskIdToToolUseId.entries())
                    .find(([, mappedToolUseId]) => mappedToolUseId === block.id)?.[0];
                  this._activeSubagents.set(block.id, {
                    ...(mappedAgentId ? { agentId: mappedAgentId } : {}),
                    toolUseId: block.id,
                    description: desc,
                    subagentType,
                    startedAt: now(),
                    prompt: String(toolInput.prompt || ""),
                    // The model the call asked for, until the subagent's own reply names it.
                    ...(typeof toolInput.model === "string" && toolInput.model ? { resolvedModel: toolInput.model } : {}),
                    isBackgrounded,
                    status: "running",
                    ...(message.parent_tool_use_id
                      ? { parentToolUseId: message.parent_tool_use_id }
                      : {}),
                  });
                  console.log(`[SDK] Subagent started: ${desc} (toolUseId=${block.id}, type=${subagentType}, background=${isBackgrounded})`);
                }

                if (this.sessionId) {
                  appendHistory(this.sessionId, {
                    role: "tool_call",
                    content: "",
                    toolName: block.name,
                    toolInput: toolInput,
                    toolUseId: block.id,
                    parentToolUseId: message.parent_tool_use_id || null,
                    uuid: message.uuid || undefined,
                    timestamp: now(),
                  });
                }
              }
            }
          }
        }

        if (message.type === "user") {
          // Forward user message UUID to app for rewind support
          // Only for real user prompts, not synthetic tool result messages
          const userMsgUuid = message.uuid || undefined;
          if (userMsgUuid && isLiveClaudeUserEcho(message)) {
            // The prompt itself was already announced with its text when it
            // was written to history; this only confirms the backend's UUID.
            this.send({
              type: "user_message_uuid",
              uuid: userMsgUuid,
              sessionId: this.sessionId || "",
            });
          }
          const apiMessage = message.message;
          if (apiMessage?.content && Array.isArray(apiMessage.content)) {
            for (const block of apiMessage.content) {
              if (block.type === "tool_result") {
                const toolUseId = block.tool_use_id || "";
                this._foregroundToolIds.delete(toolUseId);

                // Skip results for suppressed tools (TodoWrite, AskUserQuestion)
                if (this._suppressedToolResultIds.has(toolUseId)) {
                  this._suppressedToolResultIds.delete(toolUseId);
                  continue;
                }

                let output =
                  typeof block.content === "string"
                    ? block.content
                    : Array.isArray(block.content)
                      ? block.content
                          .filter((c) => c.type === "text")
                          .map((c) => c.text)
                          .join("\n")
                      : JSON.stringify(block.content);
                const subagentState = this._activeSubagents.get(toolUseId);
                const structuredToolOutput = isRecord(message.tool_use_result)
                  ? message.tool_use_result
                  : undefined;
                const structuredAgentOutput = subagentState
                  ? structuredToolOutput
                  : undefined;
                const isAppToolNote = this.appToolCalls.isNote(toolUseId);
                let backgroundPending = isAppToolNote;
                if (structuredToolOutput && isClaudeWorkflowLaunchOutput(structuredToolOutput)) {
                  this._trackWorkflowLaunch(structuredToolOutput, toolUseId);
                  backgroundPending = true;
                } else if (subagentState && structuredAgentOutput && isClaudeAgentLaunchOutput(structuredAgentOutput)) {
                  const isRemote = structuredAgentOutput.status === "remote_launched";
                  const agentId = String(
                    (isRemote ? structuredAgentOutput.taskId : structuredAgentOutput.agentId)
                    || subagentState.agentId
                    || "",
                  );
                  if (agentId) {
                    subagentState.agentId = agentId;
                    this._sdkTaskIds.add(agentId);
                    this._taskIdToToolUseId.set(agentId, toolUseId);
                    this._sdkBackgroundTasks.set(agentId, {
                      taskId: agentId,
                      taskType: isRemote ? "remote_agent" : "local_agent",
                      description: String(structuredAgentOutput.description || subagentState.description),
                    });
                  }
                  subagentState.description = String(structuredAgentOutput.description || subagentState.description);
                  subagentState.prompt = String(structuredAgentOutput.prompt || subagentState.prompt || "");
                  subagentState.resolvedModel = String(structuredAgentOutput.resolvedModel || "") || subagentState.resolvedModel;
                  subagentState.isBackgrounded = true;
                  subagentState.status = "running";
                  const outputFile = String(structuredAgentOutput.outputFile || "");
                  if (agentId && outputFile) this._taskOutputFiles.set(agentId, outputFile);
                  backgroundPending = true;
                } else if (subagentState && structuredAgentOutput?.status === "completed") {
                  const report = Array.isArray(structuredAgentOutput.content)
                    ? unknownArray(structuredAgentOutput.content).filter(isRecord)
                      .filter((part) => part.type === "text")
                      .map((part) => String(part.text || ""))
                      .join("\n")
                    : "";
                  if (report) output = report;
                  subagentState.status = "completed";
                  subagentState.resolvedModel = String(structuredAgentOutput.resolvedModel || "") || subagentState.resolvedModel;
                  subagentState.usage = {
                    totalTokens: Number(structuredAgentOutput.totalTokens || 0),
                    toolUses: Number(structuredAgentOutput.totalToolUseCount || 0),
                    durationMs: Number(structuredAgentOutput.totalDurationMs || 0),
                  };
                } else if (subagentState?.isBackgrounded) {
                  // Compatibility fallback for an older emitter that lacks
                  // structured AgentOutput. Current SDKs use async_launched.
                  backgroundPending = /(?:async|background|launched|output file)/i.test(output);
                }
                output = appendClaudeResourceLinks(
                  output,
                  structuredToolOutput?.resourceLinks,
                );

                // Extract image blocks from tool results (e.g., Read on image files)
                if (Array.isArray(block.content)) {
                  for (const c of block.content) {
                    if (c.type === "image" && c.source?.type === "base64") {
                      const sourcePath = this._readToolPaths.get(toolUseId) || "";
                      const mimeType = c.source.media_type || "image/png";
                      let filePath = sourcePath;
                      try {
                        const bytes = Buffer.from(c.source.data, "base64");
                        if (this.sessionId) {
                          filePath = cacheToolImage(
                            this.sessionId,
                            toolUseId,
                            bytes,
                            mimeType,
                            sourcePath,
                          );
                        }
                      } catch (err: unknown) {
                        console.warn(`[SDK] Failed to cache tool image: ${claudeErrorMessage(err)}`);
                      }
                      console.log(`[SDK] Image block found in tool result: ${sourcePath || toolUseId}`);
                      this.send({
                        type: "tool_image",
                        toolUseId,
                        imageData: c.source.data,
                        mimeType,
                        filePath,
                        sessionId: this.sessionId || "",
                      });
                      // Persist file path reference to history (NOT the base64 data)
                      if (this.sessionId) {
                        appendHistory(this.sessionId, {
                          role: "tool_image",
                          content: "",
                          toolUseId,
                          filePath,
                          mimeType,
                          timestamp: now(),
                        });
                      }
                    }
                  }
                  // Clean up tracked path
                  this._readToolPaths.delete(toolUseId);
                }

                // Detect bash command moved to background (any wording)
                const backgrounded = parseClaudeBackgroundedBash(output);
                let fullOutputBytes: number | undefined;
                if (backgrounded && this._activeBashStream) {
                  backgroundPending = true;
                  const bgTaskId = backgrounded.taskId;
                  const outputFile = backgrounded.outputFile;
                  console.log(`[SDK] Bash moved to background: taskId=${bgTaskId}, outputFile=${outputFile}, toolUseId=${toolUseId}`);

                  // Track output file for Monitor toggle mode
                  this._taskOutputFiles.set(bgTaskId, outputFile);

                  // Stop the active bash watcher (will be replaced by next tool's watcher)
                  this._stopBashWatcher();

                  // Start an independent watcher that survives next tool calls
                  this._startBgBashWatcher(bgTaskId, toolUseId, outputFile);

                  // Send a background notification so the app tracks it
                  this.send({
                    type: "bash_backgrounded",
                    toolUseId,
                    taskId: bgTaskId,
                    outputFile,
                    sessionId: this.sessionId || "",
                  });

                  // task_id ↔ tool_use_id mapping handled by task_started SDK message

                  // Don't replace card content — just send the tool_result normally
                  // but the app will handle it specially
                } else {
                  // Tool finished normally, so its capture has been streamed in full
                  this._stopBashWatcher();
                  fullOutputBytes = this._keepBashFullOutput(toolUseId, output);
                  removeBashCapture(toolUseId);
                }

                // A background Agent tool result is only the launch
                // acknowledgement. Its terminal task_notification owns
                // completion. Foreground Agent results complete immediately.
                if (this._activeSubagents.has(toolUseId)) {
                  const info = this._activeSubagents.get(toolUseId)!;
                  if (backgroundPending) {
                    console.log(`[SDK] Subagent backgrounded: ${info.description} (toolUseId=${toolUseId}, taskId=${info.agentId || "pending"})`);
                  } else {
                    console.log(`[SDK] Subagent completed: ${info.description} (toolUseId=${toolUseId})`);
                    this._activeSubagents.delete(toolUseId);
                  }
                }

                // Clear active tool tracking — tool has completed
                this._activeToolUseId = null;
                this._activeToolName = null;

                // Stream large tool output in chunks for progressive rendering
                const CHUNK_THRESHOLD = 500; // Only chunk if output > 500 chars
                const CHUNK_SIZE = 200; // ~200 chars per chunk (roughly 3-4 lines)
                const parentId = message.parent_tool_use_id || null;
                const msgUuid = message.uuid || undefined;
                // The card this result lands in is the one BgBashWatcher
                // streams the command's real output into, so the harness's
                // backgrounding notice would only be in the way.
                const shownOutput = isAppToolNote
                  ? "" // The note is for the agent. The card waits for the real result.
                  : backgrounded
                    ? stripClaudeBackgroundedBashNotice(output)
                    : output;
                if (shownOutput.length > CHUNK_THRESHOLD) {
                  const numChunks = Math.ceil(shownOutput.length / CHUNK_SIZE);
                  console.log(`[SDK] <<< tool_result_chunk: toolUseId=${toolUseId} len=${shownOutput.length} chunks=${numChunks}`);
                  let chunkIdx = 0;
                  for (let i = 0; i < shownOutput.length; i += CHUNK_SIZE) {
                    this.send({
                      type: "tool_result_chunk",
                      toolUseId,
                      chunkIndex: chunkIdx++,
                      content: shownOutput.slice(i, i + CHUNK_SIZE),
                      done: i + CHUNK_SIZE >= shownOutput.length,
                      sessionId: this.sessionId || "",
                      parentToolUseId: parentId,
                      ...(fullOutputBytes && i + CHUNK_SIZE >= shownOutput.length ? { fullOutputBytes } : {}),
                    });
                  }
                } else {
                  console.log(`[SDK] <<< tool_result: toolUseId=${toolUseId} len=${shownOutput.length}`);
                  this.send({
                    type: "tool_result",
                    toolUseId,
                    output: shownOutput,
                    backgroundPending,
                    fullOutputBytes,
                    sessionId: this.sessionId || "",
                    parentToolUseId: parentId,
                    uuid: msgUuid,
                  });
                }

                if (isCancelledToolResult(output)) {
                  this._reportCancelledTool(toolUseId, parentId);
                }
                if (this.sessionId) {
                  appendHistory(this.sessionId, {
                    role: "tool_result",
                    content: "",
                    toolUseId: block.tool_use_id || "",
                    toolOutput: shownOutput,
                    backgroundPending,
                    fullOutputBytes,
                    parentToolUseId: parentId,
                    uuid: msgUuid,
                    timestamp: now(),
                  });
                }
                if (!backgrounded && !backgroundPending) {
                  this._toolParentIds.delete(toolUseId);
                }
                if (subagentState) {
                  this._emitActiveSubagentsSnapshot();
                  this.onActivity?.();
                }
              }
            }
          }
        }

        if (message.type === "result") {
          const result = message;
          const resultText = "result" in result && typeof result.result === "string" ? result.result : "";
          const resultErrors = "errors" in result ? result.errors : undefined;
          const resultParentId = nativeParentToolUseId;
          if (resultParentId) {
            console.log(`[SDK] Subagent result (parent_tool_use_id=${resultParentId}), subtype=${result.subtype}, cost=${result.total_cost_usd}, turns=${result.num_turns}`);
            // Send as subagent_result so the app can track it without mistaking it for the main query result
            this.send({
              type: "subagent_result",
              parentToolUseId: resultParentId,
              content: resultText || "",
              costUsd: result.total_cost_usd,
              durationMs: result.duration_ms,
              numTurns: result.num_turns,
              stopReason: result.stop_reason || undefined,
              subtype: result.subtype || undefined,
              terminalReason: result.terminal_reason || undefined,
              sessionId: this.sessionId || "",
            });
            continue;
          }
          this._warnAboutOldModels();
          if (isClaudeTaskNotificationResult(result)) {
            // Claude may synthesize a main-thread follow-up after background
            // work completes. Its assistant content has already streamed, but
            // this Result is not the completion of a phone-authored prompt:
            // do not resolve a pending turn, emit a second "session finished",
            // or overwrite the user's last-result bookkeeping.
            console.log(`[SDK] Background task follow-up result: subtype=${result.subtype} turns=${result.num_turns}`);
            currentText = "";
            sawMainAssistantText = false;
            this.onActivity?.();
            continue;
          }
          lastResultContent =
            resultText || currentText || "Task completed.";
          console.log(`[SDK] Result: subtype=${result.subtype} num_turns=${result.num_turns} result_len=${resultText?.length || 0} currentText_len=${currentText.length}`);

          // For slash commands / local commands: if result has content but no text
          // was streamed during this query, send the result as a text message
          if (shouldEmitClaudeResultFallback(
            resultText,
            currentText,
            sawMainAssistantText,
          )) {
            console.log(`[SDK] Slash command result (${resultText.length} chars)`);
            this.send({
              type: "text",
              content: resultText,
              sessionId: this.sessionId || "",
              ...this._turnCorrelation,
            });
            if (this.sessionId) {
              appendHistory(this.sessionId, {
                role: "assistant",
                content: resultText,
                ...this._turnCorrelation,
                timestamp: now(),
              });
            }
          }

          // Use last turn's per-turn usage (from stream events) for current context size.
          // modelUsage contains cumulative totals across ALL turns — not useful for context fill.
          let contextWindow = 0;
          if (result.modelUsage) {
            for (const model of Object.values(result.modelUsage)) {
              if (model.contextWindow > contextWindow) {
                contextWindow = model.contextWindow;
              }
            }
          }
          // Cache contextWindow for mid-query usage updates in future queries
          if (contextWindow > 0) {
            this._lastContextWindow = contextWindow;
          }
          console.log(`[Usage] Last turn: input=${lastTurnInputTokens} output=${lastTurnOutputTokens} cacheRead=${lastTurnCacheReadTokens} cacheCreate=${lastTurnCacheCreateTokens} contextWindow=${contextWindow}`);

          const usageInfo = {
            inputTokens: lastTurnInputTokens,
            outputTokens: lastTurnOutputTokens,
            cacheReadTokens: lastTurnCacheReadTokens,
            cacheCreateTokens: lastTurnCacheCreateTokens,
            contextWindow,
          };

          // Total usage across ALL turns (from SDK result.usage)
          const totalUsage = claudeTotalUsage(result);

          // "next" context is normally delivered by PostToolBatch. A
          // text-only turn has no such boundary, so continue the same live
          // run with a fresh SDK input turn instead of resolving the phone
          // prompt and sending a false completion notification.
          const pendingContinuation = this._takePendingBoundaryContext();
          const sdkQueuedTurnCount = Math.max(0, Number(result.queued_turn_count || 0));
          let continuationPending = claudeContinuationPending(
            sdkQueuedTurnCount,
            0,
          );
          if (pendingContinuation.length > 0 && this.activeInputQueue) {
            try {
              for (const userMessage of createClaudeContinuationMessages(
                pendingContinuation,
                this.sessionId || "",
              )) {
                this.activeInputQueue.push(userMessage);
              }
              continuationPending = claudeContinuationPending(
                sdkQueuedTurnCount,
                pendingContinuation.length,
              );
              console.log(
                `[Inject] Continuing after result with ${pendingContinuation.length} queued message(s)`,
              );
            } catch (error) {
              this._pendingBoundaryContext.unshift(...pendingContinuation);
              console.error(`[Inject] Failed to start continuation: ${error}`);
            }
          }

          // We only have SocketAgent's own word for pendingContinuation — it
          // was really pushed onto activeInputQueue. A continuation justified
          // solely by the SDK's queued_turn_count is unverified: if the SDK
          // never actually sends that turn, _isRunning stays true forever
          // with nothing left to break the wait. Arm a watchdog for that case.
          if (continuationPending && pendingContinuation.length === 0 && sdkQueuedTurnCount > 0) {
            this._staleContinuationTimer = setTimeout(
              () => this._recoverFromStaleContinuation(),
              CLAUDE_STALE_CONTINUATION_TIMEOUT_MS,
            );
          }

          const replaced = isReplacedClaudeTurn(result, continuationPending);
          this.send({
            type: "result",
            content: lastResultContent,
            sessionId: this.sessionId || "",
            continuationPending: continuationPending || undefined,
            costUsd: result.total_cost_usd,
            durationMs: result.duration_ms,
            durationApiMs: result.duration_api_ms || undefined,
            usage: usageInfo,
            totalUsage,
            numTurns: result.num_turns,
            stopReason: result.stop_reason || undefined,
            resultSubtype: replaced
              ? undefined
              : result.is_error && result.subtype === "success" ? "error_during_execution" : result.subtype || undefined,
            terminalReason: result.terminal_reason || undefined,
            fastModeState: result.fast_mode_state || undefined,
            errors: replaced ? undefined : resultErrors?.length ? resultErrors : result.is_error ? [resultText || "Claude turn failed"] : undefined,
            permissionDenials: result.permission_denials?.length ? result.permission_denials : undefined,
            ...this._turnCorrelation,
          });

          this._lastPreview = lastResultContent.slice(0, 200);

          if (this.sessionId) {
            const usageWithCost = usageInfo
              ? { ...usageInfo, costUsd: result.total_cost_usd, numTurns: result.num_turns }
              : undefined;
            updateSessionActivity(this.sessionId, lastResultContent, usageWithCost);
          }

          // Fetch detailed context usage breakdown from SDK (async, non-blocking)
          if (this.activeQuery) {
            this.activeQuery.getContextUsage({ detail: "summary" }).then((ctx) => {
              if (ctx) {
                this.send({
                  type: "context_usage",
                  sessionId: this.sessionId || "",
                  ...ctx,
                });
                if (this.sessionId) updateSessionContextUsage(this.sessionId, ctx);
              }
            }).catch(() => {});
            this._refreshPlanRateLimits();
          }

          if (continuationPending) {
            this._turnCorrelation = {};
            currentText = "";
            sawMainAssistantText = false;
            lastTurnInputTokens = 0;
            lastTurnOutputTokens = 0;
            lastTurnCacheReadTokens = 0;
            lastTurnCacheCreateTokens = 0;
            this.onActivity?.();
            continue;
          }

          this._isRunning = false;
          this._turnCorrelation = {};
          this._runStartedAt = null;
          if (CLAUDE_WARM_IDLE_TIMEOUT_MS > 0) {
            this._enterWarmIdle();
          } else {
            this.activeInputQueue?.close();
            try { this.activeQuery?.close(); } catch {}
          }
          this._resolvePendingTurn();
          this.onActivity?.();
          currentText = "";
          sawMainAssistantText = false;
        }
      }
    } catch (err: unknown) {
      const errMsg = formatClaudeQueryError(err, "Unknown error during query", this.cwd);
      console.error("Query error:", errMsg);
      if (err instanceof Error && err.stack) console.error(err.stack);
      this._rejectPendingTurns(new Error(errMsg));

      // Skip if we already sent a login URL for this auth failure
      if (!this._authErrorSent) {
        this.send({
          type: "error",
          message: errMsg,
        });
      }
    } finally {
      this._cancelPendingQuestions();
      this._foregroundToolIds.clear();
      // Messages sent while a prompt waits for this process to exit belong to the next one.
      if (!this._replacingProcess) this._pendingBoundaryContext = [];
      if (this._staleContinuationTimer) {
        clearTimeout(this._staleContinuationTimer);
        this._staleContinuationTimer = null;
      }
      if (this._activeSubagents.size > 0 || this._sdkBackgroundTasks.size > 0) {
        this._resetSdkTaskTracking(
          this._stopRequested ? "stopped" : "failed",
          this._stopRequested
            ? "Stopped by user"
            : "Claude SDK process ended before the task reported completion",
        );
      }
      this._leaveWarmIdle();
      this._isRunning = false;
      this._isWarmIdle = false;
      this._isCompacting = false;
      this._runStartedAt = null;
      this._compactStartedAt = null;
      this.activeInputQueue?.close();
      this.activeInputQueue = null;
      try { this.activeQuery?.close(); } catch {}
      this.activeQuery = null;
      this._idleProcessClosing = false;
      this._rejectPendingTurns(new Error("Claude SDK stream closed"));
      if (this._selfStartedRun) {
        this._selfStartedRun = false;
        this.onHarnessRunStateChanged?.(false);
      }
      this.onActivity?.();
      if (!this._replacingProcess) this.onClose?.();
      const staleRecovery = this._pendingStaleRecovery;
      this._pendingStaleRecovery = null;
      if (staleRecovery && !this._stopRequested) {
        const resumeSessionId = this.sessionId || this._resumeSessionId || undefined;
        void this.runQuery(staleRecovery.prompt, resumeSessionId, staleRecovery.messageId).catch((error: unknown) => {
          console.error(`[Watchdog] Stale-continuation recovery failed: ${error}`);
        });
      }
    }
      };
      this._queryConsumer = consumeQuery();
      return initialTurnPromise;
    } catch (err: unknown) {
      const errMsg = formatClaudeQueryError(err, "Unknown error starting query", this.cwd);
      console.error("Query setup error:", errMsg);
      if (err instanceof Error && err.stack) console.error(err.stack);
      this._leaveWarmIdle();
      this._isRunning = false;
      this._isWarmIdle = false;
      this._isCompacting = false;
      this._runStartedAt = null;
      this._compactStartedAt = null;
      this.activeInputQueue?.close();
      this.activeInputQueue = null;
      this.activeQuery = null;
      this._rejectPendingTurns(new Error(errMsg));
      if (!this._authErrorSent) {
        this.send({
          type: "error",
          message: errMsg,
        });
      }
      this.onActivity?.();
      this.onClose?.();
    }
  }

  /** Shows the sign-in card, or the manual sign-in hint when no URL could be made. */
  private _offerClaudeSignIn(): void {
    const fallback = () => this.send({
      type: "error",
      message: `Authentication failed. Run \`claude auth login\` on the server to re-authenticate.`,
      errorType: "authentication_failed",
      sessionId: this.sessionId || "",
    });
    this._startAuthLogin().then((url) => {
      if (!url) return fallback();
      this.send({ type: "claude_auth", url, sessionId: this.sessionId || "" });
      if (this.sessionId) {
        appendHistory(this.sessionId, { role: "assistant", content: `[claude_auth:${url}]`, timestamp: new Date().toISOString() });
      }
    }).catch(fallback);
  }

  /** Generate our own OAuth PKCE auth URL (no CLI subprocess needed). */
  private _startAuthLogin(): Promise<string | null> {
    this._authRequest = createClaudeAuthRequest();
    console.log(`[Auth] Generated OAuth URL: ${this._authRequest.authUrl}`);
    console.log(`[Auth] code_verifier: ${this._authRequest.codeVerifier.substring(0, 10)}...`);
    return Promise.resolve(this._authRequest.authUrl);
  }

  /** Exchange the OAuth code for tokens and save them where the Claude CLI reads them. */
  submitAuthCode(code: string): void {
    console.log(`[Auth] submitAuthCode called — pending=${!!this._authRequest}`);
    if (!this._authRequest) {
      console.error("[Auth] No pending auth flow (missing code_verifier or state)");
      this.send({
        type: "error",
        message: "No pending login session. Try sending a message to trigger auth again.",
      });
      return;
    }

    const request = this._authRequest;
    exchangeClaudeAuthCode(request, code)
      .then(() => {
      console.log("[Auth] Saved Claude OAuth tokens");
      this._sendAuthResult(true);
    })
      .catch((e: unknown) => {
      console.error(`[Auth] Claude auth failed: ${claudeErrorMessage(e)}`);
      this.send({ type: "error", message: `Authentication failed: ${claudeErrorMessage(e)}` });
      this._sendAuthResult(false);
    });
  }

  private _sendAuthResult(success: boolean): void {
    this._authRequest = null;
    this.send({
      type: "claude_auth_result",
      success,
      sessionId: this.sessionId || "",
    });
    if (this.sessionId) {
      appendHistory(this.sessionId, {
        role: "assistant",
        content: `[claude_auth_result:${success ? "success" : "failure"}]`,
        timestamp: new Date().toISOString(),
      });
    }
  }
}
