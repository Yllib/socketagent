import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import type { DelegatedAgentRecord } from "./delegated-agent-types";
import type { PermissionRequest } from "./interactive-answer";
import { isHelperDelegation } from "./session-subscriptions";
import { socketAgentDataPath } from "./socket-agent-paths";
import { readStateFile, reportStateFileIssue, setAsideDamagedFile, writeStateFile } from "./state-file";

/**
 * Who may read another session's transcript on this computer.
 *
 * A session reads its own transcript, and that of a helper it started and
 * still supervises, without asking. Everything else shows the user a
 * Transcript access card in the calling chat, whatever the permission mode.
 * "Always allow" on that card is kept in TranscriptAccessGrants.
 */

export const TRANSCRIPT_ACCESS_HEADER = "Transcript access";
export const ALLOW_ONCE = "Allow once";
export const ALLOW_ALWAYS = "Always allow";
export const ALLOW = "Allow";
export const DENY = "Deny";

/** The prefix createInteractiveRequestId gets for a Transcript access card. */
export const TRANSCRIPT_ACCESS_QUESTION_PREFIX = "transcript_access";

/** Whether a question ID belongs to a Transcript access card. Only the user answers those. */
export function isTranscriptAccessQuestion(questionId: string): boolean {
  return questionId.startsWith(`${TRANSCRIPT_ACCESS_QUESTION_PREFIX}_`);
}

export const TRANSCRIPT_ACCESS_DENIED =
  "The user did not allow this, so nothing was read from another session's transcript. Do not get it another way, such as from files or other tools.";

export type TranscriptAccessChoice = "once" | "always" | "deny";

/** What the Transcript access card shows. */
export interface TranscriptAccessRequest {
  /** What the agent wants, in a sentence. */
  summary: string;
  /** The search words or the session it names. */
  detail: string;
  /**
   * What "Always allow" would cover, as a sentence. Left out, the card offers
   * only Allow and Deny.
   */
  always?: string;
  /** What is being asked, for a supervising agent's own permissions. */
  permission: PermissionRequest;
}

const grantsFileSchema = z.object({
  version: z.literal(1),
  grants: z.array(z.object({
    sessionId: z.string().min(1),
    search: z.boolean(),
    read: z.array(z.string().min(1)),
  })),
});

/**
 * The "Always allow" answers, kept in a file so they survive a restart.
 *
 * A read grant covers one calling session reading one target session. A
 * search grant covers one calling session searching every transcript.
 * Neither implies the other.
 */
export class TranscriptAccessGrants {
  private readonly bySession = new Map<string, { search: boolean; read: Set<string> }>();

  constructor(private readonly file: string) {
    const read = readStateFile(file, (text) => grantsFileSchema.parse(JSON.parse(text)));
    if (read.status === "missing") return;
    if (read.status === "damaged") {
      // No grants is the safe reading: every session asks again.
      const setAside = setAsideDamagedFile(file);
      reportStateFileIssue(file, "warning",
        `${path.basename(file)} was damaged (${read.problem}), so sessions ask again before reading other sessions' transcripts. The damaged file is ${setAside}.`);
      return;
    }
    for (const grant of read.value.grants) {
      this.bySession.set(grant.sessionId, { search: grant.search, read: new Set(grant.read) });
    }
  }

  canSearch(caller: string): boolean {
    return this.bySession.get(caller)?.search === true;
  }

  canRead(caller: string, target: string): boolean {
    return this.bySession.get(caller)?.read.has(target) === true;
  }

  allowSearch(caller: string): void {
    if (!caller || this.canSearch(caller)) return;
    this.entry(caller).search = true;
    this.save();
  }

  allowRead(caller: string, target: string): void {
    if (!caller || !target || this.canRead(caller, target)) return;
    this.entry(caller).read.add(target);
    this.save();
  }

  /** Forgets a deleted session: the grants it held and the grants to read it. */
  removeSession(sessionId: string): void {
    let changed = this.bySession.delete(sessionId);
    for (const [caller, grant] of this.bySession) {
      if (!grant.read.delete(sessionId)) continue;
      changed = true;
      if (!grant.search && grant.read.size === 0) this.bySession.delete(caller);
    }
    if (changed) this.save();
  }

  private entry(caller: string): { search: boolean; read: Set<string> } {
    const existing = this.bySession.get(caller);
    if (existing) return existing;
    const created = { search: false, read: new Set<string>() };
    this.bySession.set(caller, created);
    return created;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeStateFile(this.file, JSON.stringify({
      version: 1,
      grants: [...this.bySession].map(([sessionId, grant]) => ({ sessionId, search: grant.search, read: [...grant.read] })),
    }, null, 2));
  }
}

