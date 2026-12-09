# Multi-session chat: inventory of single-session state

Snapshot of app `master` at f594843 and the server in `/home/billy/agents/socketagent/server`, taken 2026-12-09.
`CP` is `lib/services/chat_provider.dart` (22,643 lines). `HS` is `lib/screens/home_screen.dart`. Server paths are under `server/src/`.
Line numbers drift; search the named function if a line is off.

## 0. How routing works today

- Socket → `_setupListeners` CP:4101 → `_handleServerMessage` CP:5760 → switch CP:5987-8044 (202 case labels, 197 distinct types handled in the switch, plus `sdk_event` at CP:5940).
- CP:5766-5774: `computer_access_request` with `appWide: true` and its `computer_access_resolved` skip routing.
- CP:5780 `_cacheDurableLiveEvent` (CP:8126) merges every durable live event that has a `sessionId` into the transcript cache for that session, for every session. This part is already multi-session.
- CP:5781 `sessionMessageBelongsToActiveChat` (`lib/models/session_message_routing.dart:1`) compares to `_activeSessionId`/`_activeSessionServerId`.
- CP:5788-5888 `globalTypes`: about 95 types handled from any server whatever their sessionId.
- CP:5902-5909: non-global type from a server other than `_connMgr.activeServerId` → `_handleNotificationOnlyServerMessage` CP:5722 (only `session_state_changed` and `result` update `_sessionLiveState`) and `_ackDeferredSessionDelivery` CP:8181. Everything else is dropped.
- CP:5919-5935: non-global type whose `sessionId` is not the open session → same drop. With no open session, only `session_created` passes.
- **A non-global message with no `sessionId` passes the filter and lands in the open chat.** Today that is how `usage_restore`, `injection_ack`, `rewind_result` and the rest work. It is also why they cannot be routed once several chats are open.
- CP:5949-5984: dedupe by `deliveryId` and event key in sets shared by all sessions (CP:890-893), then `isStaleTranscriptRevision(_messages, msg)`.
- `_ackDeferredSessionDelivery` CP:8181 acks a dropped event to the server and puts its delivery ID in the shared applied set. A per-session controller opened later will skip a replayed copy of that event. Decide on purpose whether those sets move into the controller.
- The open chat also follows the server's transcript view: `_subscribeToViews` CP:15861, `_transcriptViewSessionFor` CP:15946 (the open session only), `_watchTranscriptViews` CP:15953 runs from the `notifyListeners` override CP:2627. `view_transition` → `_applyViewTransition` CP:15962 → `_queueTranscriptView` CP:16161 → `_showTranscriptView` CP:16175 → `_handleSessionHistory(historyKind: 'view')`.
- XR side chats: `_sideChats` CP:15994, `watchSideTranscripts` (`lib/services/view_sync.dart:91`), side pages go to `SessionChat.applyPage` (`lib/services/session_chat.dart:51`). They send `side_prompt` (server index.ts:8157) and settings with `sessionId`.

## 1. Per-session fields in ChatProvider

`resumeSession` CP:18713-18832 resets the authoritative set of per-session scalars. `createNewSession` CP:17487 resets the same set for a draft chat.
"Writers" lists server message types. A `*` means the write happens in a helper the case calls (found by a call-graph pass, depth 2). `session_forked`/`session_created` reach almost every field through `resumeSession`, so they are left out below.
"Keyed" means the field is already a map by session (or server+session) and only its reads assume one chat.

### 1.1 Identity of the open chat
| Field | Line | Writers |
|---|---|---|
| `_activeSessionId`, `_activeSessionServerId` | 683-684 | `session_created`* (`_handleSessionCreated` CP:14028, incl. `replacesSessionId` CP:5911), `branch_result`*, `session_list`* (CP:16234) |
| `_activeSessionCwd`, `_activeSessionTitle` | 687-688 | `cwd_changed` (CP:6968, also patches `_sessions`), `session_created`*, `session_history`*, `session_list`*, `status_sync` (title, CP:7453) |
| `_activeSessionBackend` | 724 | `session_created`*, set in `resumeSession` from the session row |
| `_draftConversationId` | 776 | `sendPrompt` before the session exists (`clientConversationId`) |

### 1.2 Transcript and streaming
| Field | Line | Writers |
|---|---|---|
| `_messages` | 597 | about 70 types. Direct: `todos`, `speak`, `local_command_output`, `session_lifecycle`, `codex_collaboration_mode_changed`, `codex_compact_result`, `codex_rollback_result`, `codex_command_result`, `model_changed`, `permission_mode_changed`, `status`, `error`, `claude_auth`, `claude_auth_result`, `session_archive_failed`, `context_cleared`, `compact_boundary`, `prompt_failed`, `injection_failed`, `scheduled_task_notification`, `question_answered`. Through handlers: `text`, `thinking`, `thinking_tokens`, `tool_call`, `tool_result`, `tool_result_chunk`, `tool_image`, `tool_progress`, `tool_stderr`, `full_output`, `codex_plan`, `history_retracted`, `question`, `secure_input_request`/`_saved`/`_cancelled`, `html_plan`, `html_plan_operation_result`, `result`, `abort_ack`, `subagent_result`, `session_history`, `session_run_completed`, `view_transition`, `file`, `computer_access_request`/`_resolved`, `memory_card`, `task_started`, `bg_task_progress`, `task_updated`, `background_tasks_changed`, `workflow_state`, `task_notification`, `bash_backgrounded`, `monitor_started`, `monitor_output`, `tool_summary`, `elicitation_url`, `browser_session_open`, `backend_auth_required`, `auth_status`, `rewind_result`, `rewind_conversation_result`, `branch_result`, `user_message_uuid`, `command_receipt`, `prompt_received` |
| `_currentStreamingMessage`, `_currentStreamingStreamId`, `_currentThinkingMessage`, `_streamingMessagesByKey`, `_thinkingMessagesByKey`, `_assistantMessagesByStreamKey`, `_thinkingMessagesByStreamKey` | 883-889 | `text`, `thinking`, `thinking_tokens`, `tool_call`; closed by `result`, `abort_ack`, `status`, `status_sync`, `session_state_changed`, `compact_boundary`, `context_cleared`, `subagent_result`, and by any card type (`question`, `secure_input_request`, `html_plan`, `computer_access_request`, `browser_session_open`, `elicitation_url`, `tool_summary`, `history_retracted`) via `_closeLiveStreamsForParent` CP:10744 |
| `_appliedSessionDeliveryIds`/`Order`, `_appliedSessionEventKeys`/`Order` | 890-893 | dedupe for `text`, `thinking`, `tool_call`, `tool_result`, `user_message_uuid`, `file`, `html_plan`, `browser_session_open`, `monitor_output` (CP:5949). Shared by all sessions today |
| `_toolEventReconciler`, `_suppressedToolUseIds` | 897-898 | `tool_call`, `tool_result` |
| `_visibleTranscript` | 685 | every message for the open session (CP:5937), `session_history` (CP:14231) |
| `_pendingImageLoads` | 841 | `session_history`* |
| History window: `_isLoadingHistory`, `_isRefreshingHistory`, `_historyRefreshError`, `_initialHistoryAttempts`, `_isLoadingMore`, `_historyWindowRevision`, `_historyOffset`, `_initialHistoryRequestId`, `_initialHistoryRequestDispatched`, `_olderHistoryRequestId`, `_historyRequestSequence`, `_historyOpenTraceStartedAt`, `_initialHistoryTimeout` | 818, 843-854 | `session_history`, `session_run_completed`, `view_transition`, `error` (CP:7544), `rewind_conversation_result`* |
| View throttle: `_pendingTranscriptView`, `_transcriptViewTimer`, `_lastTranscriptViewAt`, `_lastTranscriptViewSuggestion` | 16154-16157 | `view_transition` |
| Raw debug: `_rawItems`, `_currentMessageGroup`, `_currentContentBlock`, `_rawThrottle` (`_rawMode` is the app toggle) | 914-918 | `sdk_event` (CP:5940), `sdk_event_history` |
| `_notificationTranscriptFocus` | 686 | `resumeSessionFromNotification` CP:18866 |
| `_lastServerStartedAt` | 899 | `status` (server restart notice; server-wide in practice) |

