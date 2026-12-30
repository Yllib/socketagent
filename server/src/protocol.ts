import type { AccountInfo, AgentInfo, SDKControlGetContextUsageResponse, SDKFilesPersistedEvent, SDKSessionStateChangedMessage, SDKSystemMessage } from "@anthropic-ai/claude-agent-sdk";
import type { CodexSubagentStatus } from "./codex-subagent-state";
import type { TurnPlanStep } from "./generated/codex/types/v2/TurnPlanStep";
import type { MessagePhase } from "./generated/codex/types/MessagePhase";
import type { ScheduledTaskListing, ScheduledTask, TaskRun } from "./scheduled-task-store";
import type { ReasoningEffort } from "./generated/codex/types/ReasoningEffort";
import { isRecord } from "./value-guards";

// ── Backend selection ──

/**
 * Which agent backend drives the session. "claude" uses the Claude Agent SDK
 * (subscription auth via the Claude Code CLI). "codex" uses the OpenAI Codex
 * CLI (subscription auth via ChatGPT Plus/Pro). "gemini" uses Google's
 * Antigravity CLI (subscription auth via a Google AI plan). Defaults to
 * "claude" when omitted for backward compatibility with existing sessions.
 */
export const BACKENDS = ["claude", "codex", "gemini"] as const;
export type Backend = typeof BACKENDS[number];

/** The backend's name as people see it. */
export function backendName(backend: Backend): string {
  return backend === "codex" ? "Codex" : backend === "gemini" ? "Gemini" : "Claude";
}

export function isBackend(value: unknown): value is Backend {
  return typeof value === "string" && (BACKENDS as readonly string[]).includes(value);
}

/**
 * How long a session lives. A fleeting session is deleted once it has sat idle
 * (no turn running) for six hours; "permanent" is the default and the only
 * value a fleeting session can move to. Absent on stored records means
 * permanent, so older servers and apps see an ordinary session.
 */
export type SessionLifetime = "fleeting" | "permanent";

export type CodexDriver = "app-server";

// ── Transport capabilities ──

export const TRANSPORT_LANE_VERSION = 1;
export const UPLOAD_ACK_VERSION = 1;
export const BULK_RELAY_PAIRING_SUFFIX = ":bulk:v1";
export type TransportLane = "control" | "bulk";

// ── Client → Server messages ──

export interface PromptMessage {
  /** Stable draft identity before the native backend assigns a session ID. */
  clientConversationId?: string;
  type: "prompt";
  text: string;
  /** Stable client identity used for acknowledgement and idempotent retry. */
  messageId?: string;
  priority?: "now" | "next" | "later";
  sessionId?: string;
  cwd?: string;
  backend?: Backend;
  codexFastMode?: boolean;
  /**
   * Settings selected while composing a brand-new session. The server applies
   * these immediately before the first turn so the first prompt cannot race
   * separate setting messages.
   */
  initialSettings?: InitialSessionSettings;
}

export interface PromptReceivedServerMessage {
  type: "prompt_received";
  messageId: string;
  sessionId?: string;
  duplicate?: boolean;
}

export interface PromptFailedServerMessage {
  type: "prompt_failed";
  messageId: string;
  sessionId?: string;
  message: string;
  /** The session already showed an error card for this failure, so the app adds none. */
  errorShown?: boolean;
}