let defaultGrants: TranscriptAccessGrants | undefined;

/** This computer's grants, in transcript-access-grants.json in the data folder. */
export function transcriptAccessGrants(): TranscriptAccessGrants {
  return defaultGrants ??= new TranscriptAccessGrants(socketAgentDataPath("transcript-access-grants.json"));
}

/** The session making the request. */
export interface TranscriptAccessCaller {
  /** Its own session ID. Empty until the backend gives it one. */
  sessionId: string;
  /** The ID its delegation records are filed under. See resolveDelegationSupervisorSessionId. */
  supervisorSessionId: string;
}

export interface TranscriptAccessHost {
  grants: TranscriptAccessGrants;
  /** Every delegation record that names the session as its child. */
  delegationsForChild(sessionId: string): DelegatedAgentRecord[];
  /** Shows the card in the caller's chat and waits for the user. */
  ask(request: TranscriptAccessRequest): Promise<TranscriptAccessChoice>;
}

export interface TranscriptReadTarget {
  sessionId: string;
  /** How the card names the session, such as its title and ID. */
  label: string;
  /**
   * A cleared-context archive of the session, not its live transcript. An
   * archive always needs a grant, the caller's own included.
   */
  archived?: boolean;
}

/** Whether the caller reads the target's live transcript without a card. */
export function readsWithoutAsking(
  delegations: DelegatedAgentRecord[],
  caller: TranscriptAccessCaller,
  targetSessionId: string,
): boolean {
  if (!caller.sessionId || !targetSessionId) return false;
  if (caller.sessionId === targetSessionId) return true;
  // A helper it started and still supervises. A chat it started for the
  // user, one the user detached, and one it only subscribed to all ask.
  return !!caller.supervisorSessionId && delegations.some((record) =>
    record.childSessionId === targetSessionId
    && record.supervisorSessionId === caller.supervisorSessionId
    && !record.remoteSupervisor
    && isHelperDelegation(record));
}

/** Decides one transcript read. False means nothing may be returned. */
export async function allowTranscriptRead(
  host: TranscriptAccessHost,
  caller: TranscriptAccessCaller,
  target: TranscriptReadTarget,
): Promise<boolean> {
  if (!caller.sessionId || !target.sessionId) return false;
  if (!target.archived && readsWithoutAsking(host.delegationsForChild(target.sessionId), caller, target.sessionId)) return true;
  if (host.grants.canRead(caller.sessionId, target.sessionId)) return true;
  const choice = await host.ask({
    summary: target.archived
      ? "The agent would like to read a cleared-context archive of a session on this computer."
      : "The agent would like to read the transcript of another session on this computer.",
    detail: `Session: ${target.label}`,
    always: "Always allow lets this chat read that session's transcript without asking again.",
    permission: { kind: "transcript_read", sessionId: target.sessionId, archived: target.archived === true },
  });
  if (choice === "always") host.grants.allowRead(caller.sessionId, target.sessionId);
  return choice === "once" || choice === "always";
}

/** Decides one search of every transcript. False means nothing may be returned. */
export async function allowTranscriptSearch(
  host: TranscriptAccessHost,
  caller: TranscriptAccessCaller,
  detail: string,
): Promise<boolean> {
  if (!caller.sessionId) return false;
  if (host.grants.canSearch(caller.sessionId)) return true;
  const choice = await host.ask({
    summary: "The agent would like to search the transcripts of all sessions on this computer, including cleared-context archives.",
    detail,
    always: "Always allow lets this chat search all transcripts without asking again. Reading a session's transcript still asks.",
    permission: { kind: "transcript_search" },
  });
  if (choice === "always") host.grants.allowSearch(caller.sessionId);
  return choice === "once" || choice === "always";
}

/**
 * Decides one subscription to another session's finished turns. It asks every
 * time: no grant covers it, and the caller's own helper is not exempt, since
 * the subscription would outlive the user detaching that helper.
 */
export async function allowSubscription(
  host: Pick<TranscriptAccessHost, "ask">,
  caller: TranscriptAccessCaller,
  target: { sessionId: string; label: string },
): Promise<boolean> {
  if (!caller.sessionId || !target.sessionId || caller.sessionId === target.sessionId) return false;
  const choice = await host.ask({
    summary: "The agent would like to follow another session on this computer. A preview of every turn that session finishes would be sent to this chat until the agent unsubscribes.",
    detail: `Session: ${target.label}`,
    permission: { kind: "subscribe", sessionId: target.sessionId },
  });
  return choice === "once";
}

/** How a card names a session. */
export function sessionLabel(sessionId: string, title: string | undefined): string {
  const clean = title?.trim();
  return clean ? `"${clean}" (${sessionId})` : sessionId;
}
