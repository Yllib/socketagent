# Resumable session teleport

Teleport v2 sends the bundle from the source server through the relay to the
destination server. The app authorizes both ends, then polls for progress. It
never downloads or uploads the bundle. Transfers between folders or backends on
one server use the same durable job without a relay connection.

Both servers must advertise `sessionTransfer.version >= 2`. Remote transfers
require the same configured relay and active relay access. Deploy the relay's
`POST /api/session-transfer` and `/session-transfer` WebSocket endpoint before
rolling out the app. Older export/import endpoints remain for older apps; the
new app does not silently fall back to phone-mediated transfer.

## Authorization and transport

The app supplies the public keys from its paired server identities. The relay
issues separate source and destination tickets for a job after checking the
subscriber's access to both pairings. Tickets last seven days; retrying renews
them without deleting partial data. Servers receive these scoped tickets, not
the subscriber token.

Each server opens an outbound WebSocket to its configured relay. Frames contain
a length-prefixed JSON header and optional binary chunk, all encrypted with NaCl
box using the two server identities. The authenticated header includes the job
ID. The relay forwards opaque binary frames with bounded buffering and cannot
decrypt the session. It can see connection metadata, ciphertext sizes and timing.

The source freezes a gzip bundle and SHA-256 digest. The receiver requests four
512 KiB chunks at a time. Each chunk has an authenticated offset and SHA-256;
the receiver writes and fsyncs it, then durably records its new offset. After a
restart it truncates unacknowledged bytes and requests the saved offset. The
full bundle checksum is verified before import. Network disconnects reconnect
with exponential backoff, capped at 30 seconds.

## Commit and recovery

Jobs and bundles live in the server data directory under `transfer-jobs/<uuid>`.
Job files use mode 0600 and atomic replacement with fsync. They include scoped
relay credentials and must not be returned through the public status API.
Partial bundles survive failed imports and restarts.

The import has a stable transfer ID, a persisted write intent and transfer
lineage. Repeated imports return the existing session, including after its
provider-native ID changes. The receiver saves the import result before sending
a receipt. A lost receipt is replayed after reconnecting.

Only the source finalizes a move. It archives the original after the destination
commits. If the original changed or started running during transfer, it stays
available and the completed job reports that it was kept. An archive failure
also keeps the original. Clones never archive their source.

The app keeps the job ID before sending either start request, so retrying a lost
acknowledgement does not create another transfer. Its Transfers view lists
server-owned jobs; closing the view stops polling, not the transfer. Source and
destination options cannot be changed when resuming an accepted job.

Existing content limits and compatibility rules remain: at most 256 MiB gzip /
768 MiB expanded, exact native resume for cross-computer Claude-to-Claude moves,
and handoff context for other backend combinations. Project files are not copied.
Bundles and job records currently remain on disk until explicitly cleaned up.

## Handoff context

A harness cannot read another harness's native thread, so a chat that changes
harness starts a fresh thread that opens with a handoff. `session-handoff.ts`
builds it from SocketAgent's own transcript, at most 120 KB:

- The newest 40 KB keeps what the user and agent said, each tool call as one
  line and the first 1,000 characters of each result.
- Older text is prompts and replies only, back to the limit.
- Suggested prompts, thinking, helper steps and the task and notification
  entries that repeat a tool call are left out. A date line marks each day.
- It opens with the open tasks and, for a switch, the chat's saved memory
  entries, and tells the agent to search the rest with the Remember tool.

## Switching harness inside a chat

`switch_backend { sessionId, backend, model? }` moves one chat to another
harness between turns. The server refuses while the chat is working. The chat
keeps its ID, history, tasks and memory. Its record is marked cleared with the
handoff waiting, so whichever way the next turn starts (a prompt, a delegated
report, a scheduled continue) it begins a fresh native thread that then takes
over the chat's ID, the same as after Clear context. Switching back starts
another fresh thread; the old native thread is never resumed. Nothing is
deleted: Claude's thread file stays on disk and a Codex thread is archived.

The permission mode carries over as the closest mode the new harness has that
is no looser (`permissionModeOn`). A chat that lands on Claude holds that mode
until its session is next rebuilt, after a restart or a long idle. Then it
returns to bypassPermissions like any other Claude chat, because the server
restores only superYolo for Claude (`restorePersistedPermissionMode`). Model,
effort and harness-only settings do not carry. A computer that supports this sends
`backendSwitch: { version: 1 }` in its capabilities.