`_handleSessionHistory` CP:14139-15690 (about 1,550 lines) holds most of the reconciliation logic and reads/writes nearly every field in 1.2-1.8.

### 1.3 Run status
| Field | Line | Writers |
|---|---|---|
| `_isProcessing`, `_processingSetAt`, `_currentPromptStartedAt`, `_promptRuntimeTimer`; `_awaitingPromptStart` getter CP:1265 | 764-765, 816-817 | `session_state_changed`, `status`, `status_sync`, `result`*, `abort_ack`*, `prompt_failed`, `error`, `claude_auth`, `command_receipt`*, `prompt_received`*, `backend_auth_required`*, `rewind_conversation_result`*, `branch_result`*, `session_history` run stats (`_applySessionRunStats` CP:1226) |
| `_isCompacting` | 819 | `compacting`, `status`, `status_sync`, `result`* |
| `_requiresAction` | 820 | `session_state_changed` |
| `_isRetrying`, `_apiRetryTimer` | 825-826 | `api_retry`, `result`* |
| `_activeHookName` | 827 | `hook_started`, `hook_response` |
| `_backendAuthRecoveryBySession` (keyed) | 828 | `backend_auth_recovery` |
| `_pendingHardStops` (keyed server:session, persisted) | 855 | `abort_ack`, `abortQuery` CP:16768 |
| `_sessionLiveState`, `_runningSessionNotifications` (keyed, all sessions) | 716-717 | `session_state_changed`, `result`, `status_sync`. Stays app-wide |

### 1.4 Approvals, questions, secure input, auth prompts
No dedicated fields. Each is a `ChatMessage` card in `_messages` keyed by `questionId`/`requestId`. Tool approvals are `question` cards (server claude-session.ts:2721).
| Card | Handler | Answer path (reads `_activeSessionId`) |
|---|---|---|
| `question`, `question_answered` | `_handleQuestion` CP:11603, inline CP:8023 | `answerQuestion` CP:17007 (`answer`, durable via outbox) |
| `secure_input_request`, `_saved`, `_cancelled` | CP:11653, 11686, 11714 | `submitSecureInput` CP:17045, `cancelSecureInput` CP:17060, `submitStoredSecureInput` CP:17077, `storeSecureInput` CP:17119 |
| `computer_access_request`/`_resolved` | CP:9962, 10030 (app-wide list `_appWideAccess` CP:9984) | `answerComputerAccess` CP:10150 (sends sessionId, server from `_computerAccessSource` CP:10236) |
| `elicitation_url` | CP:10480 | URL card |
| `claude_auth`, `claude_auth_result`, `auth_status` | inline CP:7582, 7603; CP:13458 | `submitAuthCode` CP:16988 |
| `backend_auth_required` | CP:17787 | backend auth flow |
| `outlook_auth`/`ibs_auth` (+ results) | CP:10399, 10499 | legacy; routes in `_authRequestServers`/`_authRequestSessions` CP:674-675 (keyed) |

### 1.5 Todos and tasks
| Field | Line | Writers |
|---|---|---|
| `_todos`, `_dismissedTodoKeys`, `_taskListDismissed`, `_dismissedTasksLoadGeneration` | 602-605 | `todos`, `session_history`, `view_transition` (meta.todos), `task_created_hook`, `task_completed_hook`, `context_cleared`, `rewind_conversation_result`*. Dismissals persist under the open session's key CP:20651-20690 |
| `_backgroundTasks`, `_subagentTasks`, `_workflowTasks` | 878-882 | `task_started`, `bg_task_progress`, `task_updated`, `background_tasks_changed`, `workflow_state`, `active_subagents`, `bash_backgrounded`, `task_notification`, `monitor_started`, `tool_call`*, `result`*, `session_history`*, `status_sync`. Dismissed lists persist per open session CP:2346-2395 |
| `_taskPaneCollapsed` | 832 | UI only |

### 1.6 Usage, context, limits
| Field | Line | Writers |
|---|---|---|
| `_lastUsage` | 632 | `usage_restore` (no sid), `usage_update`, `result`*, `context_cleared` |
| `_contextUsage` | 900 | `context_usage`, `rewind_conversation_result`* |
| `_codexStatus` | 633 | `codex_status` (account-level, but cleared on every resume) |
| `_rateLimitStore`, `_rateLimitExpiryTimer` | 823-824 | `rate_limit_event`, `status_sync` CP:7363. Keyed by server/backend; `fiveHourRateLimit`/`weeklyRateLimit` CP:1934 read for the open chat via `_activeRateLimit` CP:11959 |
| run stats (`activeSessionRunStats` CP:1183) | n/a | derived from `_messages`/`session_history` meta |

### 1.7 Session settings
| Field | Line | Writers |
|---|---|---|
| `_permissionMode` | 821 | `permission_mode_changed`, `status`, `session_init`*, `session_created`*, `session_history`* |
| `_effort`, `_codexFastMode`, `_claudeAutoCompactEnabled`, `_claudeAutoCompactWindowOverride`, `_codexCollaborationMode`, `_thinking` | 858-863 | `session_settings` → `_handleSessionSettings` CP:13195 (dropped unless active, CP:13197) → `_applySessionSettings` CP:13247; `codex_collaboration_modes`, `codex_collaboration_mode_changed` |
| `_sessionModel` | 902 | `session_settings`*, `session_lifecycle`, `session_init`*, `supported_models`*, `status_sync` (CP:7537) |
| `_supportedModels`, `_availableTools` | 903, 864 | `supported_models`, `session_init` |
| `_mcpServers`, `_mcpLoginUrls`, `_mcpLoginsPending`, `_mcpLoginErrors` | 904-913 | `mcp_status`, `mcp_login_started`, `mcp_login_result` |
| `_supportedCommands`, `_supportedAgents`, `_promptSuggestions` | 829-831 | `supported_commands`, `supported_agents`, `prompt_suggestion`, `session_history`/view meta |
| Keyed: `_sessionDisallowedTools`, `_sessionAdditionalDirectories`, `_sessionSystemPrompts`, `_sessionCodexFastModes`, `_sessionClaudeAutoCompact`, `_sessionClaudeAutoCompactWindows`, `_cachedSessionSettings`, `_waitingSessionKeys` | 754-757, 866-871 | `session_settings`*, `session_created`* |
| App-wide by server: `_skillsByServer`, `_codexSlashCommandsByServer`, `_modelCatalogs` (CP:19941), `_serverCodexCollaborationModes` | 689-690, 707 | `skills_list`, `model_catalog`, `codex_collaboration_modes` |

### 1.8 Composer, drafts, attachments, queued and pending messages
| Field | Line | Writers / notes |
|---|---|---|
| `_pendingFileAttachments`, `_pendingSecretAttachments` | 921-922 | open chat only; persisted per session in `_sessionFileDrafts`/`_sessionSecretDrafts` CP:737-741 via `_composerAttachmentsChanged` CP:1840, `_restoreComposerAttachments` CP:1871 |
| `_sessionDrafts` (keyed) | 732 | `saveDraft` CP:1810 / `getDraft` CP:1824 default to `_activeSessionId`. HS swaps drafts on session change HS:1291-1310 |
| `_pendingPrepends` | 833 | persisted per open session CP:20860-20895; `abort_ack`* |
| `_pendingInjectedMessageCount`, `_pendingLocalUserMessageIds`, `_pendingCacheUserPromptContent` | 834-840 | `injection_ack`, `injection_failed`, `prompt_failed`, `user_message_uuid`*, `session_history`*, `context_cleared`. `notifyListeners` CP:2632 keeps injected bubbles at the end |
| Upload: `_uploadProgress`, `_pendingUploadId`, `_uploadCompleter` (one upload for the open chat); keyed `_outgoingUploadCompleters`, `_uploadStates`, `_uploadAckGates` | 948-955 | `upload_progress`, `upload_chunk_ack`, `upload_complete` (by `uploadId`) |
| Outbox (app-wide, keyed by request ID with `payload.sessionId`): `_pendingPromptDispatches`, `_outgoingQueue`, `_outgoingCancelEpochs` (server:session), `_outgoingSentAt`, `_outgoingHeldByComputer`, `_outgoingRetryErrors` | 766, 773-790 | `command_receipt`, `prompt_received`, `prompt_failed`, `injection_failed`. Bubbles restored only into the open chat (`_restoreOutgoingBubbles` CP:4312-4350) |
| Composer text, slash picker, push-to-talk flags, follow-latest | HS:369-392 | widget state |