export type CodexGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export interface CodexGoal {
  threadId: string;
  objective: string;
  status: CodexGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodexGoalGetMessage {
  type: "codex_goal_get";
  requestId: string;
  sessionId: string;
}

export interface CodexGoalSetMessage {
  type: "codex_goal_set";
  requestId: string;
  sessionId: string;
  objective?: string;
  status?: CodexGoalStatus;
  tokenBudget?: number | null;
}

export interface CodexGoalClearMessage {
  type: "codex_goal_clear";
  requestId: string;
  sessionId: string;
}

/**
 * Realtime voice for a Codex session. The phone owns the WebRTC peer
 * connection and sends its SDP offer; the server starts `thread/realtime`
 * with it and relays the answer plus transcripts as `codex_realtime_event`.
 * Without `sessionId` the server uses the client's active session.
 */
export interface CodexRealtimeStartMessage {
  type: "codex_realtime_start";
  requestId: string;
  sessionId?: string;
  sdp: string;
  voice?: string;
}

export interface CodexRealtimeStopMessage {
  type: "codex_realtime_stop";
  sessionId?: string;
}

/** Typed input into a running realtime session, spoken by the realtime model. */
export interface CodexRealtimeTextMessage {
  type: "codex_realtime_text";
  sessionId?: string;
  text: string;
}

export interface CodexRealtimeListVoicesMessage {
  type: "codex_realtime_list_voices";
  requestId: string;
  sessionId?: string;
}

/**
 * The user picked up a call an agent placed with CallUser. `status_sync`
 * carries the open call as `agentCall`. The phone sends its SDP offer here and
 * follows the call through `codex_realtime_event` messages with this `callId`.
 */
export interface AgentCallAnswerMessage {
  type: "agent_call_answer";
  callId: string;
  requestId: string;
  sdp: string;
  voice?: string;
}

/** Turns down a ringing call. */
export interface AgentCallDeclineMessage {
  type: "agent_call_decline";
  callId: string;
}

/** Hangs up the call this phone answered. */
export interface AgentCallHangupMessage {
  type: "agent_call_hangup";
  callId: string;
}

/** Typed input into the running call. */
export interface AgentCallTextMessage {
  type: "agent_call_text";
  callId: string;
  text: string;
}

export interface RetractQueuedPromptMessage {
  type: "retract_queued_prompt";
  messageId: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface AnswerMessage {
  type: "answer";
  questionId: string;
  answers: Record<string, string>;
  sessionId?: string;
}

export interface PrivateIntegrationAuthRequestMessage {
  type: "private_integration_auth_request";
  requestId: string;
  integration: "outlook-auth" | "ibs-auth";
}

export interface BrowserFrameRequestMessage {
  type: "browser_frame_request";
  profile: string;
}

/**
 * Ask the server to stream the profile while a viewer is open on the phone.
 *
 * The server expires a watch that is not renewed, so the phone repeats this
 * while its viewer is showing and sends `watching: false` when it closes.
 */
export interface BrowserWatchMessage {
  type: "browser_watch";
  profile: string;
  watching: boolean;
}

/**
 * Close one browser window. Its profile's sign-ins stay saved. Servers
 * advertise this with `browserSessions.close`.
 *
 * In browser messages, `profile` is the browser's ID. A profile's first
 * window uses the profile's name; later ones add a suffix such as `~2`.
 */
export interface BrowserSessionCloseMessage {
  type: "browser_session_close";
  profile: string;
}

/**
 * Open a new browser window for a chat session without the agent, on the
 * Chrome profile named `profile`. Reusing a saved profile keeps its sign-ins;
 * a new name creates one. Servers advertise this with `browserSessions.start`
 * and answer with `browser_session_state`, or `browser_session_error`,
 * carrying `requestId`.
 */
export interface BrowserSessionStartMessage {
  type: "browser_session_start";
  sessionId: string;
  profile: string;
  url: string;
  requestId?: string;
}

/**
 * Move browser `profile` onto the saved profile `to`, at the same page. The
 * browser keeps its ID. Servers advertise this with `browserSessions.profiles`
 * and answer like `browser_session_start`.
 */
export interface BrowserProfileSwitchMessage {
  type: "browser_profile_switch";
  profile: string;
  to: string;
  requestId?: string;
}

/**
 * Copy browser `profile`'s Chrome profile to a new profile `name` and move the
 * browser onto the copy. Every window on the source profile reopens. Servers
 * advertise this with `browserSessions.profiles` and answer like
 * `browser_session_start`.
 */
export interface BrowserProfileSaveMessage {
  type: "browser_profile_save";
  profile: string;
  name: string;
  requestId?: string;
}

/** List saved browser profiles. Answered with `browser_profiles`. */
export interface BrowserProfilesRequestMessage {
  type: "browser_profiles_request";
}

/**
 * Delete a saved profile and its sign-ins. Servers advertise this with
 * `browserSessions.deleteProfile`, refuse a running profile, and answer with
 * `browser_profiles`, carrying `error` when nothing was deleted.
 */
export interface BrowserProfileDeleteMessage {
  type: "browser_profile_delete";
  profile: string;
}

/** A streamed frame is on screen. The server keeps only a couple of frames in transit. */
export interface BrowserFrameAckMessage {
  type: "browser_frame_ack";
  profile: string;
  seq: number;
}

/**
 * Switch the profile between a mobile and a desktop layout.
 *
 * Viewers share one browser, so this sets the mode for the profile rather than
 * for the viewer that asked, and it sticks until something asks otherwise.
 */
export interface BrowserViewportMessage {
  type: "browser_viewport";
  profile: string;
  width: number;
  height: number;
}

/**
 * Input from a viewer. `pointer` and `keyboard` forward the viewer's own
 * mouse, touch, and key events one at a time, in order, so the page receives
 * them as it would from a local device. Servers advertise them with
 * `browserSessions.nativeInput`.
 */
export interface BrowserSessionInputMessage {
  type: "browser_session_input";
  profile: string;
  action: "tap" | "text" | "key" | "scroll" | "navigate" | "reload" | "back" | "forward" | "clipboard_read" | "clipboard_write" | "pointer" | "keyboard" | "switch_tab" | "close_tab";
  /** The tab switch_tab shows or close_tab closes. */
  tabId?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  url?: string;
  /** Pointer: down, move, or up. Keyboard: down or up. */
  phase?: "down" | "move" | "up";
  button?: "left" | "middle" | "right" | "none";
  /** Buttons held during the event: 1 left, 2 right, 4 middle. */
  buttons?: number;
  clickCount?: number;
  /** Modifier keys held: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift. */
  modifiers?: number;
  /** DOM `KeyboardEvent.code` of the physical key, such as KeyA or ArrowLeft. */
  code?: string;
  repeat?: boolean;
}

/**
 * The viewer's answer to a browser_prompt. A response whose id no longer
 * matches the open prompt is ignored.
 */
export interface BrowserPromptResponseMessage {
  type: "browser_prompt_response";
  profile: string;
  id: string;
  /** False cancels: dismisses a dialog, leaves a picker unchanged, or declines sign-in. */
  accept: boolean;
  /** The chosen option, picker value, or prompt() text. */
  value?: string;
  /** Server paths of uploaded files, inside the prompt's uploadDir. */
  files?: string[];
  username?: string;
  password?: string;
}

export interface BrowserRuntimeInstallMessage {
  type: "browser_runtime_install";
  profile: string;
  url: string;
  label?: string;
}

export interface SecureInputResponseMessage {
  type: "secure_input_response";
  requestId: string;
  value?: string;
  secretId?: string;
  sessionId?: string;
  cancelled?: boolean;
}

export interface SecureInputStoreMessage {
  type: "secure_input_store";
  label: string;
  value: string;
  reason?: string;
  envHint?: string;
  scope?: "session" | "project" | "global";
  sessionId?: string;
  cwd?: string;
  clientRequestId?: string;
}

export interface SecretInventoryRequestMessage {
  type: "secret_inventory_request";
  requestId?: string;
  sessionId?: string;
  cwd?: string;
}

export interface SecretReplaceMessage {
  type: "secret_replace";
  requestId: string;
  secretId: string;
  value: string;
  label?: string;
  envHint?: string;
  sessionId?: string;
  cwd?: string;
}

export interface SecretDeleteMessage {
  type: "secret_delete";
  requestId: string;
  secretId: string;
  sessionId?: string;
  cwd?: string;
}

export interface HtmlPlanListMessage {
  type: "html_plan_list";
  requestId?: string;
  sessionId: string;
}

export interface HtmlPlanRenameMessage {
  type: "html_plan_rename";
  requestId: string;
  sessionId: string;
  planId: string;
  title: string;
}

export interface HtmlPlanDeleteMessage {
  type: "html_plan_delete";
  requestId: string;
  sessionId: string;
  planId: string;
}

export interface HtmlPlanRevisionListMessage {
  type: "html_plan_revision_list";
  requestId: string;
  sessionId: string;
  planId: string;
}

export interface HtmlPlanRevisionGetMessage {
  type: "html_plan_revision_get";
  requestId: string;
  sessionId: string;
  planId: string;
  revision: number;
  baseRevision?: number;
}

export interface HtmlPlanRollbackMessage {
  type: "html_plan_rollback";
  requestId: string;
  sessionId: string;
  planId: string;
  revision: number;
}

export interface NewSessionMessage {
  type: "new_session";
  cwd?: string;
  /** Which agent backend to use. Defaults to "claude" if omitted. */
  backend?: Backend;
  /** Omitted means permanent. */
  lifetime?: SessionLifetime;
}

export interface ResumeSessionMessage {
  /** Supplied when resuming a native session not yet present in local metadata. */
  cwd?: string;
  backend?: Backend;
  /** Hash of the cached entries and revisions, not just the last position. */
  knownHistoryDigest?: string;
  type: "resume_session";
  sessionId: string;
  /** Correlates the initial history snapshot with the view that requested it. */
  historyRequestId?: string;
  /** Last durable transcript position already cached by this client. */
  knownSessionSeq?: number;
  /** Oldest history offset represented by the client's cached snapshot. */
  knownHistoryOffset?: number;
  /** Number of contiguous durable entries represented by the cached snapshot. */
  knownHistoryEntryCount?: number;
  /**
   * `[sessionSeq, revision]` for the newest cached entries, ascending. The
   * server answers with every entry in that range the client lacks or holds
   * at an older revision, plus everything newer. Unlike the window fields
   * above, this stays valid when the cache skipped entries that never had a
   * live event (run boundaries, notifications, task states).
   */
  knownEntryRevisions?: number[][];
  /** sha256 of `${sessionSeq}:${entryId}\n` over the same entries, so a reused sequence is caught. */
  knownEntryIdentityDigest?: string;
  /**
   * `[sessionSeq, revision]` for cached entries older than
   * `knownEntryRevisions` whose revision is above 1, ascending. The server
   * then resends only the older cards whose stored revision is newer. Without
   * it, every revised card in the cached window is resent.
   */
  knownOlderRevisions?: number[][];
  /** Optional client trace identifier for click-to-ready diagnostics. */
  openTraceId?: string;
}

export interface SessionEventAckMessage {
  type: "session_event_ack";
  sessionId: string;
  deliveryId: string;
}

export interface ClientEventErrorMessage {
  type: "client_event_error";
  sessionId?: string;
  eventType?: string;
  deliveryId?: string;
  toolUseId?: string;
  message: string;
}

/**
 * What the app's connection to this computer did lately: dials, closes, route
 * changes, trips to the background. The computer prints it in its own log, so
 * a slow connect can be read from both ends.
 */
export interface ConnectionLogMessage {
  type: "connection_log";
  /** `at` is the app's clock, in milliseconds since 1970. */
  entries: { at: number; event: string }[];
}

export interface ListSessionsMessage {
  type: "list_sessions";
}

export interface GetServerSettingsMessage {
  type: "get_server_settings";
}

export interface SetCodexDriverMessage {
  type: "set_codex_driver";
  driver: CodexDriver;
}

export interface SetServerSettingsMessage {
  type: "set_server_settings";
  defaultCwd?: string;
  systemPrompt?: string;
  /**
   * Server-wide Claude auto-compaction window in tokens. SocketAgent defaults
   * an absent setting to 250,000. Null explicitly restores the SDK/model
   * default.
   */
  claudeAutoCompactWindow?: number | null;
  /** Days to keep files sent with SendFile, 0 to 3650. Zero keeps them forever. */
  sentFileRetentionDays?: number;
  /** Migration helper: seed the server only when it has no prompt yet. */
  systemPromptIfUnset?: string;
}

export interface BackendInstallMessage {
  type: "backend_install";
  backend: Backend;
  reinstall?: boolean;
  authenticate?: boolean;
  forceAuthenticate?: boolean;
  authMethod?: "device" | "browser";
  operation?: "repair" | "auth";
  requestId?: string;
}

export interface BackendInstallCancelMessage {
  type: "backend_install_cancel";
  backend: Backend;
  requestId?: string;
}

export interface DeleteSessionMessage {
  type: "delete_session";
  sessionId: string;
}

/** Turns a fleeting session permanent. One-way: there is no reverse message. */
export interface MakeSessionPermanentMessage {
  type: "make_session_permanent";
  sessionId: string;
}

/**
 * Moves a session out from under the agent that started it. It becomes a
 * normal chat: top level, permanent, and its questions go to the user.
 */
export interface DetachSessionMessage {
  type: "detach_session";
  sessionId: string;
}

/** Turns a helper session's working card and finished notification on or off. */
export interface SetSessionNotificationsMessage {
  type: "set_session_notifications";
  sessionId: string;
  enabled: boolean;
}

export interface RenameSessionMessage {
  type: "rename_session";
  sessionId: string;
  title: string;
}

/** Hides completed tasks for every client. Keys follow taskDisplayKey. */
export interface DismissTasksMessage {
  type: "dismiss_tasks";
  sessionId: string;
  keys: string[];
}

export interface AbortMessage {
  type: "abort";
  sessionId?: string;
  /** Stable id reused until the client receives abort_ack. */
  requestId?: string;
}

/**
 * Runs a prompt on any stored session without moving this connection's open
 * session, for the app's extra XR chat windows. A `prompt` naming another
 * session rebinds the connection, which would cut the open chat's stream.
 * A running session takes it at its next safe point, like a mid-run message.
 * A failure is answered with `side_prompt_ack`.
 */
export interface SidePromptMessage {
  type: "side_prompt";
  sessionId: string;
  text: string;
  /** Echoed in the ack so the app can match it. */
  messageId: string;
}

export interface InterruptMessage {
  type: "interrupt";
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface SetTtsMessage {
  type: "set_tts";
  enabled: boolean;
}

export interface SetTtsEngineMessage {
  type: "set_tts_engine";
  engine: "system" | "kokoro_server" | "kokoro_device";
  voice?: string;
  speed?: number;
}

export interface RequestTtsAudioMessage {
  type: "request_tts_audio";
  text: string;
  voice?: string;
  speed?: number;
}

export interface RequestFileMessage {
  type: "request_file";
  filePath: string;
  fileId?: string;
  offsetBytes?: number;
  transferToken?: string;
  expectedFileVersion?: string;
  downloadProtocolVersion?: number;
}

export interface LoadMoreHistoryMessage {
  type: "load_more_history";
  sessionId: string;
  offset: number;
  limit: number;
  /** Correlates an older-history page with the pagination request. */
  requestId?: string;
}

export interface CheckCwdMessage {
  type: "check_cwd";
  path: string;
  requestId?: string;
}

export interface CreateCwdMessage {
  type: "create_cwd";
  path: string;
  requestId?: string;
}

export interface ListDirectoryMessage {
  type: "list_directory";
  path?: string;
  requestId?: string;
}

export interface FileManagerListMessage {
  type: "file_manager_list";
  requestId?: string;
  path?: string;
  includeHidden?: boolean;
  offset?: number;
  limit?: number;
  anchorPath?: string;
}

export interface FileManagerStatMessage {
  type: "file_manager_stat";
  requestId?: string;
  path: string;
}

export interface MacosPermissionStatusMessage {
  type: "macos_permission_status";
  requestId?: string;
  path?: string;
}

export interface MacosPermissionActionMessage {
  type: "macos_permission_action";
  requestId?: string;
  action: "open_settings" | "reveal_helper" | "restart";
}

export interface FileManagerSetProtectedMessage {
  type: "file_manager_set_protected";
  requestId?: string;
  path: string;
  protected: boolean;
  label?: string;
  pattern?: "exact" | "directory";
}

export interface FileManagerDownloadMessage {
  type: "file_manager_download";
  downloadProtocolVersion?: number;
  requestId?: string;
  path: string;
  fileId?: string;
  offsetBytes?: number;
  transferToken?: string;
  expectedFileVersion?: string;
}

export interface FileManagerReadTextMessage {
  type: "file_manager_read_text";
  requestId?: string;
  path: string;
  maxBytes?: number;
}

export interface FileManagerWriteTextMessage {
  type: "file_manager_write_text";
  requestId?: string;
  path: string;
  content: string;
}

/**
 * Memory card actions. The path must be a memory file under Claude Code's
 * projects folder; the server refuses anything else. sessionId names the chat
 * whose cards should show the result.
 */
export interface MemoryReadMessage {
  type: "memory_read";
  requestId?: string;
  path: string;
}

export interface MemoryWriteMessage {
  type: "memory_write";
  requestId?: string;
  sessionId?: string;
  path: string;
  content: string;
}

export interface MemoryDeleteMessage {
  type: "memory_delete";
  requestId?: string;
  sessionId?: string;
  path: string;
}

/**
 * Puts a deleted memory back from the card's own history entry. The server
 * takes the path and text from that entry, never from the app.
 */
export interface MemoryRestoreMessage {
  type: "memory_restore";
  requestId?: string;
  sessionId: string;
  entryId: string;
}

/** Asks for every Codex and Claude config file the computer lets the app edit. */
export interface BackendConfigListMessage {
  type: "backend_config_list";
  requestId?: string;
}

export interface BackendConfigReadMessage {
  type: "backend_config_read";
  requestId?: string;
  /** A BackendConfigFile id. The server resolves the path; the app never sends one. */
  id: string;
}

export interface BackendConfigWriteMessage {
  type: "backend_config_write";
  requestId?: string;
  id: string;
  content: string;
  /** The version the editor loaded, or null when the file did not exist. The save is refused when the file has changed since. */
  expectedVersion: string | null;
}

export interface FileManagerMkdirMessage {
  type: "file_manager_mkdir";
  requestId?: string;
  path: string;
}

export interface FileManagerRenameMessage {
  type: "file_manager_rename";
  requestId?: string;
  fromPath: string;
  toName: string;
}

export interface FileManagerDeleteMessage {
  type: "file_manager_delete";
  requestId?: string;
  path: string;
  recursive?: boolean;
}

export interface FileManagerUploadStartMessage {
  type: "file_manager_upload_start";
  requestId?: string;
  uploadId: string;
  targetDir: string;
  fileName: string;
  fileSize: number;
  totalChunks: number;
  chunkSize: number;
  conflictPolicy?: "fail" | "rename" | "overwrite";
}

export interface ClearContextMessage {
  type: "clear_context";
  sessionId: string;
}

export interface CompactContextMessage {
  type: "compact_context";
  sessionId?: string;
}

export interface GetSessionMemoryMessage {
  type: "get_session_memory";
  sessionId: string;
  requestId?: string;
}

export interface UpsertSessionMemoryMessage {
  type: "upsert_session_memory";
  sessionId: string;
  requestId?: string;
  entryId?: string;
  kind: "active_work" | "decision" | "constraint" | "preference" | "project_fact" | "open_question";
  text: string;
  pinned?: boolean;
  status?: "active" | "superseded";
  sourceSessionSeq?: number;
  sourceEntryId?: string;
}

export interface DeleteSessionMemoryMessage {
  type: "delete_session_memory";
  sessionId: string;
  requestId?: string;
  entryId: string;
}

export interface SetSessionMemorySettingsMessage {
  type: "set_session_memory_settings";
  sessionId: string;
  requestId?: string;
  autoRollover?: boolean;
  maxCompactions?: number;
  maxPostCompactionTokens?: number;
  recentRuns?: number;
}

export interface RolloverSessionMemoryMessage {
  type: "rollover_session_memory";
  sessionId: string;
  requestId?: string;
}

export interface CodexRollbackThreadMessage {
  type: "codex_rollback_thread";
  sessionId?: string;
  numTurns: number;
}

export interface CodexCollaborationModesMessage {
  type: "codex_collaboration_modes";
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface SetCodexCollaborationModeMessage {
  type: "set_codex_collaboration_mode";
  mode: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

/**
 * Moves a chat to another harness between turns. The chat keeps its ID,
 * history and tasks; its next prompt starts a fresh thread on [backend] that
 * opens with a handoff of the conversation so far. The answer is
 * `backend_switched`, or `backend_switch_failed` with a message.
 */
export interface SwitchBackendMessage {
  type: "switch_backend";
  sessionId: string;
  backend: Backend;
  /** A model of the new harness to start on. Without it the harness's default. */
  model?: string;
}

export interface ArchiveSessionMessage {
  type: "archive_session";
  sessionId: string;
}

export interface TransferJobConfig {
  jobId: string;
  role: "source" | "destination" | "local";
  sessionId: string;
  targetCwd: string;
  targetBackend: Backend;
  mode: "move" | "clone";
  nativeMode: "exact" | "handoff";
  /** "truncated" keeps only the stored preview of large tool outputs. Defaults to "full". */
  transcript?: "full" | "truncated";
  relayUrl?: string;
  ticket?: string;
  peerPublicKey?: string;
  /**
   * base64 of 32 bytes, the same value in both computers' start messages.
   * With it the two computers run a transport v2 handshake for the job and
   * refuse static-box frames. Without it the job uses the static box.
   */
  transferSecret?: string;
}

export interface SessionTransferJobMessage {
  type: "session_transfer_job";
  requestId: string;
  action: "start" | "status" | "list";
  jobId?: string;
  config?: TransferJobConfig;
}

/** Asks the source for transcript sizes so the user can choose to truncate a very large one. */
export interface SessionTransferEstimateMessage {
  type: "session_transfer_estimate";
  requestId: string;
  sessionId: string;
}

export interface SessionTransferExportMessage {
  type: "session_transfer_export";
  requestId: string;
  sessionId: string;
}

export interface SessionTransferImportMessage {
  type: "session_transfer_import";
  requestId: string;
  bundlePath: string;
  expectedSha256: string;
  targetCwd: string;
  targetBackend: Backend;
  mode: "move" | "clone";
  nativeMode: "exact" | "handoff";
}

export interface SessionTransferDiscardMessage {
  type: "session_transfer_discard";
  requestId: string;
  bundlePath: string;
}

export interface ListArchivesMessage {
  type: "list_archives";
}

export interface GetArchiveHistoryMessage {
  type: "get_archive_history";
  sid: string;
  ts: string;
}

export interface RestoreArchiveMessage {
  type: "restore_archive";
  sid: string;
  ts: string;
}

export interface DeleteArchiveMessage {
  type: "delete_archive";
  sid: string;
  ts: string;
}

export interface UploadStartMessage {
  type: "upload_start";
  uploadId: string;
  fileName: string;
  fileSize: number;
  totalChunks: number;
  chunkSize?: number;
  sessionId?: string;
  cwd?: string;
}

export interface UploadChunkMessage {
  type: "upload_chunk";
  uploadId: string;
  chunkIndex: number;
  data: string;
}

/** Binary-frame variant of upload_chunk — `data` is raw bytes, no base64 inflation. */
export interface UploadChunkBinMessage {
  type: "upload_chunk_bin";
  uploadId: string;
  chunkIndex: number;
  data: Buffer;
}

/** Changes the connection's view subscriptions. Validated by parseViewSet in view-hub.ts. */
export interface ViewSetClientMessage {
  type: "view_set";
  version?: unknown;
  reset?: unknown;
  add?: unknown;
  remove?: unknown;
  /** Why the app reset, for the server log. */
  reason?: unknown;
}

/** Phone announces its wire-format support after key exchange. */
export interface ClientCapabilitiesMessage {
  type: "client_capabilities";
  lane?: TransportLane;
  transportLaneVersion?: number;
  uploadAckVersion?: number;
  binaryEnvelope?: boolean;
  binaryFileDownloadVersion?: number;
  /**
   * Version 1 means the client acknowledges only after its live reducer has
   * applied a tracked session event. Do not infer this from the legacy boolean:
   * app v1.0.114 advertised that flag before it implemented acknowledgements.
   */
  sessionEventAckVersion?: number;
  /** @deprecated Ambiguous compatibility flag; never enables tracked delivery. */
  sessionEventAck?: boolean;
}

export interface SetRawModeMessage {
  type: "set_raw_mode";
  enabled: boolean;
  sessionId?: string;
}

/**
 * Direct E2E auth, sent only after the NaCl key exchange. Without a token,
 * only a loopback client can ask, and its key has to be approved like a
 * relay device; name and platform describe it for that approval.
 */
export interface DirectAuthMessage {
  type: "direct_auth";
  token?: string;
  name?: string;
  platform?: DevicePlatform;
  lane?: TransportLane;
  transportLaneVersion?: number;
  uploadAckVersion?: number;
  binaryEnvelope?: boolean;
  binaryFileDownloadVersion?: number;
  sessionEventAckVersion?: number;
  /** @deprecated Ambiguous compatibility flag; never enables tracked delivery. */
  sessionEventAck?: boolean;
}

export const SESSION_EVENT_ACK_VERSION = 1;
export const MONITOR_OUTPUT_ACK_VERSION = 2;

export function supportsSessionEventAcknowledgement(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const version = message.sessionEventAckVersion;
  return typeof version === "number"
    && Number.isInteger(version)
    && version >= SESSION_EVENT_ACK_VERSION;
}

export function supportsMonitorOutputAcknowledgement(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const version = message.sessionEventAckVersion;
  return typeof version === "number"
    && Number.isInteger(version)
    && version >= MONITOR_OUTPUT_ACK_VERSION;
}

export interface FileDownloadAckMessage {
  ready?: boolean;
  type: "file_download_ack";
  fileId: string;
  transferToken?: string;
  receivedBytes: number;
}

export interface TerminalAttachMessage {
  type: "terminal_attach";
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalInputMessage {
  type: "terminal_input";
  data: string;
}

export interface TerminalResizeMessage {
  type: "terminal_resize";
  cols: number;
  rows: number;
}

export interface TerminalDetachMessage {
  type: "terminal_detach";
}

/**
 * Every project board this computer may use, with the secret and the chats
 * on this computer in each project (docs/project-boards.md). The app sends
 * the full set on every connect and change; it replaces what the server held.
 */
export interface ProjectBoardGrantsMessage {
  type: "project_board_grants";
  boards: {
    projectId: string;
    name: string;
    /** Standard base64 of the 32-byte board secret. */
    secret: string;
    sessionIds: string[];
  }[];
}

/**
 * Asks for the secret this computer holds for [projectId]'s board, so an app
 * that lost it can turn the same board back on instead of making a new one.
 */
export interface ProjectBoardKeyRequestMessage {
  type: "project_board_key_request";
  projectId: string;
}

export interface TerminalKillMessage {
  type: "terminal_kill";
}

export interface RegisterPushTokenMessage {
  type: "register_push_token";
  fcmToken: string;
  platform?: string;
  appServerId?: string;
  deliveryRoute?: "relay" | "direct";
  firebaseProjectId?: string;
}

export interface UnregisterPushTokenMessage {
  type: "unregister_push_token";
  fcmToken: string;
  appServerId?: string;
}

export interface GetPushRegistrationMessage {
  type: "get_push_registration";
  fcmToken: string;
  appServerId?: string;
  deliveryRoute?: "relay" | "direct";
}

export interface SetEffortMessage {
  type: "set_effort";
  effort: "minimal" | "low" | "medium" | "high" | "max" | "xhigh" | "ultra";
  /** Another session than the open one, such as an XR side chat's. */
  sessionId?: string;
}

export interface SetCodexFastModeMessage {
  type: "set_codex_fast_mode";
  enabled: boolean;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface SetClaudeAutoCompactMessage {
  type: "set_claude_auto_compact";
  enabled: boolean;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface SetClaudeAutoCompactWindowMessage {
  type: "set_claude_auto_compact_window";
  /** Per-session override in tokens. Omit when clearing the override. */
  window?: number;
  /** Remove the session override and inherit the server setting. */
  clearOverride?: boolean;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface SetThinkingMessage {
  type: "set_thinking";
  /** Another session than the open one, such as an XR side chat's. */
  sessionId?: string;
  thinking:
    | { type: "adaptive" }
    | { type: "enabled"; budgetTokens: number }
    | { type: "disabled" };
}

export interface SetDisallowedToolsMessage {
  type: "set_disallowed_tools";
  tools: string[];
  sessionId?: string;
}

/** Replaces a Claude session's extra folders. Applies from the next prompt. */
export interface SetAdditionalDirectoriesMessage {
  type: "set_additional_directories";
  directories: string[];
  sessionId?: string;
}

export interface SetSystemPromptMessage {
  type: "set_system_prompt";
  prompt: string;
  sessionId?: string;
  /** Apply the server default without storing it as a session override. */
  inherited?: boolean;
  /** Remove a previously persisted session override. */
  clearOverride?: boolean;
}

// Codex advertises effort names in its model catalog; newer names must survive
// storage and forwarding even when our manual selector has not added them yet.
export type AgentEffort = ReasoningEffort;

export type AgentThinkingSetting =
  | { type: "adaptive" }
  | { type: "enabled"; budgetTokens: number }
  | { type: "disabled" };

export interface AgentSessionSettings {
  model?: string;
  effort?: AgentEffort;
  thinking?: AgentThinkingSetting;
  codexFastMode?: boolean;
  codexCollaborationMode?: string;
  claudeAutoCompact?: boolean;
  /** Per-session override; absent means inherit the server setting. */
  claudeAutoCompactWindow?: number;
  disallowedTools?: string[];
  systemPrompt?: string;
  /** Claude only. Absolute folders the session may use besides its working
   * directory, like `claude --add-dir`. */
  additionalDirectories?: string[];
  /** Connected apps the user approved for the lifetime of this session. */
  connectedAppApprovals?: string[];
}

export interface InitialSessionSettings extends AgentSessionSettings {
  permissionMode?: string;
}

export interface StopTaskMessage {
  type: "stop_task";
  taskId: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

/** Moves a running Claude Bash command or subagent, or a SocketAgent tool on
 *  any backend, to the background, so the turn carries on without waiting. */
export interface BackgroundTaskMessage {
  type: "background_task";
  toolUseId: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

/** Drops the tool call the agent is waiting on. The agent carries on without its result. */
export interface InterruptToolMessage {
  type: "interrupt_tool";
  /** The tool's name as its card shows it, for the note the agent gets. */
  tool: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface StopMonitorMessage {
  type: "stop_monitor";
  taskId: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface ForkSessionMessage {
  type: "fork_session";
  sessionId: string;
}

export interface SetModelMessage {
  type: "set_model";
  model?: string;
  /** Session to change. Older apps omit it and change the attached session. */
  sessionId?: string;
}

export interface SetPermissionModeMessage {
  type: "set_permission_mode";
  mode: string;
  /** Another session than the open one, such as an XR side chat's. */
  sessionId?: string;
}

/** A session's header values, in its transcript view's meta. */
export interface TranscriptHeader {
  backend: Backend;
  model?: string;
  effort?: AgentEffort;
  thinking?: AgentThinkingSetting;
  codexFastMode?: boolean;
  claudeAutoCompact?: boolean;
  permissionMode?: string;
  lastUsage?: SessionInfo["lastUsage"];
  lastContextUsage?: SessionInfo["lastContextUsage"];
}

export interface McpStatusRequestMessage {
  type: "mcp_status";
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface GetContextUsageMessage {
  type: "get_context_usage";
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

/** Requests the stored full output of one command. */
export interface GetFullOutputMessage {
  type: "get_full_output";
  sessionId: string;
  toolUseId: string;
}

export interface GetSdkEventHistoryMessage {
  type: "get_sdk_event_history";
  sessionId?: string;
  limit?: number;
}

export interface McpReconnectMessage {
  type: "mcp_reconnect";
  serverName: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface McpToggleMessage {
  type: "mcp_toggle";
  serverName: string;
  enabled: boolean;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

/** Starts an OAuth sign-in for an MCP server whose mcp_status entry sets signIn. */
export interface McpLoginMessage {
  type: "mcp_login";
  serverName: string;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface RewindMessage {
  type: "rewind";
  userMessageUuid: string;
  dryRun?: boolean;
  /** The session to act on. Without it the request acts on the connection's open session. */
  sessionId?: string;
}

export interface RewindConversationMessage {
  type: "rewind_conversation";
  sessionId?: string;
  userMessageUuid: string;
  dryRun?: boolean;
  rewindFiles?: boolean; // default true — set false to rewind conversation only, leaving files as-is
}

export interface BranchFromMessage {
  type: "branch_from_message";
  sessionId: string;
  userMessageUuid: string;
}

export interface SyncDesktopMessage {
  type: "sync_desktop";
  sessionId: string;
}

export interface ListSdkSessionsMessage {
  type: "list_sdk_sessions";
  /** Exact folder to inspect. Omit with all=true for machine-wide search. */
  cwd?: string;
  /** Include sessions whose working directory is below cwd. */
  recursive?: boolean;
  /** Search title, prompt preview, cwd, and backend. */
  query?: string;
  /** Search all indexed native and tracked sessions on this computer. */
  all?: boolean;
  requestId?: string;
  limit?: number;
}

export interface ScheduleTaskMessage {
  /** When set, the server answers with scheduled_task_save_result instead of a bare error. */
  requestId?: string;
  /** Optional session on this server to receive results and continue its agent. */
  linkedSessionId?: string;
  type: "schedule_task";
  name?: string;
  prompt: string;
  cwd: string;
  backend?: Backend;
  codexDriver?: CodexDriver;
  model?: string;
  effort?: AgentEffort;
  permissionMode?: string;
  /** Any time Date can parse; the server stores it as ISO. */
  scheduledTime: string;
  recurrence?: ScheduledTaskRecurrenceInput;
  /** Carry summaries from the two most recent runs into a fresh session. */
  reuseSession?: boolean;
  notificationMode?: "completion" | "quiet";
}

/** A task's repeat rule as a client sends it. The server rejects custom intervals under a minute. */
export interface ScheduledTaskRecurrenceInput {
  type: "once" | "daily" | "weekly" | "monthly" | "custom";
  /** For "custom". */
  intervalMs?: number;
  /** For "weekly": 0=Sun ... 6=Sat. Unset repeats on the scheduled time's weekday. */
  daysOfWeek?: number[];
}

export interface ListScheduledTasksMessage {
  type: "list_scheduled_tasks";
}

/** Asks for a harness's cached model list without opening a session. */
export interface GetModelCatalogMessage {
  type: "get_model_catalog";
  backend: Backend;
}

/** Asks for one task's full run history; the list carries only recent runs. */
export interface GetScheduledTaskRunsMessage {
  type: "get_scheduled_task_runs";
  taskId: string;
}

export interface CancelScheduledTaskMessage {
  type: "cancel_scheduled_task";
  taskId: string;
}

export interface ExecuteScheduledTaskMessage {
  type: "execute_scheduled_task";
  taskId: string;
}

export interface UpdateScheduledTaskMessage {
  type: "update_scheduled_task";
  /** When set, the server answers with scheduled_task_save_result instead of a bare error. */
  requestId?: string;
  taskId: string;
  name?: string;
  prompt?: string;
  cwd?: string;
  backend?: Backend;
  codexDriver?: CodexDriver | null;
  model?: string | null;
  /** null clears effort, access and the linked session. */
  effort?: AgentEffort | null;
  permissionMode?: string | null;
  linkedSessionId?: string | null;
  /** A future time re-arms a completed or failed task. */
  scheduledTime?: string;
  recurrence?: ScheduledTaskRecurrenceInput | null;
  /** Carry summaries from the two most recent runs into a fresh session. */
  reuseSession?: boolean;
  notificationMode?: "completion" | "quiet";
}

export interface DeleteScheduledTaskMessage {
  type: "delete_scheduled_task";
  taskId: string;
}

export interface MarkScheduledTaskReadMessage {
  type: "mark_scheduled_task_read";
  taskId: string;
  read: boolean;
}

export interface ArchiveScheduledTaskMessage {
  type: "archive_scheduled_task";
  taskId: string;
}

export interface RestoreScheduledTaskMessage {
  type: "restore_scheduled_task";
  taskId: string;
}

// ── Device keys and computer links ──

/** "connector" is an AI client (Claude, ChatGPT) signed in through the AI connector. */
export type DeviceKind = "device" | "computer" | "connector";
export type DevicePlatform = "android" | "windows" | "linux" | "macos" | "ios" | "web" | "computer" | "connector";
export type DeviceRegistryMode = "learning" | "enforced";
/** "ask" puts an approval card in the source chat; the user may allow the rest of that chat. */
export type ComputerConfirm = "ask" | "never";

/** What a linked computer may do here. The target enforces it. */
export interface ComputerAccess {
  read: boolean;
  agents: boolean;
  commands: boolean;
}

/**
 * Old path only. Sent inside the encrypted box by a peer the key exchange
 * left pending. A correct token records the key while the computer is not
 * locked; anything else is told `not_approved`. Recorded devices send it
 * without a token to update their name. A v2 device never sends it.
 */
export interface DeviceAuthMessage {
  type: "device_auth";
  token?: string;
  name?: string;
  platform?: DevicePlatform;
}

export interface DeviceListMessage {
  type: "device_list";
  requestId?: string;
}

export interface DeviceApproveMessage {
  type: "device_approve";
  requestId?: string;
  publicKey: string;
  name?: string;
}

/**
 * A recorded device on a v2 channel tells the computer its account's pass
 * key. `pass` is that key's signature over the sender's own device key, which
 * proves the sender holds it. `retired` lists pass keys the account dropped
 * when its master key changed, and the computer never trusts those again.
 *
 * From a sender that came in by the pairing code, or by Allow from such a
 * device, the computer trusts the pass key while that sender, or another
 * like it that sent the same key, stays recorded. It also deletes the
 * records the retired keys vouched for. From a sender a pass put on record,
 * the pass key is noted and trusted for nothing, and no record is deleted.
 */
export interface AccountPassKeyMessage {
  type: "account_pass_key";
  requestId?: string;
  pass: { k: string; s: string };
  retired?: string[];
}

export interface DeviceDenyMessage {
  type: "device_deny";
  requestId?: string;
  publicKey: string;
}

/** Moves the key to the removed list and closes its channels on every path.
 *  For device keys this also makes a new pairing secret and rotates
 *  AUTH_TOKEN. `keepToken` skips only the token rotation: the app forgets a
 *  device whose install is gone, and the devices that stay keep their token. */
export interface DeviceRemoveMessage {
  type: "device_remove";
  requestId?: string;
  publicKey: string;
  keepToken?: boolean;
}

/**
 * Makes a new pairing secret and a new AUTH_TOKEN, so old codes and
 * screenshots stop working. The relay room stays. Devices on an open v2
 * control channel get the new secret in `pairing_update`.
 */
export interface PairingResetMessage {
  type: "pairing_reset";
  requestId?: string;
}

/**
 * A recorded device on an old-path channel with session keys asks for the
 * pairing secret, so it can move to transport v2. Refused on a static-box
 * channel. Answered with `pairing_upgrade_result`.
 */
export interface PairingUpgradeMessage {
  type: "pairing_upgrade";
  requestId: string;
}

/** Locks the computer: a new device with the code then waits for Allow. Replies with device_list_result. */
export interface DeviceLockMessage {
  type: "device_lock";
  requestId?: string;
}

/**
 * Grants another computer's server key access here (target side of a link).
 * With `oneTime`, the target allows exactly one request whose
 * `oneTimeDigest` matches and leaves any existing access as it was.
 */
export interface DeviceAuthorizeMessage {
  type: "device_authorize";
  requestId?: string;
  publicKey: string;
  kind: "computer";
  name: string;
  access: ComputerAccess;
  confirm: ComputerConfirm;
  /** Unix ms when the link ends. Absent means it lasts until removed. */
  expiresAt?: number;
  oneTime?: { digest: string };
  /**
   * base64 of 32 bytes, the same value the source gets in `computer_link_set`.
   * The target stores it on the source's record and the link runs on
   * transport v2. Absent keeps whatever the record has.
   */
  linkSecret?: string;
}

export interface LinkRoomInfoMessage {
  type: "link_room_info";
  requestId?: string;
}

/** Current AI connector settings and status. Replies with ai_connector_status. */
export interface AiConnectorGetMessage {
  type: "ai_connector_get";
  requestId?: string;
}

/** Changes AI connector settings. Omitted fields keep their value. Replies with ai_connector_status. */
export interface AiConnectorSetMessage {
  type: "ai_connector_set";
  requestId?: string;
  enabled?: boolean;
  /** The HTTPS origin the user's tunnel exposes, for example https://agent.example.com. Empty clears it. */
  publicUrl?: string;
  /** Loopback port the connector listens on for the tunnel. */
  port?: number;
}

/** Changes what one AI connector client may do here. Replies with device_list_result. */
export interface AiConnectorClientSetMessage {
  type: "ai_connector_client_set";
  requestId?: string;
  publicKey: string;
  access?: ComputerAccess;
  confirm?: ComputerConfirm;
}

/** Source side of a link: store the target and connect to its link room. */
export interface ComputerLinkSetMessage {
  type: "computer_link_set";
  requestId?: string;
  name: string;
  targetPubkey: string;
  relayUrl: string;
  linkRoom: string;
  ticket: string;
  ticketExpiresAt: number;
  access: ComputerAccess;
  confirm: ComputerConfirm;
  /** Unix ms when the link ends. Absent means it lasts until removed. */
  expiresAt?: number;
  /**
   * base64 of 32 bytes, the same value the target got in `device_authorize`.
   * A link with one connects with transport v2 and never falls back. Absent
   * keeps whatever the stored link has.
   */
  linkSecret?: string;
}

export interface ComputerLinkRemoveMessage {
  type: "computer_link_remove";
  requestId?: string;
  targetPubkey: string;
}

/** Source side: ask the target for its current access and confirm settings, then reply with the link list. */
export interface ComputerLinkRefreshMessage {
  type: "computer_link_refresh";
  requestId?: string;
  targetPubkey: string;
}

export interface ComputerLinkListMessage {
  type: "computer_link_list";
  requestId?: string;
}

/** The app's computer names and keys, so agents can ask for access by name. */
export interface KnownComputersMessage {
  type: "known_computers";
  computers: Array<{ name: string; serverPubkey: string }>;
}

/** NaCl box from the app's device key to the target's key over the approval claims. */
export interface ComputerApprovalToken {
  from: string;
  n: string;
  c: string;
}

export interface ComputerAccessAnswerMessage {
  type: "computer_access_answer";
  requestId: string;
  sessionId?: string;
  /**
   * once and chat answer an approval card. On a link card, action allows the
   * one request the card shows, today links until local midnight, and linked
   * links until removed.
   */
  decision: "once" | "chat" | "deny" | "linked" | "today" | "action";
  approval?: ComputerApprovalToken;
}

/** JSON messages exclude the upload frames decoded directly from binary buffers. */
export type JsonClientMessage = Exclude<ClientMessage, UploadChunkBinMessage>;

export type ClientMessage = { commandId?: string } & (
  | PromptMessage
  | RetractQueuedPromptMessage
  | AnswerMessage
  | PrivateIntegrationAuthRequestMessage
  | BrowserFrameRequestMessage
  | BrowserWatchMessage
  | BrowserSessionCloseMessage
  | BrowserSessionStartMessage
  | BrowserProfilesRequestMessage
  | BrowserProfileDeleteMessage
  | BrowserProfileSwitchMessage
  | BrowserProfileSaveMessage
  | BrowserFrameAckMessage
  | BrowserPromptResponseMessage
  | BrowserViewportMessage
  | BrowserSessionInputMessage
  | BrowserRuntimeInstallMessage
  | SecureInputResponseMessage
  | SecureInputStoreMessage
  | SecretInventoryRequestMessage
  | SecretReplaceMessage
  | SecretDeleteMessage
  | HtmlPlanListMessage
  | HtmlPlanRenameMessage
  | HtmlPlanDeleteMessage
  | HtmlPlanRevisionListMessage
  | HtmlPlanRevisionGetMessage
  | HtmlPlanRollbackMessage
  | NewSessionMessage
  | ResumeSessionMessage
  | SessionEventAckMessage
  | ClientEventErrorMessage
  | ConnectionLogMessage
  | ListSessionsMessage
  | GetServerSettingsMessage
  | SetCodexDriverMessage
  | SetServerSettingsMessage
  | { type: "backend_auth_callback"; requestId: string; callbackUrl: string }
  | BackendInstallMessage
  | BackendInstallCancelMessage
  | CodexCollaborationModesMessage
  | SetCodexCollaborationModeMessage
  | SwitchBackendMessage
  | DeleteSessionMessage
  | MakeSessionPermanentMessage
  | DetachSessionMessage
  | SetSessionNotificationsMessage
  | RenameSessionMessage
  | DismissTasksMessage
  | ClearContextMessage
  | CompactContextMessage
  | GetSessionMemoryMessage
  | UpsertSessionMemoryMessage
  | DeleteSessionMemoryMessage
  | SetSessionMemorySettingsMessage
  | RolloverSessionMemoryMessage
  | CodexRollbackThreadMessage
  | ArchiveSessionMessage
  | SessionTransferJobMessage
  | SessionTransferEstimateMessage
  | SessionTransferExportMessage
  | SessionTransferImportMessage
  | SessionTransferDiscardMessage
  | AbortMessage
  | SidePromptMessage
  | InterruptMessage
  | SetTtsMessage
  | SetTtsEngineMessage
  | RequestTtsAudioMessage
  | SetEffortMessage
  | SetCodexFastModeMessage
  | SetClaudeAutoCompactMessage
  | SetClaudeAutoCompactWindowMessage
  | SetThinkingMessage
  | SetDisallowedToolsMessage
  | SetAdditionalDirectoriesMessage
  | SetSystemPromptMessage
  | StopTaskMessage
  | BackgroundTaskMessage
  | InterruptToolMessage
  | StopMonitorMessage
  | ForkSessionMessage
  | SetModelMessage
  | SetPermissionModeMessage
  | McpStatusRequestMessage
  | GetContextUsageMessage
  | GetFullOutputMessage
  | GetSdkEventHistoryMessage
  | McpReconnectMessage
  | McpToggleMessage
  | McpLoginMessage
  | RewindMessage
  | RewindConversationMessage
  | BranchFromMessage
  | SyncDesktopMessage
  | ListSdkSessionsMessage
  | RequestFileMessage
  | LoadMoreHistoryMessage
  | CheckCwdMessage
  | CreateCwdMessage
  | FileManagerListMessage
  | ListDirectoryMessage
  | FileManagerStatMessage
  | MacosPermissionStatusMessage
  | MacosPermissionActionMessage
  | FileManagerSetProtectedMessage
  | FileManagerDownloadMessage
  | FileManagerReadTextMessage
  | FileManagerWriteTextMessage
  | BackendConfigListMessage
  | BackendConfigReadMessage
  | BackendConfigWriteMessage
  | DeviceAuthMessage
  | DeviceListMessage
  | DeviceApproveMessage
  | AccountPassKeyMessage
  | DeviceDenyMessage
  | DeviceRemoveMessage
  | DeviceLockMessage
  | AiConnectorGetMessage
  | AiConnectorSetMessage
  | AiConnectorClientSetMessage
  | PairingResetMessage
  | PairingUpgradeMessage
  | DeviceAuthorizeMessage
  | LinkRoomInfoMessage
  | ComputerLinkSetMessage
  | ComputerLinkRemoveMessage
  | ComputerLinkRefreshMessage
  | ComputerLinkListMessage
  | KnownComputersMessage
  | ComputerAccessAnswerMessage
  | MemoryReadMessage
  | MemoryWriteMessage
  | MemoryDeleteMessage
  | MemoryRestoreMessage
  | FileManagerMkdirMessage
  | FileManagerRenameMessage
  | FileManagerDeleteMessage
  | FileManagerUploadStartMessage
  | UploadStartMessage
  | UploadChunkMessage
  | UploadChunkBinMessage
  | FileDownloadAckMessage
  | ClientCapabilitiesMessage
  | ViewSetClientMessage
  | SetRawModeMessage
  | DirectAuthMessage
  | TerminalAttachMessage
  | TerminalInputMessage
  | TerminalResizeMessage
  | TerminalDetachMessage
  | ProjectBoardGrantsMessage
  | ProjectBoardKeyRequestMessage
  | TerminalKillMessage
  | RegisterPushTokenMessage
  | UnregisterPushTokenMessage
  | GetPushRegistrationMessage
  | ScheduleTaskMessage
  | ListScheduledTasksMessage
  | GetModelCatalogMessage
  | GetScheduledTaskRunsMessage
  | CancelScheduledTaskMessage
  | ExecuteScheduledTaskMessage
  | UpdateScheduledTaskMessage
  | DeleteScheduledTaskMessage
  | MarkScheduledTaskReadMessage
  | ArchiveScheduledTaskMessage
  | RestoreScheduledTaskMessage
  | ListArchivesMessage
  | GetArchiveHistoryMessage
  | RestoreArchiveMessage
  | DeleteArchiveMessage
  | { type: "auth_code"; code: string; sessionId?: string; authRequestId?: string }
  | { type: "version_check" }
  | { type: "force_update"; forceRestart?: boolean }
  | { type: "get_status_sync" }
  | { type: "get_codex_status"; sessionId?: string }
  | { type: "get_claude_usage"; sessionId?: string }
  | { type: "get_gemini_usage"; sessionId?: string }
  | { type: "consume_codex_reset"; sessionId: string; requestId: string; idempotencyKey: string; confirmed: boolean }
  | { type: "get_recent_cwds" }
  /** Reruns a limited Windows install's setup as administrator. Needs windowsSetupElevationVersion. */
  | { type: "rerun_windows_setup_elevated"; requestId: string }
  | { type: "add_recent_cwd"; cwd: string }
  | { type: "remove_recent_cwd"; cwd: string }
  | { type: "skills_list"; sessionId?: string }
  | { type: "codex_slash_command"; name: string; args?: string; sessionId?: string }
  | CodexGoalGetMessage
  | CodexGoalSetMessage
  | CodexGoalClearMessage
  | CodexRealtimeStartMessage
  | CodexRealtimeStopMessage
  | CodexRealtimeTextMessage
  | CodexRealtimeListVoicesMessage
  | AgentCallAnswerMessage
  | AgentCallDeclineMessage
  | AgentCallHangupMessage
  | AgentCallTextMessage
  | { type: "skills_save"; name: string; scope: "user" | "project"; format: "command" | "skill"; agent?: "claude" | "codex"; frontmatter: Record<string, string>; body: string; filePath?: string }
  | { type: "skills_delete"; filePath: string }
  | { type: "protected_files_list"; requestId?: string }
  | { type: "protected_files_add"; requestId?: string; path: string; label?: string }
  | { type: "protected_files_delete"; requestId?: string; path: string }
  | { type: "plugins_list" }
  | { type: "plugins_install"; pluginId: string }
  | { type: "plugins_uninstall"; pluginId: string }
  | { type: "plugins_enable"; pluginId: string }
  | { type: "plugins_disable"; pluginId: string }
  | { type: "marketplaces_list" }
  | { type: "marketplaces_add"; url: string }
  | { type: "marketplaces_update"; name: string }
  | { type: "marketplaces_remove"; name: string });

// ── Server → Client messages ──

export interface TextServerMessage {
  /** Display-only attachment update; does not start or resume an agent turn. */
  inlineImagesReady?: boolean;
  type: "text";
  content: string;
  sessionId: string;
  streamId?: string;
  parentToolUseId?: string | null;
  uuid?: string;
  /** Client user message(s) that caused this assistant turn. */
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
  replay?: boolean;
  snapshot?: boolean;
  finalSnapshot?: boolean;
  /** Codex Responses API message phase when supplied by app-server. */
  messagePhase?: MessagePhase;
  deliveryId?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

export interface ToolCallServerMessage {
  type: "tool_call";
  tool: string;
  input: Record<string, unknown>;
  toolUseId: string;
  sessionId: string;
  parentToolUseId?: string | null;
  replay?: boolean;
  uuid?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

export interface ToolResultServerMessage {
  type: "tool_result";
  toolUseId: string;
  output: string;
  subagentStatus?: string;
  sessionId: string;
  /** The Agent tool returned its non-terminal async launch acknowledgement. */
  backgroundPending?: boolean;
  /** Size of the command's full output when the agent saw less; fetch it with get_full_output. */
  fullOutputBytes?: number;
  parentToolUseId?: string | null;
  uuid?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

/** Reply to get_full_output. `content` is null when nothing is stored. */
export interface FullOutputServerMessage {
  type: "full_output";
  sessionId: string;
  toolUseId: string;
  content: string | null;
}

export interface ToolResultChunkServerMessage {
  type: "tool_result_chunk";
  toolUseId: string;
  content: string;
  chunkIndex: number;
  /** Set on the final chunk; see ToolResultServerMessage.fullOutputBytes. */
  fullOutputBytes?: number;
  done: boolean;
  sessionId: string;
  parentToolUseId?: string | null;
}

export interface ToolStderrServerMessage {
  type: "tool_stderr";
  content: string;
  sessionId: string;
  toolUseId?: string;
}

export interface SessionInitServerMessage {
  type: "session_init";
  sessionId: string;
  agents?: SDKSystemMessage["agents"];
  tools?: SDKSystemMessage["tools"];
  mcpServers?: SDKSystemMessage["mcp_servers"];
  model?: string;
  claudeCodeVersion?: string;
  permissionMode?: string;
}

export interface SupportedCommandsServerMessage {
  type: "supported_commands";
  commands: Record<string, unknown>[];
  sessionId: string;
}

export interface SupportedAgentsServerMessage {
  type: "supported_agents";
  agents: AgentInfo[];
  sessionId: string;
}

export interface FilesPersistedServerMessage {
  type: "files_persisted";
  files: SDKFilesPersistedEvent["files"];
  failed: SDKFilesPersistedEvent["failed"];
  sessionId: string;
}

export interface AuthStatusServerMessage {
  type: "auth_status";
  isAuthenticating: boolean;
  output: string[];
  error?: string;
  sessionId: string;
}

/**
 * Answers rerun_windows_setup_elevated once someone at the computer answers
 * the administrator prompt. ok means setup is running in an elevated window.
 */
export interface WindowsSetupElevationResultServerMessage {
  type: "windows_setup_elevation_result";
  requestId: string;
  ok: boolean;
  error?: string;
}

export interface CwdChangedServerMessage {
  type: "cwd_changed";
  oldCwd: string;
  newCwd: string;
  sessionId: string;
}

export interface ClaudeAuthServerMessage {
  type: "claude_auth";
  url: string;
  sessionId: string;
}

export interface ClaudeAuthResultServerMessage {
  type: "claude_auth_result";
  success: boolean;
  sessionId: string;
}

export interface BashBackgroundedServerMessage {
  type: "bash_backgrounded";
  toolUseId: string;
  taskId: string;
  outputFile: string;
  sessionId: string;
}

export interface SubagentResultServerMessage {
  type: "subagent_result";
  parentToolUseId: string;
  content: string;
  sessionId: string;
  subagentStatus?: CodexSubagentStatus;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
  stopReason?: string;
  subtype?: string;
  terminalReason?: string;
}

export interface PermissionModeChangedServerMessage {
  type: "permission_mode_changed";
  permissionMode: string | null;
  sessionId?: string;
}

/** A session's model changed. `content` is the card text, also saved as a model_change history entry. */
export type ModelNotice = "old_model" | "refusal";

export interface ModelChangedServerMessage {
  type: "model_changed";
  sessionId: string;
  content: string;
  /** Absent when the session went back to the default model. */
  model?: string;
  /**
   * Set on server-made notices. `old_model`: a turn ran on an older model than
   * the newest of its family. `refusal`: safeguards flagged a turn and another
   * model answered.
   */
  notice?: ModelNotice;
}

export interface SessionStateChangedServerMessage {
  type: "session_state_changed";
  state: SDKSessionStateChangedMessage["state"];
  sessionId: string;
  activeStartedAt?: string;
}

export interface CodexPlanServerMessage {
  type: "codex_plan";
  turnId: string;
  explanation: string;
  plan: TurnPlanStep[];
  sessionId: string;
}

export interface TodosServerMessage {
  type: "todos";
  /** Rows the user dismissed carry `dismissed: true`. */
  todos: Record<string, unknown>[];
  sessionId: string;
}

export interface CodexContextUsage {
  totalTokens: number;
  maxTokens: number;
  remainingTokens: number;
  percentUsed: number;
  categories: { name: string; tokens: number; color: string }[];
}

/** Raw provider events retain provider fields for the debug view. */
export interface SdkEventServerMessage {
  [key: string]: unknown;
  type: "sdk_event";
  sdkType: string;
  sessionId?: string;
  ts?: string;
}

export type ContextUsage =
  | SDKControlGetContextUsageResponse
  | CodexContextUsage;

export type ContextUsageServerMessage = ContextUsage & {
  type: "context_usage";
  sessionId: string;
  /** The Claude account the session runs under. Claude sessions only. */
  account?: AccountInfo;
};

/** Announces that a user prompt is now part of the session transcript.
 *
 *  Every client attached to the session receives this, not only the one that
 *  sent the prompt, so it carries the prompt text: a second client watching
 *  the same session has nothing else to render it from until it refetches
 *  history. The sender matches it to its own pending bubble by
 *  `clientMessageId`, so the text never renders twice.
 */
export interface UserMessageUuidServerMessage {
  type: "user_message_uuid";
  uuid: string;
  sessionId: string;
  /** The stored prompt, with the server's own markers still in it. Absent on
   *  the backend's echo of a prompt already written to history. */
  content?: string;
  /** Set when the sending client tagged its prompt. */
  clientMessageId?: string;
  deliveryId?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

export interface ToolImageServerMessage {
  type: "tool_image";
  toolUseId: string;
  imageData: string;
  mimeType: string;
  filePath: string;
  sessionId: string;
  parentToolUseId?: string | null;
}

export interface EmailPreview {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  attachment?: string;
  scheduledTime?: string;
}

export interface QuestionServerMessage {
  type: "question";
  questionId: string;
  questions: QuestionItem[];
  sessionId: string;
  emailPreview?: EmailPreview;
  mcpServerName?: string;
  /** The answer is a new user turn, not a response to a blocking tool call. */
  asyncQuestion?: boolean;
  agentId?: string;
  decisionReason?: string;
}

export interface BackendAuthRecoveryServerMessage {
  type: "backend_auth_recovery";
  backend: Backend;
  active: boolean;
  provider?: string;
  message: string;
  sessionId: string;
}

export interface QuestionAnsweredServerMessage {
  type: "question_answered";
  questionId: string;
  sessionId?: string;
  /** Safe, user-visible answers. Secure-input values never use this message. */
  answers?: Record<string, string>;
}

export interface SecureInputRequestServerMessage {
  type: "secure_input_request";
  requestId: string;
  sessionId: string;
  label: string;
  reason?: string;
  envHint?: string;
  scope?: "session" | "project" | "global";
  multiline?: boolean;
}

export interface SecureInputSavedServerMessage {
  type: "secure_input_saved";
  requestId?: string;
  sessionId?: string;
  secretId: string;
  label: string;
  scope: "session" | "project" | "global";
  filePath: string;
  envHint: string;
  clientRequestId?: string;
}

export interface SecretInventoryEntry {
  secretId: string;
  label: string;
  scope: "session" | "project" | "global";
  filePath: string;
  envHint: string;
  createdAt: string;
  updatedAt?: string;
}

export interface SecretInventoryServerMessage {
  type: "secret_inventory";
  requestId?: string;
  sessionId?: string;
  secrets: SecretInventoryEntry[];
}

export interface SecretOperationResultServerMessage {
  type: "secret_operation_result";
  requestId: string;
  operation: "create" | "replace" | "delete";
  ok: boolean;
  error?: string;
  secret?: SecretInventoryEntry;
}

export interface HtmlPlanRecord {
  planId: string;
  sessionId: string;
  title: string;
  html: string;
  createdAt: string;
  updatedAt: string;
  currentRevision: number;
  revisionCount: number;
}

export interface HtmlPlanRevisionSummaryRecord {
  revision: number;
  title: string;
  createdAt: string;
  byteSize: number;
  restoredFromRevision?: number;
}

export interface HtmlPlanRevisionRecord {
  revision: number;
  title: string;
  html: string;
  createdAt: string;
  restoredFromRevision?: number;
}

export interface HtmlPlanDiffSegmentRecord {
  type: "equal" | "added" | "removed";
  text: string;
}

export interface HtmlPlanServerMessage extends HtmlPlanRecord {
  type: "html_plan";
  deliveryId?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

export interface HtmlPlanListServerMessage {
  type: "html_plan_list";
  requestId?: string;
  sessionId: string;
  plans: HtmlPlanRecord[];
}

export interface HtmlPlanOperationResultServerMessage {
  type: "html_plan_operation_result";
  requestId: string;
  operation: "rename" | "delete" | "rollback";
  ok: boolean;
  sessionId: string;
  planId: string;
  error?: string;
  plan?: HtmlPlanRecord;
}

export interface HtmlPlanRevisionListServerMessage {
  type: "html_plan_revision_list";
  requestId: string;
  sessionId: string;
  planId: string;
  ok: boolean;
  error?: string;
  revisions: HtmlPlanRevisionSummaryRecord[];
}

export interface HtmlPlanRevisionServerMessage {
  type: "html_plan_revision";
  requestId: string;
  sessionId: string;
  planId: string;
  ok: boolean;
  error?: string;
  revision?: HtmlPlanRevisionRecord;
  baseRevision?: number;
  diff: HtmlPlanDiffSegmentRecord[];
}

export interface QuestionItem {
  question: string;
  header?: string;
  options: { label: string; description?: string; preview?: string }[];
  multiSelect?: boolean;
}

export interface ThinkingServerMessage {
  type: "thinking";
  content: string;
  sessionId: string;
  /** Final estimated reasoning tokens when the backend provides them. */
  thinkingTokens?: number;
  /** Wall-clock duration of this reasoning block. */
  thinkingDurationMs?: number;
  /** Start time used for durable ordering and elapsed-time display. */
  timestamp?: string;
  streamId?: string;
  parentToolUseId?: string | null;
  uuid?: string;
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
  replay?: boolean;
  snapshot?: boolean;
  finalSnapshot?: boolean;
  deliveryId?: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

/**
 * Live thinking progress. When extended thinking is redacted the API streams
 * pings instead of text, so `thinking` messages never arrive and this running
 * token estimate is the only sign that reasoning is happening. Progress frames
 * are transient; the completed reasoning lifecycle is persisted as a Thinking
 * history entry even when its text is withheld.
 */
export interface ThinkingTokensServerMessage {
  type: "thinking_tokens";
  estimatedTokens: number;
  estimatedTokensDelta: number;
  sessionId: string;
  uuid?: string;
  /** User turn correlation supplied by the native harness. */
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
}

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  contextWindow: number;
}

export interface TotalUsageInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  costUsd: number;
  /** Included in outputTokens; exposed separately for diagnostics. */
  thinkingTokens?: number;
}

export interface ResultServerMessage {
  type: "result";
  content: string;
  sessionId: string;
  /** More user context was queued and this SDK stream is continuing. */
  continuationPending?: boolean;
  costUsd?: number;
  durationMs?: number;
  durationApiMs?: number;
  usage?: UsageInfo;
  totalUsage?: TotalUsageInfo;
  numTurns?: number;
  stopReason?: string;
  resultSubtype?: string;
  terminalReason?: string;
  fastModeState?: string;
  errors?: string[];
  permissionDenials?: { tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }[];
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
}

export interface SessionListServerMessage {
  type: "session_list";
  sessions: SessionInfo[];
}

export interface SdkSessionListServerMessage {
  type: "sdk_session_list";
  cwd: string;
  recursive?: boolean;
  query?: string;
  all?: boolean;
  requestId?: string;
  total: number;
  hasMore: boolean;
  sessions: Array<{
    sessionId: string;
    firstMessage: string;
    cwd?: string;
    tracked?: boolean;
    title?: string;
    lastActive: string;
    backend?: Backend;
  }>;
}

/**
 * A subagent the backend runs inside a session, as Claude's Agent tool does.
 * It has no session of its own, so the list shows it under the one it runs in.
 */
export interface SessionSubagent {
  toolUseId: string;
  description: string;
  model?: string;
  /** Tool call of the subagent that started this one. Absent when the session's own agent did. */
  parentToolUseId?: string;
}

export interface SessionInfo {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  lastActive: string;
  messagePreview: string;
  /** Number of user turns/prompts in this session when known. */
  turnCount?: number;
  /** Number of SocketAgent history entries when known. */
  historyCount?: number;
  /** Native thread ids previously used by this visible SocketAgent session. */
  replacedSessionIds?: string[];
  /** Compactions in the current native thread since its last manual rollover. */
  compactionsSinceRollover?: number;
  /** A user requested a fresh native thread for this visible session. */
  freshThreadPending?: boolean;
  running?: boolean;
  /** Server-owned ISO timestamp for the current active turn/compaction. */
  activeStartedAt?: string;
  /** Durable user-visible logical-run statistics for this session. */
  runStats?: SessionRunStats;
  lastUsage?: UsageInfo & { costUsd?: number; numTurns?: number };
  /** Provider context snapshot; older provider fields survive server upgrades. */
  lastContextUsage?: Record<string, unknown>;
  scheduledTaskId?: string;
  /** Backend that drives this session. Absent on legacy sessions = "claude". */
  backend?: Backend;
  /** Absent means permanent. See SessionLifetime. */
  lifetime?: SessionLifetime;
  /**
   * List only. When a fleeting session is idle, the ISO time the server will
   * delete it; omitted while it runs, since a running session never expires.
   */
  expiresAt?: string;
  /** Codex runtime driver for codex sessions. Absent means use the server default. */
  codexDriver?: CodexDriver;
  /** Last integration instructions delivered to this native Codex thread. */
  codexInstructionDelivery?: { threadId: string; digest: string };
  /** Last selected permission mode for this session. */
  permissionMode?: string;
  /** Agent controls persisted for this session and restored on every resume. */
  agentSettings?: AgentSessionSettings;
  /** Set after clear-context until the next fresh backend session replaces this id. */
  contextClearedAt?: string;
  /** One-shot context used to seed a new native thread after a harness transfer. */
  pendingHandoffContext?: string;
  /** Transfer lineage retained independently of provider-native thread IDs. */
  transferLineage?: {
    transferId?: string;
    sourceSessionId: string;
    sourceBackend: Backend;
    sourceServerLabel?: string;
    transferredAt: string;
    mode: "move" | "clone";
  };
  /** Full-session delegation lineage, distinct from provider-native subagents. */
  delegatedBySessionId?: string;
  delegationId?: string;
  /** The user's choice for this session's notifications. See sessionNotifiesUser. */
  notifyUser?: boolean;
  /**
   * The model that answered last in this chat, for display. In lists it falls
   * back to the picked model. Never used to choose a model: a refusal fallback
   * reports the fallback here.
   */
  model?: string;
  /** List only. The backend's own subagents working in this session right now. */
  subagents?: SessionSubagent[];
  /**
   * Canonical supervisor whose AgentSession delegation namespace this session
   * may access. Used by scheduled continuation sessions; absent means `id`.
   */
  delegationSupervisorSessionId?: string;
}

export interface ErrorServerMessage {
  errorType?: string;
  sessionId?: string;
  type: "error";
  message: string;
  /**
   * This computer could not reach the backend's provider. The app offers
   * Try again, which sends the chat a short message to pick up again.
   */
  retryable?: boolean;
  /** Set when the error belongs to a conversation and is saved in its history. */
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
}

export interface BackendAuthRequiredServerMessage {
  type: "backend_auth_required";
  backend: Backend;
  authScope?: "openai" | "mcp";
  mcpServerName?: string;
  message: string;
  detail?: string;
  sessionId?: string;
}

export type McpServerConnectionState = "connected" | "failed" | "needs-auth" | "pending" | "disabled";

/**
 * One MCP server in an mcp_status reply. Claude entries are the Agent SDK's
 * McpServerStatus; Codex entries are mapped from mcpServerStatus/list.
 */
export interface McpServerStatusEntry {
  name: string;
  status: McpServerConnectionState;
  enabled?: boolean;
  error?: string;
  /** The server supports OAuth and is not signed in, so mcp_login applies. */
  signIn?: boolean;
  /** False when the backend has no per-session enable switch (Codex). */
  toggleable?: boolean;
  [key: string]: unknown;
}

export interface McpStatusServerMessage {
  type: "mcp_status";
  servers: McpServerStatusEntry[];
  sessionId?: string;
}

/** The backend issued a sign-in URL; the user finishes it in a browser. */
export interface McpLoginStartedServerMessage {
  type: "mcp_login_started";
  serverName: string;
  loginId?: string;
  url: string;
  sessionId?: string;
}

export interface McpLoginResultServerMessage {
  type: "mcp_login_result";
  serverName: string;
  loginId?: string;
  success: boolean;
  error?: string;
  sessionId?: string;
}

export interface PushTokenRegisteredServerMessage {
  type: "push_token_registered";
  appServerId?: string;
  deliveryRoute?: "relay" | "direct";
}

export interface PushTokenUnregisteredServerMessage {
  type: "push_token_unregistered";
  appServerId?: string;
}

export interface PushRegistrationStatusServerMessage {
  type: "push_registration_status";
  appServerId?: string;
  registered: boolean;
  reason?: "missing" | "invalid" | "unreadable" | "relay_unavailable" | "firebase_project_mismatch";
}

export interface ServerCapabilitiesMessage {
  type: "server_capabilities";
  /** Human-readable SocketAgent server release version (for example 1.1.0). */
  serverReleaseVersion?: string;
  /** Exact running git commit when the server was started from a checkout. */
  serverCommit?: string;
  /**
   * Windows only. False when setup was declined administrator rights, so
   * agents cannot change system settings and firewall rules may be missing.
   */
  windowsElevated?: boolean;
  /** Present when the app can ask a limited install to rerun setup as administrator. */
  windowsSetupElevationVersion?: number;
  binaryEnvelope?: boolean;
  binaryFileDownloadVersion?: number;
  transportLane?: TransportLane;
  transportLanes?: {
    version: number;
    bulk: boolean;
  };
  uploadAckVersion?: number;
  /** Present when this computer takes `connection_log`. */
  connectionLog?: {
    version: number;
  };
  secretManagement?: {
    version: number;
  };
  htmlPlans?: {
    version: number;
  };
  sessionTransfer?: {
    version: number;
  };
  codexGoals?: {
    version: number;
  };
  /**
   * Accepts side_prompt, for chats outside the connection's open session.
   * Version 2: set_effort, set_thinking and set_permission_mode take a
   * sessionId, and transcript views carry a `header` in their meta.
   */
  sidePrompt?: {
    version: number;
  };
  /**
   * Many chats on one connection. Session requests (settings, interrupt,
   * stop_task, mcp_*, usage, rewind and the rest) act on the sessionId they
   * name, and session replies and errors carry the sessionId they belong to.
   */
  multiSession?: {
    version: number;
  };
  /** Accepts dismiss_tasks and marks dismissed rows in todos. */
  taskDismissals?: {
    version: number;
  };
  /** Backends supported by this server build. Health/auth state is in backendHealth. */
  backends: Backend[];
  codexDriver?: CodexDriver;
  codexDriversAvailable?: CodexDriver[];
  backendHealth?: BackendHealthInfo[];
  /** Problems on the computer that a backend reinstall does not fix, such as a bad Codex config. */
  issues?: ComputerIssue[];
  /** The app can list, read and save the backend config files in BackendConfigFile. */
  backendConfig?: {
    version: number;
  };
  /** The computer handles switch_backend: a chat can move to another harness between turns. */
  backendSwitch?: {
    version: number;
  };
  /** The computer speaks transport v2. Sent on every path. */
  transport?: {
    version: number;
  };
  /** Device keys are recorded. mode is "enforced" when the computer is locked. */
  deviceAuth?: {
    version: number;
    mode: DeviceRegistryMode;
  };
  /** Agents here can act on linked computers, and other computers can link here. */
  computerLinks?: {
    version: number;
  };
  /** Old-path channels only. */
  directE2e?: {
    serverPubkey: string;
  };
  /** Old-path channels only, and only to a key that holds the token. */
  relayPairing?: {
    relayUrl: string;
    pairingToken: string;
    serverPubkey: string;
  };
  /**
   * How to reach this server directly on its LAN, likeliest address first.
   * `token` goes only to an old-path key that already holds it. A v2 channel
   * never carries it.
   */
  directRoute?: {
    hosts: string[];
    port: number;
    token?: string;
  };
  pushNotifications?: {
    version?: number;
    /** The server build supports direct Firebase delivery when configured. */
    directFcm?: boolean;
    /** At least one server-side delivery path has configuration present. */
    configured?: boolean;
    /** The configured Firebase service account passed local validation. */
    directFcmConfigured?: boolean;
    /** Firebase project that issues tokens accepted by direct delivery. */
    directFcmProjectId?: string;
    directFcmIssue?: "missing" | "invalid" | "unreadable";
    /** The server has a relay URL and pairing token for push delivery. */
    relayConfigured?: boolean;
  };
}

export interface UploadChunkAckServerMessage {
  type: "upload_chunk_ack";
  uploadId: string;
  chunkIndex: number;
  receivedChunks: number;
  bytesReceived: number;
}

export interface BackendHealthInfo {
  backend: Backend;
  enabled: boolean;
  available: boolean;
  severity: "ok" | "warning" | "error" | "disabled";
  /**
   * What kind of problem `reason` describes, so the app can say "Auth error"
   * where signing in is the fix. Absent on healthy backends and on older
   * servers, which the app must keep rendering as a generic backend error.
   */
  kind?: "auth" | "install" | "launch";
  source?: "explicit" | "sdk" | "managed" | "legacy" | "system" | "path" | "unresolved";
  command?: string;
  version?: string;
  reason?: string;
  detail?: string;
  installRoot?: string;
}

/** A problem the computer's owner has to fix, shown in the computer's errors and warnings. */
export interface ComputerIssue {
  /** The backend it affects; absent for the computer itself. */
  backend?: Backend;
  severity: "warning" | "error";
  message: string;
  /** The file to fix, when there is one. */
  path?: string;
  /** The BackendConfigFile id of that file when the app can edit it. */
  configFile?: string;
}

export interface ServerSettingsMessage {
  type: "server_settings";
  codexDriver: CodexDriver;
  defaultCwd: string;
  systemPrompt: string;
  systemPromptInitialized?: boolean;
  /** Null explicitly means use the Claude SDK/model default. */
  claudeAutoCompactWindow: number | null;
  /** Days the server keeps files sent with SendFile; 0 keeps them forever. */
  sentFileRetentionDays: number;
  codexDriversAvailable: CodexDriver[];
  backendHealth?: BackendHealthInfo[];
  /** Problems on the computer that a backend reinstall does not fix, such as a bad Codex config. */
  issues?: ComputerIssue[];
}

export interface BackendInstallProgressServerMessage {
  type: "backend_install_progress";
  requestId?: string;
  backend: Backend;
  operation?: "repair" | "auth";
  phase: "install" | "auth" | "probe";
  status: "running" | "completed" | "failed" | "cancelled";
  message: string;
  output?: string;
  authUrl?: string;
  authCode?: string;
  authMethod?: "device" | "browser";
}

export interface SessionCreatedServerMessage {
  type: "session_created";
  sessionId: string;
  /** Previous session ID when clear-context created this replacement. */
  replacesSessionId?: string;
  cwd: string;
  title?: string;
  /** Echoed back so the client knows which backend the server is using. */
  backend?: Backend;
  permissionMode?: string;
}

export interface SessionArchiveFailedServerMessage {
  type: "session_archive_failed";
  sessionId: string;
  error: string;
}

export interface HistoryEntry {
  role: "user" | "assistant" | "tool_call" | "tool_result" | "tool_image" | "question" | "secure_input" | "browser_session" | "html_plan" | "work_review" | "todos_update" | "codex_plan" | "user_uuid" | "elicitation_url" | "prompt_suggestion" | "monitor" | "notification" | "task_state" | "permission_mode" | "model_change" | "run_boundary" | "error" | "computer_access" | "memory";
  content: string;
  /** On an error entry: the app offers Try again, as on ErrorServerMessage. */
  retryable?: boolean;
  /** On a model_change entry: the notice kind, as on ModelChangedServerMessage. */
  modelNotice?: ModelNotice;
  /** Display-only snapshot references; native conversation text stays unchanged. */
  inlineImageContent?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolUseId?: string;
  toolOutput?: string;
  /** Non-terminal Agent async-launch acknowledgement; completion arrives later. */
  backgroundPending?: boolean;
  fileId?: string;
  fileName?: string;
  fileSize?: number;
  /** Content identity at advertisement time; distinct from the delivery ID. */
  fileVersion?: string;
  /** Immutable server-side snapshot used to restore this SendFile delivery. */
  fileDeliveryPath?: string;
  // Server-internal large-output storage. These fields may be present in
  // persisted history; the server hydrates toolOutput before sending to clients.
  toolOutputRef?: string;
  toolOutputBytes?: number;
  toolOutputStoredBytes?: number;
  toolOutputPreview?: string;
  toolOutputEncoding?: "gzip";
  /** The command's full output is stored apart; see ToolResultServerMessage.fullOutputBytes. */
  fullOutputBytes?: number;
  timestamp: string;
  // Question fields (role === "question")
  questionId?: string;
  questions?: QuestionItem[];
  asyncQuestion?: boolean;
  emailPreview?: EmailPreview;
  answered?: boolean;
  /** Safe, user-visible answers. Never used for secure-input values. */
  answers?: Record<string, string>;
  /**
   * Safe routing metadata for a resumable private-integration authorization
   * card. Credential values are never stored here.
   */
  /**
   * A computer access card (role === "computer_access"). questionId holds
   * the requestId; status holds the decision once answered.
   */
  computerAccess?: ComputerAccessRequestCard;
  /** A memory card (role === "memory"). questionId holds the card id. */
  memory?: MemoryCard;
  authRequest?: {
    kind: string;
    requestId: string;
    startUrl: string;
    captureOrigins: string[];
  };
  // Subagent hierarchy and message tracking
  subagentStatus?: string;
  parentToolUseId?: string | null;
  uuid?: string;
  /** The app's ID for the prompt this user row records, so the app can swap its pending bubble for this row. */
  clientMessageId?: string;
  triggerUserMessageUuid?: string;
  triggerUserMessageUuids?: string[];
  /** Codex Responses API message phase when supplied by app-server. */
  messagePhase?: MessagePhase;
  // Tool summary fields
  toolSummary?: boolean;
  precedingToolUseIds?: string[];
  // Thinking block
  thinking?: boolean;
  /** Estimated reasoning tokens, when reported by the backend. */
  thinkingTokens?: number;
  /** Wall-clock duration of the completed reasoning block. */
  thinkingDurationMs?: number;
  // Tool image fields (role === "tool_image")
  filePath?: string;
  mimeType?: string;
  // Elicitation URL fields (role === "elicitation_url")
  mcpServerName?: string;
  url?: string;
  // Monitor fields (role === "monitor")
  taskId?: string;
  description?: string;
  // Notification fields (role === "notification")
  status?: string;
  originToolUseId?: string;
  taskType?: string;
  /** Durable lifecycle category; native checklist tasks are not subagents. */
  taskKind?: "claude_task" | "subagent" | "workflow" | "background";
  taskSubject?: string;
  taskDescription?: string;
  teammateName?: string;
  progressSummary?: string;
  lastToolName?: string;
  isBackgrounded?: boolean;
  skipTranscript?: boolean;
  subagentType?: string;
  taskUsage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  workflowState?: WorkflowStatePayload;
  commandName?: string;
  commandPayload?: Record<string, unknown>;
  // Permission mode fields (role === "permission_mode")
  permissionMode?: string;
  // Logical run boundary fields (role === "run_boundary")
  runId?: string;
  runNumber?: number;
  runStartedAt?: string;
  runFinishedAt?: string;
  runDurationMs?: number;
  runOutcome?: SessionRunOutcome;
  // Removed Work Review feature. Kept only so old transcripts with
  // role "work_review" still load; the server never sends them to the app.
  reviewId?: string;
  workReview?: Record<string, unknown>;
  /** Stable transcript identity shared by live delivery and history replay. */
  entryId?: string;
  /** Monotonic position within one SocketAgent session. */
  sessionSeq?: number;
  /** Monotonic content revision for streamed entries. */
  revision?: number;
  /** Stable backend stream identity used to join live frames to history. */
  streamId?: string;
}

export type SessionRunOutcome = "completed" | "stopped" | "failed";

export interface SessionRunRecord {
  runId: string;
  runNumber: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  outcome: SessionRunOutcome;
  source?: "observed" | "sdk_backfill" | "transcript_estimate";
}

export interface SessionRunCurrent {
  runId: string;
  startedAt: string;
  /** False while the supervisor is executing or expecting a continuation. */
  supervisorSettled?: boolean;
  /** Outcome to use once all delegated continuations have been delivered. */
  pendingOutcome?: SessionRunOutcome;
}

export interface SessionRunStats {
  current?: SessionRunCurrent;
  completedCount: number;
  totalDurationMs: number;
  averageDurationMs?: number;
  longestDurationMs?: number;
  shortestDurationMs?: number;
  lastCompletedAt?: string;
  /** Newest 500 runs for Analytics; lifetime aggregates remain exact. */
  recentRuns?: SessionRunRecord[];
  /** Versioned lazy migration marker for historical transcript reconstruction. */
  backfillVersion?: number;
}

export interface SessionHistoryServerMessage {
  type: "session_history";
  sessionId: string;
  messages: HistoryEntry[];
  /** Echoed from resume_session.historyRequestId or load_more_history.requestId. */
  requestId?: string;
  /** Explicit merge behavior; clients must not infer this from local state. */
  historyKind?: "initial" | "delta" | "older" | "append" | "rewind";
  /** Total durable entries currently stored for the session. */
  total?: number;
  /** Zero-based position of the first entry in messages. */
  offset?: number;
  /** True when older context was intentionally deferred from first paint. */
  deferredContextAvailable?: boolean;
  /** Total durable user prompts in the session, used to bound background backfill. */
  totalUserPrompts?: number;
  /** Echoed client trace identifier for click-to-ready diagnostics. */
  openTraceId?: string;
  /** Authoritative native task list, independent of the bounded history page. */
  todos?: Record<string, unknown>[];
  /** Latest lifecycle revision for tasks/subagents, independent of the delta cursor. */
  taskStates?: HistoryEntry[];
  /** Browser cards remain available even when their original position is outside the bounded page. */
  browserSessions?: HistoryEntry[];
  /** Authoritative logical-run aggregates, including a current run if active. */
  runStats?: SessionRunStats;
}

export interface SessionRunCompletedServerMessage {
  type: "session_run_completed";
  sessionId: string;
  runStats: SessionRunStats;
  boundary: HistoryEntry;
}

export interface StatusServerMessage {
  type: "status";
  sessionId: string;
  running: boolean;
  compacting?: boolean;
  activeStartedAt?: string;
  activeToolUseId?: string;
  permissionMode?: string;
}

export interface AbortAckServerMessage {
  type: "abort_ack";
  requestId: string;
  sessionId: string;
  stopped: boolean;
  alreadyStopped?: boolean;
  error?: string;
}

/** Sent when a `side_prompt` could not run. */
export interface SidePromptAckServerMessage {
  type: "side_prompt_ack";
  sessionId: string;
  messageId: string;
  ok: false;
  error: string;
}

export interface CompactingServerMessage {
  type: "compacting";
  active: boolean;
  sessionId: string;
}

export interface FileStartServerMessage {
  type: "file_start";
  fileId: string;
  fileName: string;
  fileSize: number;
  offsetBytes: number;
  transferToken?: string;
  fileVersion: string;
}

export interface FileChunkServerMessage {
  type: "file_chunk";
  fileId: string;
  fileName: string;
  fileSize: number;
  offsetBytes?: number;
  transferToken?: string;
  fileVersion?: string;
  chunkIndex: number;
  totalChunks: number;
  data: string;
}

/** Registers a server-side file for a SendFile card before transfer starts. */
export interface FileAvailableServerMessage {
  type: "file";
  fileId: string;
  fileName: string;
  filePath: string;
  /** Immutable server-side path used for the actual download. */
  downloadPath?: string;
  fileSize: number;
  fileVersion?: string;
  sessionId: string;
  /** Exact canonical SendFile card this transport registration belongs to. */
  toolUseId?: string;
  entryId?: string;
  deliveryId?: string;
  replay?: boolean;
}

export interface FileCompleteServerMessage {
  type: "file_complete";
  fileId: string;
  fileName: string;
  fileSize?: number;
  transferToken?: string;
  fileVersion?: string;
}

export interface FileErrorServerMessage {
  type: "file_error";
  fileId: string;
  message: string;
  transferToken?: string;
}

export interface UploadCompleteServerMessage {
  type: "upload_complete";
  uploadId: string;
  serverPath: string;
}

export interface FileManagerEntry {
  name: string;
  path: string;
  kind: "directory" | "file" | "symlink" | "other";
  size?: number;
  modifiedAt?: string;
  /** A file's download version (fileVersion on its transfers), so the app can tell its saved copy is out of date. */
  version?: string;
  hidden: boolean;
  extension?: string;
  mimeType?: string;
  mediaKind?: "image" | "video" | "audio" | "text" | "archive" | "code" | "other";
  protected: boolean;
  protectedLabel?: string;
}

export interface FileManagerListResultServerMessage {
  type: "file_manager_list_result";
  requestId?: string;
  ok: boolean;
  path: string;
  parentPath?: string;
  entries: FileManagerEntry[];
  roots: Array<{ label: string; path: string }>;
  offset?: number;
  limit?: number;
  totalCount?: number;
  nextOffset?: number;
  hasMore?: boolean;
  error?: string;
  errorCode?: string;
  permission?: Record<string, unknown>;
}

export interface FileManagerStatResultServerMessage {
  type: "file_manager_stat_result";
  requestId?: string;
  ok: boolean;
  path: string;
  entry?: FileManagerEntry;
  error?: string;
  errorCode?: string;
  permission?: Record<string, unknown>;
}

export interface MacosPermissionStatusServerMessage {
  type: "macos_permission_status_result";
  requestId?: string;
  supported: boolean;
  platform: NodeJS.Platform;
  access: "granted" | "denied" | "unknown" | "not_applicable";
  path: string;
  helperInstalled: boolean;
  helperActive: boolean;
  helperPath: string;
  settingsPane: string;
  error?: string;
  errorCode?: string;
}

export interface MacosPermissionActionServerMessage {
  type: "macos_permission_action_result";
  requestId?: string;
  ok: boolean;
  action: string;
  helperPath: string;
  restarting?: boolean;
  error?: string;
}

export interface FileManagerProtectedResultServerMessage {
  type: "file_manager_protected_result";
  requestId?: string;
  ok: boolean;
  path: string;
  protected: boolean;
  entry?: { path: string; label?: string };
  removed?: { path: string; label?: string };
  entries?: Array<{ path: string; label?: string }>;
  error?: string;
}

export interface FileManagerOperationResultServerMessage {
  type: "file_manager_operation_result";
  requestId?: string;
  operation: "download" | "mkdir" | "rename" | "delete" | "upload_start" | "write_text";
  ok: boolean;
  path?: string;
  newPath?: string;
  fileId?: string;
  uploadId?: string;
  error?: string;
}

export interface FileManagerTextResultServerMessage {
  type: "file_manager_text_result";
  requestId?: string;
  ok: boolean;
  path: string;
  content?: string;
  truncated?: boolean;
  bytesRead?: number;
  error?: string;
}

export type BackendConfigFormat = "toml" | "json" | "markdown";

/** One Codex or Claude config file the app may edit. Paths are resolved on the server from a fixed allowlist. */
export interface BackendConfigFile {
  id: string;
  backend: Backend;
  /** File name, for example config.toml. */
  name: string;
  /** What the file does, for example Settings or Instructions. */
  label: string;
  format: BackendConfigFormat;
  path: string;
  exists: boolean;
  size?: number;
  modifiedAt?: string;
  /** Content fingerprint. Send it back as expectedVersion to save. Absent when the file does not exist. */
  version?: string;
}

export interface BackendConfigListResultServerMessage {
  type: "backend_config_list_result";
  requestId?: string;
  ok: boolean;
  files?: BackendConfigFile[];
  error?: string;
}

export interface BackendConfigTextResultServerMessage {
  type: "backend_config_text_result";
  requestId?: string;
  ok: boolean;
  id: string;
  file?: BackendConfigFile;
  /** Empty when the file does not exist yet. */
  content?: string;
  /** The file is over the editor limit; content is a prefix and saving is refused. */
  truncated?: boolean;
  error?: string;
}

export interface BackendConfigWriteResultServerMessage {
  type: "backend_config_write_result";
  requestId?: string;
  ok: boolean;
  id: string;
  /** The saved file, or on a conflict the file as it is now. */
  file?: BackendConfigFile;
  /** The file changed on the computer after the editor loaded it. Nothing was written; content is the current text. */
  conflict?: boolean;
  content?: string;
  error?: string;
}

export interface DeviceAuthResultServerMessage {
  type: "device_auth_result";
  ok: boolean;
  reason?: "approval_required" | "not_approved" | "wrong_lane" | "too_many_attempts" | "too_many_pending" | "removed";
  /** Six-digit fingerprint shown while approval is pending. */
  code?: string;
}

/** Sent to enrolled devices when an unknown key is waiting for approval. */
export interface DevicePendingServerMessage {
  type: "device_pending";
  publicKey: string;
  name: string;
  platform: DevicePlatform;
  code: string;
}

export interface DevicePendingClearedServerMessage {
  type: "device_pending_cleared";
  publicKey: string;
}

export interface DeviceListEntry {
  publicKey: string;
  kind: DeviceKind;
  name: string;
  platform: DevicePlatform;
  addedAt: string;
  lastSeenAt: string;
  via: "migration" | "token" | "approval" | "link" | "connector";
  online: boolean;
  access?: ComputerAccess;
  confirm?: ComputerConfirm;
  /** Unix ms when a computer link ends. */
  expiresAt?: number;
}

export interface AiConnectorStatusServerMessage {
  type: "ai_connector_status";
  requestId?: string;
  enabled: boolean;
  publicUrl: string;
  port: number;
  /** The connector listener is bound on loopback. */
  listening: boolean;
  /** Why it is not listening, or why the settings were refused. */
  error?: string;
  /** What to paste into the AI client, once publicUrl is set. */
  mcpUrl: string;
  /** Connected AI clients, also listed by device_list_result with kind "connector". */
  clients: number;
  /** Sign-ins waiting on the phone right now. */
  pendingSignIns: number;
}

export interface DeviceListResultServerMessage {
  type: "device_list_result";
  requestId?: string;
  mode: DeviceRegistryMode;
  devices: DeviceListEntry[];
  /** The caller's own key when it arrived through the relay. */
  self?: string;
  pending: Array<{ publicKey: string; name: string; platform: DevicePlatform; code: string }>;
  /**
   * Account pass keys this computer trusts: a new key with a pass from one
   * is added without Allow. `devices` are the recorded devices that make the
   * pass key trusted: they carry it, and no pass put them on record.
   * Removing them all ends the trust. Absent on servers without account
   * passes.
   */
  accounts?: Array<{ passKey: string; devices: string[] }>;
}

interface DeviceOperationOutcome {
  requestId?: string;
  ok: boolean;
  publicKey: string;
  error?: string;
}

export interface DeviceApproveResultServerMessage extends DeviceOperationOutcome {
  type: "device_approve_result";
}

export interface AccountPassKeyResultServerMessage {
  type: "account_pass_key_result";
  requestId?: string;
  ok: boolean;
  error?: string;
  /**
   * Why the pass key was not taken. `retired` tells the device its vault
   * copy is old: its account has moved to a new master key.
   */
  reason?: "unrecorded" | "retired" | "full";
}

export interface DeviceDenyResultServerMessage extends DeviceOperationOutcome {
  type: "device_deny_result";
}

export interface DeviceRemoveResultServerMessage extends DeviceOperationOutcome {
  type: "device_remove_result";
}

export interface PairingResetResultServerMessage {
  type: "pairing_reset_result";
  requestId?: string;
  ok: boolean;
  error?: string;
}

/**
 * The current pairing secret, sent on an open v2 control channel right after
 * the secret changes, and first of all to a device that opened under a
 * previous one. The device stores it for its next handshake. No answer.
 */
export interface PairingUpdateServerMessage {
  type: "pairing_update";
  /** base64 of 32 bytes. */
  secret: string;
  /** The relay room. In this release always the one the device already has. */
  roomId: string;
}

/**
 * What the app in another account on this computer needs to pair, sent on a
 * `local-request` channel once its key is a recorded device. It is the only
 * record that channel ever carries, and the socket closes after it.
 */
export interface PairingGrantServerMessage {
  type: "pairing_grant";
  /** base64 of 32 bytes. */
  secret: string;
  roomId: string;
  port: number;
  hosts: string[];
}

/** Answer to `pairing_upgrade`. On success it carries what the device needs to connect with v2. */
export interface PairingUpgradeResultServerMessage {
  type: "pairing_upgrade_result";
  requestId: string;
  ok: boolean;
  /** base64 of 32 bytes. */
  secret?: string;
  roomId?: string;
  port?: number;
  hosts?: string[];
  error?: string;
}

export interface LinkRoomInfoResultServerMessage {
  type: "link_room_info_result";
  requestId?: string;
  ok: boolean;
  relayUrl?: string;
  linkRoom?: string;
  serverPubkey?: string;
  error?: string;
}

export interface ComputerLinkSummary {
  name: string;
  targetPubkey: string;
  online: boolean;
  /** Why the link is offline, when known. */
  offlineReason?: string;
  access: ComputerAccess;
  confirm: ComputerConfirm;
  ticketExpiresAt: number;
  /** The target's Node platform and run_command shell, learned from its hello. */
  platform?: string;
  shell?: string;
  /** Unix ms when the link ends. Absent means it lasts until removed. */
  expiresAt?: number;
}

export interface ComputerLinkListResultServerMessage {
  type: "computer_link_list_result";
  requestId?: string;
  links: ComputerLinkSummary[];
}

export interface ComputerLinkOperationResultServerMessage {
  type: "computer_link_result";
  requestId?: string;
  ok: boolean;
  targetPubkey: string;
  error?: string;
}

/** The card an agent raises when a linked computer needs the user's decision. */
export interface ComputerAccessRequestCard {
  requestId: string;
  kind: "approval" | "link";
  /** publicKey is the source server's key; the app seals approvals to it. */
  source: { name: string; publicKey?: string };
  target: { name: string; publicKey: string };
  expiresAt: number;
  // kind "approval", and kind "link" when a specific request is waiting
  action?: string;
  summary?: string;
  digest?: string;
  // kind "approval"
  challengeId?: string;
  // kind "link": the boxes to start with, existing access plus what is asked
  access?: ComputerAccess;
  reason?: string;
  /** The AI connector client the request came from, when it did not come from an agent in this chat. */
  client?: { name: string; publicKey: string };
  /**
   * The key the target expects in the approval's sourceKey claim when it is
   * not the source server's key: a connector client acting on the computer
   * that raised the card.
   */
  approvalKey?: string;
  /**
   * Shown as a prompt anywhere in the app, not in a chat. Set on cards from
   * AI connector clients, whose sessionId is only the client's activity log
   * and binds the approval token; the card is not written to that log.
   */
  appWide?: boolean;
}

export interface ComputerAccessRequestServerMessage extends ComputerAccessRequestCard {
  type: "computer_access_request";
  sessionId: string;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
  timestamp?: string;
}

export interface ComputerAccessResolvedServerMessage {
  type: "computer_access_resolved";
  requestId: string;
  sessionId: string;
  decision: ComputerAccessAnswerMessage["decision"] | "expired";
}

export type MemoryChange = "created" | "edited" | "deleted";

/** The parsed fields of one memory file. */
export interface MemoryVersion {
  name: string;
  description: string;
  /** Frontmatter metadata.type: user, feedback, project or reference. */
  memoryType: string;
  /** Markdown body without the frontmatter. */
  body: string;
}

/** One Claude Code auto-memory file as the agent left it after a tool call. */
export interface MemoryCard extends MemoryVersion {
  /** Absolute path of the memory file. */
  path: string;
  /** What the agent did. */
  change: MemoryChange;
  /** Set once the user edited, deleted or restored the memory from the card. */
  userChange?: "edited" | "deleted" | "restored";
  /** The text the agent wrote, kept from the user's first edit on. */
  previous?: MemoryVersion;
}

/** Shows a memory card, or replaces one with the same entryId after a card action. */
export interface MemoryCardServerMessage {
  type: "memory_card";
  sessionId: string;
  memory: MemoryCard;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
  timestamp?: string;
}

export interface MemoryReadResultServerMessage {
  type: "memory_read_result";
  requestId?: string;
  ok: boolean;
  path: string;
  content?: string;
  error?: string;
}

export interface MemoryActionResultServerMessage {
  type: "memory_action_result";
  requestId?: string;
  operation: "write" | "delete" | "restore";
  ok: boolean;
  path: string;
  error?: string;
}

export interface ReminderServerMessage {
  type: "reminder";
  title: string;
  body: string;
  scheduledTime: string;
  notificationId: number;
  sessionId: string;
}

export interface CompactBoundaryServerMessage {
  type: "compact_boundary";
  trigger: string;
  preTokens: number;
  sessionId: string;
}

export interface TaskNotificationServerMessage {
  type: "task_notification";
  taskId: string;
  status: "started" | "completed" | "failed" | "stopped" | "cancelled";
  outputFile?: string;
  summary: string;
  sessionId: string;
  originToolUseId?: string;
  parentToolUseId?: string | null;
  subagentType?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  skipTranscript?: boolean;
  uuid?: string;
}

export interface CodexCommandResultServerMessage {
  type: "codex_command_result";
  taskId: string;
  command: string;
  status: "completed" | "failed" | "stopped" | string;
  summary: string;
  payload: Record<string, unknown>;
  sessionId: string;
  parentToolUseId?: string | null;
}

export type CodexRealtimeTranscriptRole = "user" | "assistant";

/**
 * One realtime notification normalised for the phone. Transcript deltas carry
 * an `itemId` when Codex streams them per timeline item; the flat stream has
 * none. `closed` is always the last event of a session.
 */
export type CodexRealtimeEvent =
  | { kind: "started"; realtimeSessionId: string | null; version: string }
  | { kind: "answer"; sdp: string }
  | { kind: "transcript_delta"; role: CodexRealtimeTranscriptRole; delta: string; itemId?: string }
  | { kind: "transcript_done"; role: CodexRealtimeTranscriptRole; text: string; itemId?: string }
  | { kind: "error"; message: string }
  | { kind: "closed"; reason: string | null };

export interface CodexRealtimeEventServerMessage {
  type: "codex_realtime_event";
  sessionId: string;
  /**
   * Echoed from `codex_realtime_start` on the first event of that request, and
   * from `agent_call_answer` on every event of that call.
   */
  requestId?: string;
  /** Set when the event belongs to a call an agent placed with CallUser. */
  callId?: string;
  event: CodexRealtimeEvent;
}

/** The call an agent has open with the user, as `agentCall` in `status_sync`. */
export interface AgentCallInfo {
  callId: string;
  /** The session that placed the call. */
  sessionId: string;
  state: "ringing" | "live";
  /** The session's name. */
  agent: string;
  project: string;
  backend: Backend;
  reason: string;
  urgent: boolean;
  /** When ringing stops, in ISO 8601. */
  expiresAt: string;
}

export interface CodexRealtimeVoicesServerMessage {
  type: "codex_realtime_voices";
  requestId: string;
  sessionId: string;
  ok: boolean;
  voices: string[];
  defaultVoice: string;
  error?: string;
}

export interface CodexGoalStateServerMessage {
  type: "codex_goal_state";
  sessionId: string;
  goal: CodexGoal | null;
  requestId?: string;
  ok: boolean;
  error?: string;
}

export interface ToolSummaryServerMessage {
  type: "tool_summary";
  summary: string;
  precedingToolUseIds: string[];
  sessionId: string;
  parentToolUseId?: string | null;
  uuid?: string;
}

export interface SessionForkedServerMessage {
  type: "session_forked";
  originalSessionId: string;
  newSessionId: string;
  cwd: string;
}

export interface RewindConversationResultServerMessage {
  type: "rewind_conversation_result";
  rewindIncludesTarget?: boolean;
  sessionId: string;
  success: boolean;
  userMessageUuid: string;
  dryRun?: boolean;
  filesReverted?: string[];
  insertions?: number;
  deletions?: number;
  messagesRemoved?: number;
  error?: string;
}

export interface BranchResultServerMessage {
  type: "branch_result";
  success: boolean;
  /** The session branched from, for routing to its chat. Same as originalSessionId. */
  sessionId?: string;
  originalSessionId: string;
  newSessionId?: string;
  branchPointUuid: string;
  cwd?: string;
  error?: string;
}

export interface TtsAudioServerMessage {
  type: "tts_audio";
  audioData: string;
  text: string;
  sessionId: string;
}

export interface SpeakServerMessage {
  type: "speak";
  text: string;
  sessionId: string;
}

export interface ActiveSubagentsServerMessage {
  type: "active_subagents";
  sessionId: string;
  replace?: boolean;
  backend?: Backend;
  tasks: {
    agentId: string;
    toolUseId: string;
    description: string;
    subagentType: string;
    startedAt: string;
    status?: "pending" | "running" | "completed" | "interrupted" | "errored" | "shutdown" | "unavailable";
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
    agentPath?: string;
    isBackgrounded?: boolean;
    progressSummary?: string;
    lastToolName?: string;
    usage?: {
      totalTokens: number;
      toolUses: number;
      durationMs: number;
    };
    parentToolUseId?: string | null;
  }[];
}

export interface ScheduledTaskListServerMessage {
  type: "scheduled_task_list";
  /** Each task carries its newest runs; runsOmitted counts the older ones. */
  tasks: ScheduledTaskListing[];
  revision?: string;
}

/** Answers a schedule_task or update_scheduled_task that had a requestId. error means nothing was saved. */
export interface ScheduledTaskSaveResultServerMessage {
  type: "scheduled_task_save_result";
  requestId: string;
  taskId?: string;
  error?: string;
}

/** Reply to get_scheduled_task_runs, oldest first. Empty when the task is gone. */
export interface ScheduledTaskRunsServerMessage {
  type: "scheduled_task_runs";
  taskId: string;
  runs: TaskRun[];
}

export interface ScheduledTaskUpdateServerMessage {
  type: "scheduled_task_update";
  task: ScheduledTask;
}

export interface ScheduledTaskNotificationServerMessage {
  type: "scheduled_task_notification";
  title: string;
  body: string;
  sessionId: string;
  status?: "completed" | "failed" | "manual";
  sessionCompletion?: boolean;
  kind?: string;
  eventId?: string;
  navigationTarget?: "scheduled_tasks";
  scheduledTaskId?: string;
  fcmDispatched?: boolean;
}

// SDK event forwarding messages

export interface RateLimitEventServerMessage {
  type: "rate_limit_event";
  backend: Backend;
  status: string;
  resetsAt?: string;
  utilization?: number;
  utilizationPercent?: number;
  rateLimitType?: string;
  sessionId: string;
}

export interface TaskStartedServerMessage {
  type: "task_started";
  taskId: string;
  toolUseId?: string;
  description: string;
  taskType?: string;
  subagentType?: string;
  workflowName?: string;
  prompt?: string;
  skipTranscript?: boolean;
  isBackgrounded?: boolean;
  spawnDepth?: number;
  sessionId: string;
}

export interface BgTaskProgressServerMessage {
  type: "bg_task_progress";
  taskId: string;
  toolUseId?: string;
  description?: string;
  subagentType?: string;
  usage?: Record<string, unknown>;
  lastToolName?: string;
  summary?: string;
  sessionId: string;
}

export interface TaskUpdatedServerMessage {
  type: "task_updated";
  taskId: string;
  toolUseId?: string;
  patch: {
    status?: "pending" | "running" | "completed" | "failed" | "killed" | "paused";
    description?: string;
    endTime?: number;
    totalPausedMs?: number;
    error?: string;
    isBackgrounded?: boolean;
  };
  sessionId: string;
}

export interface BackgroundTasksChangedServerMessage {
  type: "background_tasks_changed";
  /** Authoritative replacement snapshot of background work: Claude SDK tasks or Codex background terminals. */
  tasks: {
    taskId: string;
    taskType: string;
    description: string;
    toolUseId?: string;
  }[];
  sessionId: string;
}

export interface WorkflowPhaseState {
  title: string;
  detail?: string;
}

export interface WorkflowProgressState {
  type: "workflow_phase" | "workflow_agent" | string;
  index?: number;
  title?: string;
  label?: string;
  phaseIndex?: number;
  phaseTitle?: string;
  agentId?: string;
  model?: string;
  state?: string;
  startedAt?: number;
  queuedAt?: number;
  lastProgressAt?: number;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  attempt?: number;
  promptPreview?: string;
  resultPreview?: string;
  error?: string;
}

export interface WorkflowStatePayload {
  taskId: string;
  toolUseId?: string;
  runId?: string;
  workflowName?: string;
  summary: string;
  status: string;
  scriptPath?: string;
  transcriptDir?: string;
  statePath?: string;
  startTime?: number;
  durationMs?: number;
  agentCount?: number;
  totalTokens?: number;
  totalToolCalls?: number;
  defaultModel?: string;
  phases: WorkflowPhaseState[];
  progress: WorkflowProgressState[];
  logs: string[];
  resultPreview?: string;
}

export interface WorkflowStateServerMessage extends WorkflowStatePayload {
  type: "workflow_state";
  sessionId: string;
  replay?: boolean;
}

export interface ApiRetryServerMessage {
  type: "api_retry";
  attempt: number;
  maxRetries: number;
  delayMs: number;
  errorStatus?: number;
  sessionId: string;
}

export interface ToolProgressServerMessage {
  type: "tool_progress";
  toolUseId: string;
  toolName: string;
  elapsedSeconds: number;
  sessionId: string;
  parentToolUseId?: string | null;
  uuid?: string;
  taskId?: string;
  heartbeat?: boolean;
  subagentType?: string;
  subagentRetry?: {
    agentId: string;
    attempt: number;
    maxRetries: number;
    retryDelayMs: number;
    errorStatus?: number;
    errorCategory: string;
  };
}

export interface HistoryRetractedServerMessage {
  type: "history_retracted";
  sessionId: string;
  uuids: string[];
}

export interface LocalCommandOutputServerMessage {
  type: "local_command_output";
  content: string;
  sessionId: string;
}

export interface PromptSuggestionServerMessage {
  type: "prompt_suggestion";
  suggestion: string;
  sessionId: string;
}

export interface SessionLifecycleServerMessage {
  type: "session_lifecycle";
  event: "start" | "end";
  source?: string;
  reason?: string;
  model?: string;
  agentType?: string;
  sessionId: string;
}

export interface SessionSettingsServerMessage {
  type: "session_settings";
  sessionId: string;
  settings: AgentSessionSettings;
}

/** Reply to get_model_catalog. models is empty when this computer has not
 *  cached a list for the harness yet. */
export interface ModelCatalogServerMessage {
  type: "model_catalog";
  backend: Backend;
  models: Array<Record<string, unknown>>;
  updatedAt?: string;
}

export interface SupportedModelsServerMessage {
  type: "supported_models";
  models: Array<Record<string, unknown>>;
  currentModel?: string;
  sessionId: string;
  backend: Backend;
  cached?: boolean;
  updatedAt?: string;
}

export interface MonitorStartedServerMessage {
  type: "monitor_started";
  taskId: string;
  description: string;
  monitoring: boolean;
  command?: string;
  sessionId: string;
}

export interface MonitorOutputServerMessage {
  type: "monitor_output";
  taskId: string;
  content: string;
  /** Cumulative state for snapshot-aware clients; content remains a legacy chunk. */
  snapshotContent?: string;
  sessionId: string;
  description?: string;
  /** Cumulative card state. Legacy servers may still send append-only chunks. */
  snapshot?: boolean;
  entryId?: string;
  sessionSeq?: number;
  revision?: number;
  deliveryId?: string;
}

export interface TaskCompletedHookServerMessage {
  type: "task_completed_hook";
  taskId: string;
  subject: string;
  description?: string;
  teammateName?: string;
  sessionId: string;
}

export interface ElicitationUrlServerMessage {
  type: "elicitation_url";
  questionId: string;
  mcpServerName: string;
  message: string;
  url: string;
  elicitationId?: string;
  sessionId: string;
}

export interface HookStartedServerMessage {
  type: "hook_started";
  hookId: string;
  hookName: string;
  hookEvent: string;
  sessionId: string;
}

export interface HookProgressServerMessage {
  type: "hook_progress";
  hookId: string;
  hookName: string;
  hookEvent: string;
  stdout: string;
  stderr: string;
  sessionId: string;
}

export interface HookResponseServerMessage {
  type: "hook_response";
  hookId: string;
  hookName: string;
  hookEvent: string;
  stdout: string;
  stderr: string;
  exitCode?: number;
  outcome: string;
  sessionId: string;
}

export interface UsageUpdateServerMessage {
  type: "usage_update";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  contextWindow: number;
  sessionId: string;
}

export interface TerminalStatusServerMessage {
  type: "terminal_status";
  running: boolean;
  pid?: number;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  exitCode?: number;
}

export interface TerminalOutputServerMessage {
  type: "terminal_output";
  data: string;
  replay?: boolean;
}

export interface TerminalExitedServerMessage {
  type: "terminal_exited";
  exitCode: number;
  signal?: number;
}

export interface TerminalErrorServerMessage {
  type: "terminal_error";
  message: string;
}

export interface SessionMemoryStateServerMessage {
  type: "session_memory_state";
  sessionId: string;
  requestId?: string;
  state: Record<string, unknown>;
}

export interface SessionMemoryErrorServerMessage {
  type: "session_memory_error";
  sessionId: string;
  requestId?: string;
  message: string;
}

/** A child agent started by a chat in a board project joined that project on this computer. */
export interface ProjectBoardMemberServerMessage {
  type: "project_board_member";
  projectId: string;
  sessionId: string;
}

/** The answer to `project_board_key_request`. No secret: this computer holds no grant for that board. */
export interface ProjectBoardKeyServerMessage {
  type: "project_board_key";
  projectId: string;
  /** Standard base64 of the 32-byte board secret. */
  secret?: string;
}

export interface BrowserSessionOpenServerMessage {
  type: "browser_session_open";
  /** The browser's ID. */
  profile: string;
  /** The Chrome profile the browser runs in. Absent from older servers, where it is `profile`. */
  browserProfile?: string;
  label: string;
  url: string;
  width: number;
  height: number;
  sessionId?: string;
  runtimeRequired?: boolean;
}

export interface BrowserSessionStateServerMessage {
  type: "browser_session_state";
  /** The browser's ID. */
  profile: string;
  /** The Chrome profile the browser runs in. Absent from older servers, where it is `profile`. */
  browserProfile?: string;
  /** Echoes the start, switch, or save that produced this state. */
  requestId?: string;
  label: string;
  url: string;
  width: number;
  height: number;
  sessionId: string;
  active: boolean;
  runtimeRequired?: boolean;
}

/** Saved browser profiles, and whether Chrome is running on each. */
export interface BrowserProfilesServerMessage {
  type: "browser_profiles";
  profiles: { profile: string; label: string; running: boolean; sessionId?: string }[];
  /** Why a `browser_profile_delete` did not delete anything. */
  error?: string;
}

export interface BrowserRuntimeInstallProgressServerMessage {
  type: "browser_runtime_install_progress";
  profile: string;
  status: "running" | "ready" | "failed";
  message: string;
}

export interface BrowserFrameServerMessage {
  type: "browser_frame";
  profile: string;
  imageBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  url: string;
  title: string;
  /** Set on streamed frames. Viewers acknowledge it with browser_frame_ack once shown. */
  seq?: number;
}

export interface BrowserClipboardServerMessage {
  type: "browser_clipboard";
  profile: string;
  text: string;
}

export interface BrowserSessionErrorServerMessage {
  type: "browser_session_error";
  profile: string;
  message: string;
  /** Set when the error answers a start, switch, or save. */
  requestId?: string;
}

/**
 * Whether the page's focused element takes typing, sent after a viewer's
 * pointer input so a phone can open or close its keyboard to match.
 */
export interface BrowserFocusServerMessage {
  type: "browser_focus";
  profile: string;
  editable: boolean;
  /** The keyboard that suits the field. */
  inputKind?: "text" | "password" | "email" | "number" | "tel" | "url" | "multiline";
}

/**
 * Something a page asked for that Chrome draws outside the page, so the live
 * view cannot show it. The viewer answers natively with browser_prompt_response.
 */
export type BrowserPrompt =
  | {
    kind: "select";
    options: Array<{ label: string; value: string; selected: boolean; disabled: boolean; group?: string }>;
  }
  | {
    kind: "picker";
    inputType: "date" | "time" | "datetime-local" | "month" | "week" | "color";
    /** In the input's own format, such as 2026-10-07, 13:45, or #ff0000. */
    value: string;
    min?: string;
    max?: string;
  }
  | {
    kind: "dialog";
    dialogType: "alert" | "confirm" | "prompt" | "beforeunload";
    message: string;
    defaultText?: string;
  }
  | {
    kind: "file";
    multiple: boolean;
    /** Where the viewer uploads the chosen files before answering. */
    uploadDir: string;
  }
  | {
    kind: "auth";
    origin: string;
    scheme: string;
    realm?: string;
    /** Set when the challenge comes from a proxy rather than the site. */
    proxy: boolean;
  };

export interface BrowserPromptServerMessage {
  type: "browser_prompt";
  profile: string;
  id: string;
  prompt: BrowserPrompt;
}

/** The prompt was answered, here or on another device, or the page moved on. */
export interface BrowserPromptClosedServerMessage {
  type: "browser_prompt_closed";
  profile: string;
  id: string;
}

export interface BrowserTabsServerMessage {
  type: "browser_tabs";
  profile: string;
  tabs: Array<{ id: string; url: string; title: string; active: boolean }>;
}

/** Acceptance means dispatched, not that the backend finished the work. */
export interface CommandReceiptServerMessage {
  type: "command_receipt";
  commandId: string;
  status: "accepted" | "pending" | "uncertain" | "conflict";
  sessionId?: string;
  message?: string;
}

export type ServerMessage =
  | SdkEventServerMessage
  | CommandReceiptServerMessage
  | TextServerMessage
  | ToolCallServerMessage
  | ToolResultServerMessage
  | FullOutputServerMessage
  | ToolResultChunkServerMessage
  | ToolStderrServerMessage
  | SessionInitServerMessage
  | SupportedCommandsServerMessage
  | SupportedAgentsServerMessage
  | McpStatusServerMessage
  | McpLoginStartedServerMessage
  | McpLoginResultServerMessage
  | FilesPersistedServerMessage
  | AuthStatusServerMessage
  | CwdChangedServerMessage
  | WindowsSetupElevationResultServerMessage
  | ClaudeAuthServerMessage
  | ClaudeAuthResultServerMessage
  | BashBackgroundedServerMessage
  | SubagentResultServerMessage
  | PermissionModeChangedServerMessage
  | ModelChangedServerMessage
  | SessionStateChangedServerMessage
  | CodexPlanServerMessage
  | TodosServerMessage
  | ContextUsageServerMessage
  | UserMessageUuidServerMessage
  | QuestionServerMessage
  | QuestionAnsweredServerMessage
  | SecureInputRequestServerMessage
  | SecureInputSavedServerMessage
  | BrowserSessionOpenServerMessage
  | BrowserSessionStateServerMessage
  | BrowserProfilesServerMessage
  | BrowserRuntimeInstallProgressServerMessage
  | BrowserFrameServerMessage
  | BrowserClipboardServerMessage
  | BrowserSessionErrorServerMessage
  | BrowserFocusServerMessage
  | BrowserPromptServerMessage
  | BrowserPromptClosedServerMessage
  | BrowserTabsServerMessage
  | SecretInventoryServerMessage
  | SecretOperationResultServerMessage
  | HtmlPlanServerMessage
  | HtmlPlanListServerMessage
  | HtmlPlanOperationResultServerMessage
  | HtmlPlanRevisionListServerMessage
  | HtmlPlanRevisionServerMessage
  | ResultServerMessage
  | SessionListServerMessage
  | SdkSessionListServerMessage
  | ErrorServerMessage
  | PromptReceivedServerMessage
  | PromptFailedServerMessage
  | BackendAuthRequiredServerMessage
  | BackendAuthRecoveryServerMessage
  | PushTokenRegisteredServerMessage
  | PushTokenUnregisteredServerMessage
  | PushRegistrationStatusServerMessage
  | ServerCapabilitiesMessage
  | ServerSettingsMessage
  | { type: "backend_auth_callback_result"; requestId: string; success: boolean; message?: string }
  | BackendInstallProgressServerMessage
  | SessionCreatedServerMessage
  | SessionArchiveFailedServerMessage
  | SessionHistoryServerMessage
  | SessionRunCompletedServerMessage
  | StatusServerMessage
  | AbortAckServerMessage
  | SidePromptAckServerMessage
  | CompactingServerMessage
  | UploadChunkAckServerMessage
  | FileAvailableServerMessage
  | FileStartServerMessage
  | FileChunkServerMessage
  | FileCompleteServerMessage
  | FileErrorServerMessage
  | UploadCompleteServerMessage
  | FileManagerListResultServerMessage
  | FileManagerStatResultServerMessage
  | MacosPermissionStatusServerMessage
  | MacosPermissionActionServerMessage
  | FileManagerProtectedResultServerMessage
  | FileManagerOperationResultServerMessage
  | FileManagerTextResultServerMessage
  | BackendConfigListResultServerMessage
  | BackendConfigTextResultServerMessage
  | BackendConfigWriteResultServerMessage
  | DeviceAuthResultServerMessage
  | DevicePendingServerMessage
  | DevicePendingClearedServerMessage
  | DeviceListResultServerMessage
  | AiConnectorStatusServerMessage
  | DeviceApproveResultServerMessage
  | AccountPassKeyResultServerMessage
  | DeviceDenyResultServerMessage
  | DeviceRemoveResultServerMessage
  | PairingResetResultServerMessage
  | PairingUpdateServerMessage
  | PairingGrantServerMessage
  | PairingUpgradeResultServerMessage
  | LinkRoomInfoResultServerMessage
  | ComputerLinkListResultServerMessage
  | ComputerLinkOperationResultServerMessage
  | ComputerAccessRequestServerMessage
  | MemoryCardServerMessage
  | MemoryReadResultServerMessage
  | MemoryActionResultServerMessage
  | ComputerAccessResolvedServerMessage
  | ReminderServerMessage
  | CompactBoundaryServerMessage
  | TaskNotificationServerMessage
  | CodexCommandResultServerMessage
  | CodexGoalStateServerMessage
  | CodexRealtimeEventServerMessage
  | CodexRealtimeVoicesServerMessage
  | ToolSummaryServerMessage
  | SessionForkedServerMessage
  | RewindConversationResultServerMessage
  | BranchResultServerMessage
  | TtsAudioServerMessage
  | SpeakServerMessage
  | ThinkingServerMessage
  | ThinkingTokensServerMessage
  | ToolImageServerMessage
  | ActiveSubagentsServerMessage
  | ScheduledTaskListServerMessage
  | ScheduledTaskUpdateServerMessage
  | ScheduledTaskSaveResultServerMessage
  | ScheduledTaskRunsServerMessage
  | ScheduledTaskNotificationServerMessage
  | RateLimitEventServerMessage
  | TaskStartedServerMessage
  | BgTaskProgressServerMessage
  | TaskUpdatedServerMessage
  | BackgroundTasksChangedServerMessage
  | WorkflowStateServerMessage
  | ApiRetryServerMessage
  | ToolProgressServerMessage
  | HistoryRetractedServerMessage
  | LocalCommandOutputServerMessage
  | PromptSuggestionServerMessage
  | SessionLifecycleServerMessage
  | SessionSettingsServerMessage
  | SupportedModelsServerMessage
  | ModelCatalogServerMessage
  | TaskCompletedHookServerMessage
  | ElicitationUrlServerMessage
  | UsageUpdateServerMessage
  | HookStartedServerMessage
  | HookProgressServerMessage
  | HookResponseServerMessage
  | MonitorStartedServerMessage
  | MonitorOutputServerMessage
  | TerminalStatusServerMessage
  | TerminalOutputServerMessage
  | TerminalExitedServerMessage
  | TerminalErrorServerMessage
  | SessionMemoryStateServerMessage
  | SessionMemoryErrorServerMessage
  | ProjectBoardMemberServerMessage
  | ProjectBoardKeyServerMessage;
