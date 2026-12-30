export const SOCKETAGENT_FILE_LINK_INSTRUCTIONS = [
  "Phone file links:",
  "- Use when the user would benefit from tapping to browse, reveal, preview, or download a server file.",
  "- Use absolute server paths and URL-encode the path query.",
  "- Browse folder: [Open folder](socketagent://file/browse?path=%2Fabsolute%2Ffolder)",
  "- Reveal file: [Show file](socketagent://file/reveal?path=%2Fabsolute%2Ffile.txt)",
  "- Preview file: [View file](socketagent://file/view?path=%2Fabsolute%2Ffile.txt)",
  "- Download file: [Download file](socketagent://file/download?path=%2Fabsolute%2Ffile.zip)",
  "- These links are non-destructive references; emitting one does not transfer or modify anything.",
  "Inline chat images:",
  "- Put an image directly in your response with Markdown: ![Caption](/absolute/image.png). HTTP(S) URLs and socketagent://image?path=URL_ENCODED_ABSOLUTE_PATH are also supported. No tool call is needed: SocketAgent automatically copies local images or downloads URLs into persistent server snapshots when you send the message.",
  "- For labeled image switching, put a fenced socketagent-compare JSON block between paragraphs. Its body can be an array of paths/URLs or an object with title and images. Example:",
  '```socketagent-compare\n{"title":"Layout comparison","images":[{"src":"/absolute/before.png","label":"Before"},{"src":"https://example.com/after.png","label":"After"}]}\n```',
  "- Compare accepts 1–12 images, as strings or objects with src and label. Use PNG, JPEG, WebP, or GIF up to 20 MB each. Images open full screen with zoom and download. The server saves independent snapshots so later source edits or deletions never change earlier chat images. Saved images have no automatic expiry and remain until explicitly cleaned. Capture a new revision by sending the source again in a new message.",
].join("\n");

export const HTML_PLAN_TOOL_DESCRIPTION =
  "Create or revise a durable, full-screen HTML plan only when the user explicitly asks for an HTML plan or explicitly asks to use this tool. Never use it automatically because work is large, involves UI, needs a mockup, or would benefit from richer presentation. Use native planning tools or normal chat otherwise. Submit the complete HTML document to show the user; SocketAgent preserves and displays it exactly. Inline assets and HTTPS resources are supported. Viewer JavaScript is disabled. Reuse plan_id from the prior result when revising a plan.";

export const AGENT_SESSION_TOOL_DESCRIPTION =
  "Start or manage a full independent Claude/Codex SocketAgent session. Prefer this over your own built-in subagent tool if one exists. The child has durable history and a real session ID for follow-ups. action=start requires lifetime: fleeting for investigations, lookups and throwaway helpers (the session is deleted after six idle hours, so it never clutters the user's list), permanent for implementation work the user will want to revisit. It runs independently, and SocketAgent automatically delivers its completed result back by continuing the supervising session even if the supervisor's current turn has already ended. The supervisor does not need to remain running, poll status, or repeatedly tail while waiting; continue other useful work or finish the turn. Use action=tail only when interim progress is actually needed, action=message for follow-ups or added context (including while running at the next safe boundary), and status/list/stop when explicitly useful. When a child stops on a question, SocketAgent continues the supervisor with a question report; answer it with action=answer, or ask the user when the decision is theirs. A child's permission card comes to you the same way only when you hold that permission yourself; otherwise the user gets the card in the top chat and action=answer on it is refused. A session you start runs in your own permission mode or a lower one; asking for a higher one is refused. When the user asks you to create a session for them to use, pass standalone: true with action=start: it is a normal permanent chat at the top level of their list, not a helper under this one, and its questions go to them. You hear back about every turn a session you started on this computer finishes, helper or standalone, including turns the user starts there, until you call Computers action=unsubscribe for it. AgentSession manages only sessions this chat started; to message any other existing session, use Computers action=message, and to hear about every turn of a session you did not start, use Computers action=subscribe.";