### 1.9 Voice and TTS
Device singletons, one owner at a time: `_speech` CP:563, `_isListening`/`_listeningStartInFlight`/`_stopListeningAfterStart`/`_pushToTalk` CP:760-763, TTS engines CP:564-577, `_ttsEnabled` CP:857, `_replaySpeakingText` CP:21289, `codexRealtime` CP:553 (sends through `_sendToActiveSessionServer` CP:540; `onEnded` checks the open session CP:557).
Writers: `speak` (plays, and adds a Speak card if sid is the open chat CP:6423), `tts_audio`, `codex_realtime_event`, `codex_realtime_voices`. Speech results go to HS through `provider.speech.onResult` HS:588.

### 1.10 Browser sessions
`_activeBrowserSessions` CP:714 is app-wide, keyed by browser ID. The getter `activeBrowserSessions` CP:1170 filters to the open chat. `browser_session_open` CP:8275 adds a card to `_messages`. Requests use the open chat's server: CP:8318-8430, 10255-10396.

### 1.11 Plans
`_htmlPlans`, `_htmlPlansLoading`, `_htmlPlansError`, `_htmlPlanListRequestId`, `_htmlPlanListTimeout` CP:934-938: one list for the open chat. `html_plan_list` is dropped unless it matches (CP:11807). Completers keyed by request CP:939-945. Plan cards: `html_plan` CP:11774, `codex_plan` CP:11447.

### 1.12 Memory, session memory, Codex goal
`memory_card` CP:10062 adds a card. File actions use `_memoryServerId` CP:10087 (open chat's server). `_sessionMemories` and friends CP:999-1002 and `_codexGoals` CP:994-998 are keyed; only the `active*` getters CP:18460-18525 assume one chat.

### 1.13 Find in chat
HS state only: `_findController` HS:382, `_findOpen` HS:384, `_findMatches` HS:385, `_findIndex` HS:386, `_findTargetId` HS:390, over `provider.filteredMessages` HS:1171. Nothing in CP.

### 1.14 Other
- Rewind notices: `_conversationRewinds`, `_conversationRewindTimers` CP:946-947, keyed by `_activeRewindKey` CP:13611. Writer `rewind_conversation_result`.
- Viewing state: `_viewingSessionId`, `_viewingServerId`, `_viewingOwner`, `_chatScreenVisible` CP:725-729.
- `_secretInventory`, `_secretInventoryLoading`, `_secretInventoryError` CP:923-925: per server in effect, fetched for the open chat's server (CP:17184).
- File downloads CP:636-673: keyed by file ID, app-wide. `_downloadSessionIds` CP:646 records the session.
- `_locallyClearedSessions` CP:876: keyed.

## 2. Server message types handled by ChatProvider

Class: **per-session** writes only open-chat state; **app-wide** touches none; **mixed** does both. "sessionId on wire" comes from `server/src/protocol.ts` interfaces (`sid` required, `sid optional`), or from the `sendJson` sites in `index.ts` for types outside the protocol union.

Counts: 83 per-session, 29 mixed, 89 app-wide (202 labels; the 4 `terminal_*` and 8 `browser_*` labels share bodies).


### 2.1 Per-session or mixed types that cannot be routed by sessionId today
| Type | App line | Today | Route without a server change |
|---|---|---|---|
| `usage_restore` | 6378 | no sid; sent on resume (index.ts:6118) | none reliable. **Server: add sessionId** |
| `codex_collaboration_modes`, `codex_collaboration_mode_changed` | 6287, 6308 | no sid; answers for the connection's `activeSession` (index.ts:5784, 5812) | none. **Server: add sessionId, accept one on the request** |
| `rewind_result` | 8011 | no sid; acts on `activeSession` (index.ts:9730) | match `uuid` to a controller's messages |
| `branch_result` | 8017 | no sid | request correlation only. **Server: add sessionId** |
| `session_forked` | 7915 | no sid; has `newSessionId` | open the fork as a new controller |
| `injection_ack`, `injection_failed` | 7034, 7155 | `messageId` only (index.ts:6394, 6403) | look up the controller holding that pending message |
| `prompt_received`, `prompt_failed`, `command_receipt` | 7106, 7117, 7064 | sid optional; `messageId`/`commandId` | outbox entry carries `payload.sessionId` |
| `secure_input_cancelled` | 6033 | `requestId` only (index.ts:8301) | look up the card by `requestId` |
| `secure_input_saved`, `question_answered` | 6030, 8023 | sid optional (set in practice by claude-session.ts) | fall back to `questionId`/`requestId` lookup |
| `permission_mode_changed` | 7254 | sid missing at codex-session.ts:4067 | **Server: add sessionId** |
| `mcp_status`, `mcp_login_started`, `mcp_login_result` | 7987-7993 | sid optional; reply to `mcp_status` request has none (index.ts:9446) | **Server: add sessionId and accept one on requests** |
| `error` | 7543 | sid optional; most of the 48 `sendJson({type:"error"})` sites in index.ts and claude-session.ts:6257/6322/6362/6377, codex-session.ts:5412/5460 have none | show unscoped errors in the window that sent the last request, or app-wide. **Server: add sessionId where a session is known** |
| `skills_list` | 7203 | no sid; computed from the `activeSession` cwd (index.ts:8974) | keyed by server today; fine if skills do not differ by cwd |
| `browser_session_open`, `secret_inventory` | 7939, 6036 | sid optional | fall back to the open server |
| `status_sync` | 7354 | no top-level sid; per-session data sits in maps keyed by sessionId | already routable inside the handler |

### 2.2 Full table
| type | line | class | sessionId on wire | note |
|---|---|---|---|---|
| `text` | 5988 | per-session | sid | _handleTextMessage |
| `thinking` | 5991 | per-session | sid | _handleThinkingMessage |
| `thinking_tokens` | 5994 | per-session | sid | _handleThinkingTokens |
| `tool_call` | 5997 | per-session | sid | _handleToolCall |
| `tool_result` | 6000 | per-session | sid | _handleToolResult |
| `tool_result_chunk` | 6003 | per-session | sid | _handleToolResultChunk |
| `tool_image` | 6006 | per-session | sid | _handleToolImage |
| `codex_plan` | 6009 | per-session | sid | _handleCodexPlan |
| `tool_progress` | 6012 | per-session | sid | _handleToolProgress |
| `history_retracted` | 6015 | per-session | sid | _handleHistoryRetraction |
| `tool_stderr` | 6018 | per-session | sid | _handleToolStderr |
| `full_output` | 6021 | per-session | sid | _handleFullOutput |
| `question` | 6024 | per-session | sid | _handleQuestion |
| `secure_input_request` | 6027 | per-session | sid | _handleSecureInputRequest |
| `secure_input_saved` | 6030 | per-session | sid optional | _handleSecureInputSaved |
| `secure_input_cancelled` | 6033 | per-session | **no sid** (requestId) | _handleSecureInputCancelled |
| `secret_inventory` | 6036 | mixed | sid optional | per-server inventory list (single _secretInventory), requested with sessionId |
| `secret_operation_result` | 6039 | app-wide | **no sid** | _handleSecretOperationResult |
| `html_plan` | 6042 | per-session | sid (HtmlPlanRecord.sessionId) | _handleHtmlPlan |
| `html_plan_list` | 6045 | mixed | sid | single _htmlPlans list, filtered to active (11807) |
| `html_plan_operation_result` | 6048 | mixed | sid | requestId completers + patches cards in _messages |
| `html_plan_revision_list` | 6051 | app-wide | sid | _handleHtmlPlanRevisionList |
| `html_plan_revision` | 6054 | app-wide | sid | _handleHtmlPlanRevision |
| `result` | 6057 | mixed | sid | _sessionLiveState/_markSessionIdle for any session (5750) + open chat run end, usage, cards |
| `abort_ack` | 6060 | mixed | sid | _pendingHardStops keyed server:session + open chat card/_isProcessing |
| `side_prompt_ack` | 6063 | per-session | sid | _handleSidePromptAck |
| `subagent_result` | 6066 | per-session | sid | _handleSubagentResult |
| `active_subagents` | 6069 | per-session | sid | _handleActiveSubagents |
| `session_created` | 6072 | mixed | sid | session list + may replace/switch _activeSessionId (14028-14090, replacesSessionId 5911) |
| `session_history` | 6075 | per-session | sid | _handleSessionHistory |
| `session_run_completed` | 6078 | per-session | sid | _handleSessionHistory |
| `session_list` | 6090 | app-wide | **no sid** | _handleSessionList |
| `project_board_member` | 6093 | app-wide | sid | _handleProjectBoardMember |
| `project_board_key` | 6096 | app-wide | **no sid** | _handleProjectBoardKey |
| `view_transition` | 6099 | mixed | **no sid** (transcript queries carry sessionId) | values sessions/status app-wide; transcript page -> open chat (_queueTranscriptView 16161); side pages -> SessionChat |
| `view_error` | 6102 | app-wide | **no sid** |  |
| `server_capabilities` | 6114 | app-wide | **no sid** | writes _serverBackends, _serverCodexGoalVersions, _serverCommandReceiptVersions, _serverPushCapabilities, _serverSecretManagementVersions, _serverSessionMemoryVersions |
| `server_settings` | 6218 | app-wide | **no sid** |  |
| `backend_auth_callback_result` | 6226 | app-wide | **no sid** | writes _backendAuthCallbackReplies |
| `backend_install_progress` | 6233 | app-wide | **no sid** | _handleBackendInstallProgress |
| `backend_auth_required` | 6236 | mixed | sid optional | per-server auth state + card into _messages |
| `backend_auth_recovery` | 6239 | mixed | sid | keyed by sessionId (_backendAuthRecoveryBySession); banner reads active |
| `terminal_status` | 6252 | app-wide | **no sid** | _handleTerminalMessage |
| `terminal_output` | 6253 | app-wide | **no sid** | _handleTerminalMessage |
| `terminal_exited` | 6254 | app-wide | **no sid** | _handleTerminalMessage |
| `terminal_error` | 6255 | app-wide | **no sid** | _handleTerminalMessage |
| `push_token_registered` | 6258 | app-wide | **no sid** |  |
| `push_token_unregistered` | 6266 | app-wide | **no sid** |  |
| `push_registration_status` | 6275 | app-wide | **no sid** |  |
| `codex_collaboration_modes` | 6287 | per-session | **no sid** | writes _codexCollaborationMode, _serverCodexCollaborationModes |
| `codex_collaboration_mode_changed` | 6308 | per-session | **no sid** | writes _codexCollaborationMode, _messages |
| `codex_reset_result` | 6325 | app-wide | sid | writes _codexResetServers, _pendingCodexResets |
| `codex_status` | 6337 | app-wide | sid | writes _codexStatus, _pendingCodexStatus |
| `claude_usage` | 6350 | app-wide | sid | writes _pendingClaudeUsage |
| `gemini_usage` | 6365 | app-wide | sid | writes _pendingGeminiUsage |
| `usage_restore` | 6378 | per-session | **no sid** | writes _lastUsage |
| `usage_update` | 6384 | per-session | sid | writes _lastUsage |
| `speak` | 6397 | mixed | sid | device TTS playback (single) + Speak card into _messages if sid==active |
| `tts_audio` | 6445 | mixed | sid | device TTS playback (single engine) |
| `file` | 6460 | mixed | sid | download maps app-wide (fileId) + file card into _messages |
| `file_data` | 6463 | app-wide | **no sid** | _enqueueDownloadEvent |
| `file_start` | 6464 | app-wide | **no sid** | _enqueueDownloadEvent |
| `file_chunk` | 6465 | app-wide | **no sid** | _enqueueDownloadEvent |
| `file_complete` | 6466 | app-wide | **no sid** | _enqueueDownloadEvent |
| `file_error` | 6467 | app-wide | **no sid** | _enqueueDownloadEvent |
| `session_transfer_job_result` | 6470 | app-wide | **no sid** | writes _sessionTransferCompleters |
| `session_transfer_estimate_result` | 6471 | app-wide | **no sid** | writes _sessionTransferCompleters |
| `session_transfer_export_result` | 6472 | app-wide | **no sid** | writes _sessionTransferCompleters |
| `session_transfer_import_result` | 6473 | app-wide | **no sid** | writes _sessionTransferCompleters |
| `session_transfer_discard_result` | 6474 | app-wide | **no sid** | writes _sessionTransferCompleters |
| `todos` | 6481 | per-session | sid | writes _messages, _taskListDismissed, _todos |
| `sdk_event_history` | 6508 | per-session | sid | _restoreSdkEvents |
| `cwd_check` | 6511 | app-wide | **no sid** | writes _lastCwdCheck, _pendingCwdCheck, _pendingCwdCheckRequestId, _pendingCwdCheckServerId |
| `directory_listing` | 6534 | app-wide | **no sid** | writes _directoryCompleters |
| `file_manager_list_result` | 6549 | app-wide | **no sid** | writes _fileManagerListCompleters |
| `file_manager_stat_result` | 6564 | app-wide | **no sid** | writes _fileManagerStatCompleters |
| `file_manager_protected_result` | 6585 | app-wide | **no sid** | writes _fileManagerProtectedCompleters |
| `file_manager_operation_result` | 6602 | app-wide | **no sid** | writes _fileManagerOperationCompleters |
| `file_manager_text_result` | 6617 | app-wide | **no sid** | writes _fileManagerTextCompleters |
| `backend_config_list_result` | 6632 | app-wide | **no sid** | writes _backendConfigCompleters |
| `backend_config_text_result` | 6633 | app-wide | **no sid** | writes _backendConfigCompleters |
| `backend_config_write_result` | 6634 | app-wide | **no sid** | writes _backendConfigCompleters |
| `device_list_result` | 6649 | app-wide | **no sid** | writes _deviceRegistries |
| `device_approve_result` | 6661 | app-wide | **no sid** |  |
| `device_deny_result` | 6662 | app-wide | **no sid** |  |
| `device_remove_result` | 6663 | app-wide | **no sid** |  |
| `pairing_reset_result` | 6664 | app-wide | **no sid** |  |
| `link_room_info_result` | 6665 | app-wide | **no sid** |  |
| `computer_link_result` | 6666 | app-wide | **no sid** |  |
| `computer_link_list_result` | 6669 | app-wide | **no sid** |  |
| `account_pass_key_result` | 6678 | app-wide | **no sid** | _handleAccountPassKeyResult |
| `device_pending` | 6681 | app-wide | **no sid** | _handleDevicePending |
| `device_pending_cleared` | 6684 | app-wide | **no sid** | _handleDevicePendingCleared |
| `device_auth_result` | 6687 | app-wide | **no sid** |  |
| `computer_access_request` | 6689 | mixed | sid | appWide=true -> app-wide (5766); else card into _messages |
| `computer_access_resolved` | 6692 | mixed | sid | app-wide list or card in _messages |
| `memory_card` | 6695 | per-session | sid | _handleMemoryCard |
| `memory_read_result` | 6698 | app-wide | **no sid** | writes _memoryCompleters |
| `memory_action_result` | 6699 | app-wide | **no sid** | writes _memoryCompleters |
| `windows_setup_elevation_result` | 6713 | app-wide | **no sid** | writes _windowsSetupElevations |
| `recent_cwds` | 6722 | app-wide | **no sid** | writes _recentCwds |
| `sdk_session_list` | 6728 | app-wide | sid | writes _sdkSessionCompleters, _sdkSessionRequestCwds, _sdkSessionRequestLimits, _sdkSessionRequestServers |
| `version_info` | 6797 | app-wide | **no sid** | writes _pendingVersionCheck, _pendingVersionCheckServerId |
| `update_result` | 6810 | app-wide | **no sid** | writes _pendingForceUpdate |
| `compacting` | 6814 | per-session | sid | writes _isCompacting |
| `rate_limit_event` | 6818 | mixed | sid | _rateLimitStore keyed by server/backend; read for open chat |
| `api_retry` | 6822 | per-session | sid | writes _apiRetryTimer, _isRetrying |
| `task_started` | 6836 | per-session | sid | _handleTaskStarted |
| `bg_task_progress` | 6839 | per-session | sid | _handleTaskProgress |
| `task_updated` | 6842 | per-session | sid | _handleTaskUpdated |
| `background_tasks_changed` | 6845 | per-session | sid | _handleBackgroundTasksChanged |
| `workflow_state` | 6848 | per-session | sid | _handleWorkflowState |
| `hook_started` | 6851 | per-session | sid | writes _activeHookName |
| `hook_progress` | 6855 | per-session | sid |  |
| `hook_response` | 6858 | per-session | sid | writes _activeHookName |
| `local_command_output` | 6862 | per-session | sid | writes _messages |
| `prompt_suggestion` | 6877 | per-session | sid | writes _promptSuggestions |
| `session_lifecycle` | 6884 | per-session | sid | writes _messages, _sessionModel |
| `session_settings` | 6915 | per-session | sid | _handleSessionSettings |
| `task_completed_hook` | 6918 | per-session | sid | _applyClaudeTaskHook |
| `session_state_changed` | 6924 | mixed | sid | _sessionLiveState (all sessions, also via notification-only path 5728) + open chat _isProcessing/_requiresAction/_promptRuntime |
| `cwd_changed` | 6968 | per-session | sid | writes _activeSessionCwd, _sessions |
| `context_usage` | 6981 | per-session | sid | writes _contextUsage |
| `codex_compact_result` | 6995 | per-session | sid | writes _messages |
| `codex_rollback_result` | 7011 | per-session | sid ("" on no-session) | writes _messages |
| `task_created_hook` | 7028 | per-session | not emitted (legacy) | _applyClaudeTaskHook |
| `injection_ack` | 7034 | per-session | **no sid** (messageId) |  |
| `command_receipt` | 7064 | mixed | sid optional | outbox (_pendingPromptDispatches, by commandId) + marks bubble in _messages |
| `prompt_received` | 7106 | mixed | sid optional | outbox by messageId + _messages bubble |
| `prompt_failed` | 7117 | mixed | sid optional | outbox by messageId + error row/_isProcessing if sessionId==active |
| `injection_failed` | 7155 | per-session | **no sid** (messageId) | writes _messages, _pendingCacheUserPromptContent, _pendingLocalUserMessageIds |
| `supported_commands` | 7195 | per-session | sid | writes _supportedCommands |
| `supported_agents` | 7199 | per-session | sid | writes _supportedAgents |
| `skills_list` | 7203 | app-wide | **no sid** | writes _codexSlashCommandsByServer, _skillsByServer |
| `codex_command_result` | 7215 | per-session | sid | writes _messages |
| `codex_goal_state` | 7232 | app-wide | sid | _handleCodexGoalState |
| `codex_realtime_event` | 7235 | mixed | sid | single codexRealtime call object (553) |
| `codex_realtime_voices` | 7236 | mixed | sid | single codexRealtime call object |
| `session_memory_state` | 7239 | app-wide | sid | _handleSessionMemoryState |
| `session_memory_error` | 7242 | app-wide | sid | _handleSessionMemoryError |
| `model_changed` | 7245 | per-session | sid | writes _messages |
| `permission_mode_changed` | 7254 | per-session | sid optional; **missing** at codex-session.ts:4067 | writes _messages, _permissionMode |
| `status` | 7264 | per-session | sid | writes _isCompacting, _isProcessing, _lastServerStartedAt, _messages, _permissionMode, _processingSetAt |
| `status_sync` | 7354 | mixed | **no sid** (maps by sessionId inside) | app-wide maps (plugins, browser sessions, running/waiting sets) + open-chat fields _isProcessing/_isCompacting/_sessionModel/_activeSessionTitle (7443-7540) |
| `error` | 7543 | mixed | sid optional; 48 `sendJson({type:"error"})` in index.ts, most without sid | row into _messages always; run stop only if sid==active (7568) |
| `claude_auth` | 7582 | per-session | sid | writes _isProcessing, _messages |
| `claude_auth_result` | 7603 | per-session | sid | writes _messages |
| `archive_list` | 7620 | app-wide | **no sid** | writes _archives, _archivesCompleter, _perServerArchives |
| `archive_history` | 7648 | app-wide | **no sid** | writes _archiveHistoryCompleters |
| `session_archived` | 7657 | app-wide | sid |  |
| `session_archive_failed` | 7664 | mixed | sid | restores list row + error row into _messages |
| `archive_restored` | 7679 | app-wide | **no sid** | writes _archiveFeedback |
| `archive_restore_failed` | 7693 | app-wide | **no sid** | writes _archiveFeedback |
| `archive_deleted` | 7699 | app-wide | **no sid**(sid=archive id) | writes _archiveFeedback |
| `context_cleared` | 7702 | per-session | sid | writes _dismissedTodoKeys, _lastUsage, _locallyClearedSessions, _messages, _pendingCacheUserPromptContent, _pendingInjectedMessageCount |
| `reminder` | 7724 | mixed | sid | sid; notification + card |
| `model_catalog` | 7727 | app-wide | **no sid** | writes _modelCatalogs |
| `scheduled_task_list` | 7736 | app-wide | **no sid** | writes _perServerScheduledTasks, _scheduledTaskLoadedRevisions, _scheduledTaskRefreshRetries, _scheduledTasks |
| `scheduled_task_save_result` | 7760 | app-wide | **no sid** | writes _scheduledTaskSaveResults |
| `scheduled_task_runs` | 7778 | app-wide | **no sid** | writes _scheduledTaskRuns |
| `scheduled_task_update` | 7788 | app-wide | **no sid** | writes _scheduledTasks |
| `scheduled_task_notification` | 7816 | mixed | sid | task list + card in _messages |
| `upload_chunk_ack` | 7843 | app-wide | **no sid** |  |
| `upload_complete` | 7853 | mixed | **no sid** | per-upload completers (uploadId) + composer _uploadCompleter |
| `upload_progress` | 7873 | mixed | **no sid** (uploadId) | per-upload state; progress shown on the open chat's bubble |
| `compact_boundary` | 7895 | per-session | sid | writes _messages |
| `bash_backgrounded` | 7909 | per-session | sid | _handleBashBackgrounded |
| `task_notification` | 7912 | per-session | sid | _handleTaskNotification |
| `session_forked` | 7915 | mixed | **no sid** | calls resumeSession(newId) -> switches the open chat |
| `outlook_auth` | 7924 | per-session | legacy, not emitted by current server | _handleOutlookAuth |
| `ibs_auth` | 7927 | per-session | legacy, not emitted by current server | _handleIBSAuth |
| `ibs_auth_result` | 7930 | per-session | legacy, not emitted by current server | _handleIBSAuthResult |
| `outlook_auth_result` | 7933 | per-session | legacy, not emitted by current server | _handleOutlookAuthResult |
| `private_integration_auth_result` | 7936 | app-wide | **no sid** | _handlePrivateIntegrationAuthStartResult |
| `browser_session_open` | 7939 | per-session | sid optional | _handleBrowserSessionOpen |
| `browser_session_state` | 7942 | app-wide | sid | _handleBrowserSessionState |
| `browser_profiles` | 7945 | app-wide | **no sid** | writes _browserProfileRequests |
| `browser_frame` | 7961 | app-wide | **no sid** | writes _browserFrameController |
| `browser_clipboard` | 7962 | app-wide | **no sid** | writes _browserFrameController |
| `browser_focus` | 7963 | app-wide | **no sid** | writes _browserFrameController |
| `browser_prompt` | 7964 | app-wide | **no sid** | writes _browserFrameController |
| `browser_prompt_closed` | 7965 | app-wide | **no sid** | writes _browserFrameController |
| `browser_tabs` | 7966 | app-wide | **no sid** | writes _browserFrameController |
| `browser_session_error` | 7967 | app-wide | **no sid** | writes _browserFrameController |
| `browser_runtime_install_progress` | 7968 | app-wide | **no sid** | writes _browserFrameController |
| `tool_summary` | 7978 | per-session | sid | _handleToolSummary |
| `session_init` | 7981 | per-session | sid | _handleSessionInit |
| `supported_models` | 7984 | per-session | sid | _handleSupportedModels |
| `mcp_status` | 7987 | per-session | sid optional; **missing** on reply to `mcp_status` request (index.ts:9446) | _handleMcpStatus |
| `mcp_login_started` | 7990 | per-session | sid optional | _handleMcpLoginStarted |
| `mcp_login_result` | 7993 | per-session | sid optional | _handleMcpLoginResult |
| `elicitation_url` | 7996 | per-session | sid | _handleElicitationUrl |
| `monitor_started` | 7999 | per-session | sid | _handleMonitorStarted |
| `monitor_output` | 8002 | per-session | sid | _handleMonitorOutput |
| `files_persisted` | 8005 | app-wide | sid |  |
| `auth_status` | 8008 | per-session | sid | _handleAuthStatus |
| `rewind_result` | 8011 | per-session | **no sid** | _handleRewindResult |
| `rewind_conversation_result` | 8014 | per-session | sid | _handleRewindConversationResult |
| `branch_result` | 8017 | per-session | **no sid** | _handleBranchResult |
| `user_message_uuid` | 8020 | per-session | sid | _handleUserMessageUuid |
| `question_answered` | 8023 | per-session | sid optional |  |

## 3. Places that assume a single open session

### 3.1 Routing and transcript view
- Filter: CP:5780-5935 (`isForActiveSession`, `fromInactiveServer`, drop branch), `lib/models/session_message_routing.dart:1`.
- Deferred-delivery ack and shared dedupe sets: CP:5907, 5928, 5933, 8181-8220, fields CP:890-893.
- `_cacheDurableLiveEvent` falls back to the open chat's server for a missing serverId CP:8132.
- Transcript view follows one session per server: `_transcriptViewSessionFor` CP:15946, `_watchTranscriptViews` CP:15953, `notifyListeners` override CP:2627.
- `_activeTranscriptKey` CP:18834, `_verifyVisibleTranscript` CP:18846, `_visibleTranscript.record` CP:5937.
- `isStaleTranscriptRevision(_messages, msg)` CP:5976 compares to the open chat.
- Handlers that drop or filter non-active payloads: `_handleSessionSettings` CP:13197, `_handleHtmlPlanList` CP:11807, `_handleActiveSubagents` CP:12153, `_handleResult` CP:12043, `_handleSessionHistory` CP:14152/14231/14267/15048/15630, `_handleSessionCreated` CP:14037-14067, `_handleSessionList` CP:16234, `_handleFileMessage` CP:21399, `_handleRewindConversationResult` CP:13668-13690, `_handleAbortAck` CP:16960-16964, `_handleBackendAuthRequired` CP:17829, `_handleSessionMemoryError` CP:18558, `_applyRateLimitEvent` CP:12005-12013.
- Inline cases reading `_activeSessionId`: `speak` CP:6423, `session_state_changed` CP:6927 (defaults a missing sid to the open one), `cwd_changed` CP:6973, `prompt_failed` CP:7143, `status` CP:7270-7296 (applies to the open chat with no sid check), `status_sync` CP:7446-7538, `error` CP:7570-7574, `context_cleared` CP:7707.

### 3.2 Opening a chat
- `resumeSession` CP:18713-18832: resets every open-chat field, **sets `_connMgr.activeServerId`** CP:18811, sends `resume_session` and `get_status_sync`.
- `_connMgr.activeServerId =` also at CP:17538-17540 (`createNewSession`), CP:18874 (`resumeSessionFromNotification`), CP:19863 (`resumeSdkSession`).
- `_sendResumeWithCache` CP:4267 (aborts if the open session changed, CP:4278); `_syncStateToServer` CP:4172 re-resumes only the open session on reconnect (CP:4223-4237); `_resumeActiveSessionAfterSuspend` CP:2725.
- `_setupListeners` CP:4138 (pairing change for the open chat's server).
- Callers of `resumeSession`/`createNewSession`/`resumeSdkSession` outside CP: `lib/main.dart:318` (deep link), `:373`, `:384-386` (startup), `:452` and `:590` (`resumeSessionFromNotification` from a notification tap and a download notification), `lib/screens/sessions_screen.dart:473-510`, `lib/screens/tasks/task_actions.dart:286,294`, `lib/screens/boards/board_actions.dart:177`, `lib/screens/computers/computers_screen.dart:148`, `lib/widgets/xr_host.dart:331` (`openXrSession`), `lib/widgets/xr_side_chat.dart:459` (`openSessionInAppWindow`).
- `session_forked` CP:7920 and `_handleSessionCreated` switch the open chat.

### 3.3 Viewing state and notifications
- `setViewingSession` CP:1402, `clearViewingSession` CP:1435, single `_viewingSessionId`/`_viewingServerId`/`_viewingOwner` CP:725-728.
- `_isViewingSession` CP:1543, used to suppress notifications at CP:1675 (`_markSessionIdle`) and CP:2599.
- `_shouldDisplayForegroundPushNotification` CP:1776 (uses open chat's server CP:1779).
- `NotificationTranscriptFocus` CP:176, `_notificationTranscriptFocus` CP:686, `notificationTranscriptFocus` getter CP:2254-2262, `resumeSessionFromNotification` CP:18866.
- HS calls: `setViewingSession` HS:619, HS:656, HS:1304; `clearViewingSession` HS:672.

### 3.4 Sending
- `_sessionWs` CP:532 and `_sendToActiveSessionServer` CP:540 (open chat's server); `_ws` CP:531 and `_connMgr.send` (active server, 28 call sites).
- Sends with no `sessionId`, which the server applies to the connection's `activeSession`: `setEffort` CP:20471, `setThinking` CP:20543, `setPermissionMode` CP:13536, `setCodexFastMode` CP:20480, `setClaudeAutoCompactEnabled` CP:20490, `setClaudeAutoCompactWindowOverride` CP:20509, `setCodexCollaborationMode` CP:18449, `requestCodexCollaborationModes` CP:18177, `setTtsEnabled` CP:20456, `interruptQuery` CP:13894, `requestMcpStatus`/`reconnectMcpServer`/`toggleMcpServer`/`rewindToMessage` CP:13596-13608, `signInMcpServer` CP:13434, `retractQueuedMessage` CP:16534, `backgroundTask` CP:20910, `stopTask` CP:20922-20924, `requestActiveSkills` CP:18137, usage requests CP:18399-18428.
- `setModel` CP:13525 sends `sessionId: _activeSessionId`; `_sendSessionSetting` CP:20636 sends a given sessionId.
- `sendPrompt` CP:16262: reads open-chat composer, settings and `_activeSessionId` (CP:16273-16317), moves attachments CP:16271-16342, hands failures back only if still open CP:16419-16424, `_handBackToComposer` CP:16489.
- Session-scoped calls that take the session from `_activeSessionId`: `abortQuery` CP:16768, `answerQuestion` CP:17007, secure input CP:17045-17166, `submitAuthCode` CP:16988, `requestFullOutput` CP:11361, `loadMoreHistory` CP:18906, `retryHistoryRefresh` CP:19007, `_requestHistoryRefresh` CP:18985, `rewindConversation` CP:13623, `branchFromMessage` CP:13657, `compactCodexThread` CP:20354, `_sendCodexSlashCommand` CP:13998, `toggleRawMode` CP:5351, `refreshHtmlPlans` and plan ops CP:17286-17438, secret inventory ops CP:17183-17274, browser requests CP:8318-8430 and CP:10255-10396, memory file ops CP:10087-10139, `_sendCodexGoalRequest` CP:18240, `_sendSessionMemoryRequest` CP:18579, `requestSessionMemoryRollover` CP:18671, `consumeCodexReset`/`_sendCodexReset` CP:18326-18378, `_uploadFromPath` CP:16692, `downloadFileManagerFile` CP:19226.

### 3.5 Outbox and durable commands
- `_sendDurableCommand` CP:4359: keyed by `serverId:sessionId` (CP:4367), fine for many chats.
- `_restoreOutgoingBubbles` CP:4312: re-inserts queued bubbles only for the open chat (CP:4316-4317).
- `_drainOutgoingQueue` CP:4477: updates the open chat's `_isProcessing` only when `payload.sessionId == _activeSessionId` (CP:4600-4602).
- `activeDeliveryProblems` CP:798-815 filters to the open chat or `_draftConversationId`.
- `_markReceived` CP:4403, `_failOutgoing` CP:4415 scan `_messages` only.

### 3.6 Per-open-session persistence keys
`_persistDismissedTasks`/`_loadDismissedTasks` CP:20651-20690, dismissed workflows/subagents CP:2346-2395, `_savePrepends`/`_loadPrepends`/`_clearPrepends` CP:20860-20895, `_composerAttachmentsChanged` CP:1840, `_restoreComposerAttachments` CP:1871, `saveDraft`/`getDraft` CP:1810-1826.

### 3.7 Device singletons
Mic and speech CP:760-763, 22368-22409; TTS engines and replay CP:564-577, 21289-21321; `codexRealtime` CP:553.

### 3.8 Server side (`server/src/index.ts`)
- Per connection: `activeSession`/`activeSessionId` index.ts:4712-4713, external native transcript watcher index.ts:4744-4746 (one per connection, `startExternalNativeWatcher` 4884, stopped or restarted on every resume 6109-6113), pending TTS settings 4724-4727.
- `resume_session` (5872), `prompt` (6225, sets `activeSession` at 6284-6356), `new_session` (5834), `fork_session` (10000), `branch_from_message` (9900) move the connection's `activeSession`. Over the relay one peer is one virtual socket, so every window on a phone shares one `activeSession`.
- Requests answered only for `activeSession` (no `sessionId` read): `set_server_settings` 5725, `codex_collaboration_modes` 5784, `set_codex_collaboration_mode` 5812, `retract_queued_prompt` 5824, `interrupt` 8266, `set_tts` 8702, `set_tts_engine` 8712, `request_tts_audio` 8728, `set_codex_fast_mode` 8770, `set_claude_auto_compact` 8779, `set_claude_auto_compact_window` 8788, `stop_task` 8895, `background_task` 8904, `stop_monitor` 8918, `skills_list` 8974, `skills_save` 9226, `skills_delete` 9253, `mcp_status` 9443, `get_context_usage` 9455, `consume_codex_reset` 9568, `get_claude_usage` 9591, `get_gemini_usage` 9615, `get_codex_status` 9638, `mcp_reconnect` 9691, `mcp_login` 9703, `mcp_toggle` 9717, `rewind` 9730.
- Already accept `sessionId`: `set_model` 8927, `set_effort` 8754, `set_thinking` 8819, `set_permission_mode` 8958 (via `settingsTarget` index.ts:4719), `set_disallowed_tools` 8833, `set_additional_directories` 8850, `set_system_prompt` 8871, `abort` 8179, `answer` 6668, `secure_input_response` 8274, `clear_context` 7742, `compact_context` 7790, `codex_rollback_thread` 7822, `rewind_conversation` 9756, `get_sdk_event_history` 9670, `codex_goal_*` 8995, `codex_slash_command` 9115, `side_prompt` 8157.
- `side_prompt` runs through `runSessionReport` index.ts:2688: text only. No attachments, priority/injection choice, `clientMessageId`, slash-command handling or per-prompt settings, and it is subject to `assertSessionAutomationAllowed`.
- Pending approvals and secure input are replayed to a socket only on `setWebSocket` (claude-session.ts:2904, `replayPendingInteractions` 2966), which runs on `resume_session`/`prompt`. Questions and secure-input requests are also stored as transcript rows (session-store.ts:779), so a transcript-view window sees them.

## 4. What the chat screen reads from ChatProvider

160 distinct ChatProvider members are read in HS. Below, **S** marks members that must come from the per-session controller. The rest stay on ChatProvider.

### 4.1 Header and chips (HS:1771-1860, `_sessionDetails` HS:1886, `_buildModelChip` HS:2273, `_buildEffortChip` HS:2304, pickers HS:2080, 2348, 2389)
S: `activeSessionId`, `activeSessionServerId`, `activeSessionTitle`, `activeSessionBackend` (also themes the whole screen, HS:332), `activeSessionIsClaude`, `activeSessionCwd`, `activeSessionStatus`, `activeSessionOffline`, `isPendingNewSession`, `isLoadingNewSessionModels`, `sessionModel`, `supportedModels`, `setModel`, `effort`, `selectedModelEffortLevels`, `setEffort`, `thinking`, `setThinking`, `permissionMode`, `setPermissionMode`, `codexFastMode`, `setCodexFastMode`, `codexCollaborationMode`, `codexCollaborationModes`, `requestCodexCollaborationModes`, `setCodexCollaborationMode`, `claudeAutoCompactEnabled`, `claudeAutoCompactWindowOverride`, `claudeAutoCompactWindowEffective`, `setClaudeAutoCompactEnabled`, `setClaudeAutoCompactWindowOverride`, `lastUsage`, `contextUsage`, `getAdditionalDirectories`, `rawMode`, `toggleRawMode`, `makeSessionPermanent`.
App-wide: `activeServerId`, `serverConfigs`, `connMgr`, `sessions`, `sessionProjects`, `isNotifEnabled`, `toggleSessionNotifications`, `supportsAdditionalDirectories`, `activeServerSupportsCodexGoals`, `activeServerSupportsSessionMemory`, `serverSupportsBrowserStart`, `defaultCwd`, `ttsEnabled`, `setTtsEnabled`.

### 4.2 Transcript (`ChatView` HS:1593-1712)
`ChatView` (`lib/widgets/chat_view.dart`) already takes everything as constructor arguments. HS passes:
S: `filteredMessages`, `messages`, `isProcessing`, `activeSessionWaitingOnAgent`, `currentPromptStartedAt`, `isCompacting`, `isLoadingHistory`, `isLoadingMore`, `hasMoreHistory`, `olderHistoryCount`, `historyWindowRevision`, `notificationTranscriptFocus`, `clearNotificationTranscriptFocus`, `todos`, `subagentTasks`, `workflowTasks`, `rawItems`, `answerQuestion`, `submitSecureInput`, `submitStoredSecureInput`, `cancelSecureInput`, `loadMoreHistory`, `stopTask`, `canBackgroundClaudeTasks`, `backgroundTask`, `dismissTasks`, `rewindConversation`, `branchFromMessage`, `retractQueuedMessage`, `discardOutgoing`, `retryAfterConnectionFailure`.
App-wide: `condensedToolUsage`, `secretInventory`, `replaySpeak`, `reportAiResponse`, `reportError`.
Cards inside the transcript reach ChatProvider through `context.read` themselves. Session-scoped ones: `requestFullOutput` (`lib/widgets/tool_output_block.dart:872`, reads `_activeSessionId` CP:11362), `submitAuthCode` (`lib/widgets/claude_auth_card.dart:30`), `answerComputerAccess` (`lib/widgets/computer_access_card.dart:38`), `lib/widgets/active_tasks_pane.dart:284`. App-wide ones: `lib/widgets/file_card.dart:163` (downloads), `lib/widgets/speak_card.dart:28`, `lib/widgets/memory_card.dart:63,84`, `lib/widgets/backend_auth_card.dart:29`, `lib/widgets/inline_chat_images.dart:138,178`.

### 4.3 Banners and panels (HS:1712-1770, 3239-3385, panels HS:394-500)
S: `isRetrying`, `backendAuthRecoveryMessage`, `activeHookName`, `historyRefreshError`, `isRefreshingHistory`, `retryHistoryRefresh`, `conversationRewindStatus`, `dismissConversationRewindNotice`, `activeBrowserSessions`, `activePaneTasks`, `backgroundTasks`, panel keys `activeSessionServerId`+`activeSessionId` (HS:399-450).
App-wide but filtered for the chat: `fiveHourRateLimit`, `weeklyRateLimit`, `scheduledTasks`, `requestScheduledTasks` (HS:1090, 1523).
Device: `ttsPlaybackState`, `pauseReplaySpeak`, `resumeReplaySpeak`, `restartReplaySpeak`, `seekReplaySpeak`, `closeReplaySpeak`, `elevenLabsSpeechRate`, `setElevenLabsSpeechRate`, `ttsEngineMode` (HS:1549-1567).

### 4.4 Composer (`_buildInputBar` HS:3506, attachments HS:1111, slash picker HS:729-776, voice HS:685-728, send HS:779)
S: `getDraft`, `saveDraft`, `sendPrompt`, `hasAttachment`, `pendingFileAttachments`, `pendingSecretAttachments`, `removeFileAttachment`, `removeSecretAttachment`, `pickFiles`, `attachFilePaths`, `queueSecureAttachment`, `promptSuggestions`, `clearPromptSuggestions`, `slashCommands` (mixes server skills with session commands/agents), `requestActiveSkills`, `abortQuery`, `isProcessing`.
Device: `isListening`, `pushToTalk`, `speech`, `asrModelManager`, `startListening`, `stopListening`, `toggleListening`. App-wide: `showError`.
Widget state that must become per window: HS:369-392 (text controller, slash picker, PTT, follow-latest, drag-over, find, panel preferences).

### 4.5 Dialogs and sheets
- Secure input HS:928 (S: `queueSecureAttachment`; app-wide `secretInventory`). Secret manager HS:1081 (`lib/widgets/secret_manager_sheet.dart`, `attachStoredSecret` is S).
- Realtime call HS:1071 (`codexRealtime`, one call app-wide).
- Session scheduled tasks HS:1090, HTML plan manager HS:1102 (`lib/widgets/html_plan_manager_sheet.dart`; `refreshHtmlPlans`/`renameHtmlPlan`/`deleteHtmlPlan` are S).
- Session details HS:1861, session actions HS:2111 (project files HS:2233, instructions HS:2245, terminal HS:2258 use `activeSessionCwd`).
- Context dialog HS:2470: S `contextUsage`, `lastUsage`; account-level `requestClaudeUsage`, `requestGeminiUsage`, `requestCodexStatus`, `codexStatus`, `consumeCodexReset`.
- Codex goal sheet (`lib/widgets/codex_goal_manager_sheet.dart`, S via `activeCodexGoal*`), session memory screen (`lib/screens/session_memory_screen.dart`, S via `activeSessionMemory*`), extra folders (`lib/widgets/extra_folders_dialog.dart`, keyed).
- Voice pickers HS:2963-3237: app-wide TTS settings.

### 4.6 XR today
`lib/widgets/xr_host.dart:114` (board window uses `activeSessionId`), `:254` (marks the open row), `:331` `openXrSession`; `lib/widgets/xr_side_chat.dart` uses only the side-chat API CP:15989-16160 plus `resumeSession` at :459.

## 5. Recommendation

### 5.1 The split
**`SessionController`** (one per `(serverId, sessionId)`, plus one for a draft chat keyed by `clientConversationId`), a `ChangeNotifier`:
- Everything in 1.1-1.8 and 1.11, plus the open-chat reads in 1.10 and 1.12: identity, `_messages` and stream maps, reconciler, history window and transcript-view throttle, run status, settings, usage/context, todos and tasks, composer (text draft, attachments, prepends, pending injected IDs, upload in flight), plans list, rewind notice, notification focus target.
- The handlers that write them: `_handleTextMessage` through `_handleSessionHistory` (CP:10722-15830), `_handleResult`, task handlers CP:12292-13128, settings CP:13129-13377, rewind/branch CP:13501-13790.
- Session-scoped commands, each sending its own `sessionId` to its own server (no `_ws`, no `_connMgr.send`, no `_sessionWs`).
- Per-session persistence keys from 3.6.

**ChatProvider keeps**: servers, connections, `ConnectionManager`, capabilities, session list and rows, `_sessionLiveState`, `_runningSessionNotifications`, archives, scheduled tasks, boards, devices, computer links, app-wide access cards, file downloads, outbox (`_pendingPromptDispatches`, `_outgoingQueue`), transcript cache, view syncs, model catalogs, skills, secret inventory, rate-limit store, TTS/ASR/realtime engines, settings, subscription. Plus a **controller registry** with ref counts (what `sideChat`/`releaseSideChat` does today) and the **router**.

**Router** (replaces CP:5780-5935): app-wide types run as today. A per-session type goes to `registry[(serverId, sessionId)]`. If no controller holds it, run the notification-only path. Types without a sessionId go by correlation: `messageId` (outbox and pending bubbles), `requestId`/`questionId` (cards), `uploadId`, `commandId`. The rest go to the controller that sent the last request of that kind until the server adds the field.

**Device singletons** get an owner: one mic owner (the focused window), TTS speaks for any controller but one playback at a time, one realtime call.

### 5.2 Order, each step shippable
1. **Server first, behind a capability bump** (say `sidePrompt` 3 or a new `multiSession` capability): add `sessionId` to `usage_restore`, `codex_collaboration_modes`/`_changed`, `rewind_result`, `branch_result`, `mcp_*` replies, codex-session.ts:4067 `permission_mode_changed`, and session-related `error`s. Resolve every request in 3.8's "only for activeSession" list through `settingsTarget(msg.sessionId)`. Add a prompt path that targets `msg.sessionId` and attaches the socket (replays pending interactions) **without moving the connection's `activeSession`**: either `prompt` with a flag, or extend `side_prompt` to the full prompt payload. Without this, two chats on one phone fight over one `activeSession`.
2. **Extract `SessionController` with one instance.** ChatProvider holds `_open` and forwards every getter and method HS uses. Move fields in this order, one PR each: (a) run status and settings, (b) todos/tasks and usage, (c) composer, (d) transcript, streams and `_handleSessionHistory`. No behavior change; existing tests keep passing.
3. **Registry and router.** `resumeSession` becomes "get or create controller, make it the app window's chat". Stop resetting fields in `resumeSession`; a controller is built fresh. Stop setting `_connMgr.activeServerId` from it.
4. **Transcript view per controller.** Generalize `ViewSync.watchTranscript`/`watchSideTranscripts` into one set of watched sessions. The open chat stops being special. Live stream events go to every live controller, not only the open one.
5. **Screen takes a controller.** Split HS into a `ChatScreen(controller)` that reads S members from the controller and app-wide ones from ChatProvider. Cards in 4.2 that `context.read<ChatProvider>()` for session work read the controller from an `InheritedWidget`. HS widget state (4.4 last line) is per screen instance already.
6. **XR switches over.** `XrSideChat` becomes `ChatScreen` with its own controller. Delete `SessionChat` and the side-chat API CP:15989-16160 once parity holds.
7. **Viewing set.** Replace `_viewingSessionId` with a set of visible `(server, session)` pairs for notification suppression and read marks (3.3). Notification taps focus an existing window if one shows that chat.
8. Desktop pop-out windows and mobile reuse steps 5-7.

### 5.3 Riskiest parts
- **`_handleSessionHistory` CP:14139-15690.** 1,550 lines reconciling history, view pages, cache snapshots, pending prompts, streams and injected messages against one `_messages`. Move it intact in step 2d; do not rewrite it in the same change.
- **Shared dedupe and deferred acks** (CP:890-893, 8181). A dropped event is acked and marked applied in a global set. If a controller later opens for that session, a replay of the same delivery is skipped. Per-controller sets plus "no controller: ack only, do not mark applied" is the likely fix; verify against `isStaleTranscriptRevision`.
- **Server `activeSession` per socket**, and over the relay per phone. Any command left on the activeSession-only list will act on whichever chat sent the last `prompt`/`resume_session`. Step 1 removes this.
- **`resume_session` side effects on the server**: it restarts the per-connection external native watcher (index.ts:4744-4746, 6109-6113), sends `usage_restore`, replays interactions. Several windows resuming in turn will move the watcher each time. It needs to become per session, or keyed by the set of watched sessions.
- **`_connMgr.activeServerId` mutation** (CP:17538, 18811, 18874, 19863) changes the target of every `_ws`/`_connMgr.send` call app-wide. Remove the session-scoped uses before two chats can sit on different computers.
- **Outbox bubbles** only restore into the open chat (CP:4312) and `_markReceived`/`_failOutgoing` scan only `_messages`. Route through the registry by `payload.sessionId`.
- **`notifyListeners` override** CP:2627 drives transcript-view moves and injected-bubble ordering. With controllers it splits into two notifiers. Each ChatProvider notify rebuilds every chat window today, so moving to per-controller notifiers also cuts rebuild cost in XR.
- **Unscoped `error`s** have no owner until the server adds sessionIds. Decide where they show.
- **Draft chats** (`_draftConversationId`, `clientConversationId`) need a controller identity that turns into a session ID on `session_created`, including `replacesSessionId` (CP:5911, 14048) and `_remapSessionIdentity` CP:14092.