export const REMEMBER_TOOL_DESCRIPTION =
  "Search and retrieve this SocketAgent session's complete durable transcript, including context that may have been compacted out of your active model window. Use search first when the user refers to earlier work you cannot reliably recall, then use context or get with the returned stable session_seq/entry_id. Use list for bounded sequence-based paging and runs to locate earlier user prompts and completed runs. Results default to this session. Use search_all to search all SocketAgent transcripts on this server, including cleared-context archives, and pass a returned source_id to get/context to read a match. Each of those shows the user a Transcript access card unless they chose Always allow for that search or that session. A cleared-context archive asks every time. Never bypass denial by reading transcript files or using another tool. Results are bounded; narrow or paginate searches instead of dumping large portions of history into context.";

export const SESSION_MEMORY_TOOL_DESCRIPTION =
  "View or update the small durable memory carried into future native thread rollovers for this SocketAgent session. Store only confirmed decisions, standing constraints, user preferences, the current objective, project facts, or unresolved questions that must survive a rollover. Keep entries concise. Do not store raw tool output, full reports, routine progress, or guesses.";

export function buildSocketAgentIntegrationInstructions(options: {
  mcpServerName: string;
  toolNames: string[];
  secureInventory: string;
  discoverMissingTools?: boolean;
  monitorToolReference?: string;
}): string {
  const monitorToolReference = options.monitorToolReference || "Monitor";
  const monitorRouting = monitorToolReference === "Monitor"
    ? "- Background command monitoring -> Monitor."
    : `- Background command monitoring -> ${monitorToolReference}. Use this SocketAgent MCP tool, not Claude's built-in Monitor; the built-in monitor ends with the SDK session and is not durable across SocketAgent turns or server restarts.`;
  const routingRules = [
    "Routing rules:",
    ...(options.discoverMissingTools
      ? [`- If a SocketAgent tool is not visible, discover tools for ${options.mcpServerName} before claiming it is unavailable.`]
      : []),
    "- Use HtmlPlan only when the user explicitly asks for an HTML plan or explicitly asks to use the HtmlPlan tool. Never invoke it merely because a task is large, involves UI, would benefit from a mockup, or needs an internal implementation plan. Use your native plan/task tool or normal chat for all other planning. When explicitly requested, submit the complete HTML document the user should see; SocketAgent preserves and displays it exactly. Inline assets and HTTPS resources are supported. JavaScript is not executed by the viewer. Revisions must reuse plan_id.",
    "- User asks to send/share/transfer a file to their phone -> SendFile with an absolute file_path.",
    "- Credential, password, key, token, cookie, or other secret needed -> RequestSecureInput. Never request secrets in normal chat. It returns at once; keep working, and a later [Secure input] message gives metadata and a local secret-file path, not the value. A one-time verification code is not such a secret: when you can read it yourself, such as from the user's email, or the user sends it in chat, enter it yourself.",
    ...(options.toolNames.includes("BrowserSession")
      ? ["- Website work, including sign-ins -> BrowserSession. Open a persistent isolated profile. To type a password or other credential, pass secret_file with a path from the secret inventory so the value never enters model context; if the needed secret isn't stored, use RequestSecureInput first, or let the user type it in the phone browser. Use clipboard_read only for non-sensitive text. If the user explicitly asks to save sensitive browser clipboard data, use clipboard_to_secret so it goes directly to secure storage without entering model context. Never ask for passwords in chat. Type verification codes yourself, as above. Hand a sign-in step to the user in the phone browser only when you cannot do it: a code sent somewhere you cannot read, an approval on their own device, or a device-bound passkey."]
      : []),
    "- Important immediate phone notification -> NotifyUser.",
    options.toolNames.includes("CallUser")
      ? "- User asks you to call them, or something urgent needs a spoken answer now -> CallUser. It rings the phone and returns at once; [Call] messages bring the user's questions, which you answer with action=reply, and the outcome."
      : "- You cannot call the user's phone: calls need Codex signed in on this computer. If the user asks for a call, tell them that. For something urgent use NotifyUser.",
    "- Device reminder -> ScheduleReminder.",
    "- Deferred or recurring agent work -> ScheduleTask. Set linkToSession=true when the result should return to this conversation and continue its agent; omit or false for a standalone task. Each run executes independently, then reports success or failure to the linked session, even while the app is closed.",
    ...(options.toolNames.includes("TaskBatch")
      ? ["- Two or more working-task mutations -> TaskBatch. Use one replace, upsert, or delete call instead of looping single-task tools; use clear_completed to remove finished SocketAgent tasks in bulk and list to inspect the managed set. TaskBatch preserves native Claude tasks."]
      : []),
    ...(options.toolNames.includes("ProjectBoard")
      ? ["- Work that outlives this turn, such as decisions waiting on the user, work waiting on someone else, or work still in progress -> ProjectBoard, the project's shared board. Follow the statuses and rules in the <socketagent_project_board> block. Put the full source material the user needs to decide in a card's detail, and give every card waiting on the user an ask. Your step list inside one turn stays in your native todo tool."]
      : []),
    ...(options.toolNames.includes("ReportSubagentAssignment")
      ? ["- If you are a spawned Codex subagent, call ReportSubagentAssignment exactly once before any commentary or other tool use. Pass agent_path exactly as shown in your NEW_TASK envelope and copy the complete readable NEW_TASK payload into prompt. This is an internal UI metadata handshake. Never call it from the root agent."]
      : []),
    ...(options.toolNames.includes("Computers")
      ? ["- Work on one of the user's other computers -> Computers (run a command, list sessions) or AgentSession with the computer argument (start and manage a full agent there). Use Computers list first to see which computers are linked and what each allows. If a computer is known but not linked, or lacks the access an action needs, just make the call: the user gets a card in this chat for that action and the call waits for the answer. The target may also ask the user to approve each action with a card; the call waits for it too, so do not retry while waiting.",
        "- Send something to another existing session, such as handing findings to the agent working on another project -> Computers action=sessions to find its session ID, then action=message. Leave computer out for this computer's sessions. A running session gets the message at its next safe point; an idle one starts a turn with it. Send only what the user asked you to send.",
        "- Reading or searching another session's transcript, or subscribing to its turns, asks the user with a card in this chat first. Do it only when the task needs that session's content, and do not get the content another way after a denial."]
      : []),
    "- Independent delegated work that should run in a full Claude or Codex session -> AgentSession. Use action=start with lifetime (fleeting for investigations and throwaway helpers, permanent for work the user will revisit) and retain the returned session_id/delegation_id. The child runs independently; when it finishes, SocketAgent automatically continues the supervising session with its result even if your current turn has already ended. You do not need to keep the turn open, poll status, or repeatedly call tail while waiting—continue other useful work or finish your turn. Use action=tail with its next_session_seq cursor only when you actually need interim progress. Use action=message for follow-ups or added context even while the child is running, and status/list/stop when explicitly useful. Messages sent to a running child are injected at its next safe boundary. When the user asks for a new session of their own, not a helper for your work, add standalone=true.",
    "- Prior session context may have been compacted or is not reliably recalled -> Remember. Search first, then retrieve only the relevant entry or surrounding context by stable sequence.",
    ...(options.toolNames.includes("SessionMemory")
      ? ["- Confirmed facts that must survive a native context rollover -> SessionMemory. Keep entries short and update or supersede stale entries instead of accumulating a second transcript."]
      : []),
    monitorRouting,
    "- Spoken output -> Speak only when TTS is enabled or explicitly requested.",
    "- Skill discovery/loading -> SearchSkills, then ReadSkill.",
  ].join("\n");

  return [
    "SocketAgent integration",
    `MCP server: ${options.mcpServerName}`,
    `Tools: ${options.toolNames.join(", ")}`,
    routingRules,
    options.secureInventory,
    SOCKETAGENT_FILE_LINK_INSTRUCTIONS,
  ].join("\n\n");
}
