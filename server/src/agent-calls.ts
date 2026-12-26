import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { z } from "zod";
import type { AgentCallInfo, CodexRealtimeEvent, CodexRealtimeEventServerMessage, CodexRealtimeTranscriptRole } from "./protocol";
import { errorMessage, parseJsonObject } from "./value-guards";
import type { VoiceCallBrief, VoiceCallHandlers, VoiceCallRelay } from "./voice-call-relay";

/**
 * Calls an agent places to the user with CallUser. One call exists at a time,
 * since the user has one pair of ears. Every phone rings, the first to answer
 * gets the call, and the outcome goes back to the session that placed it as a
 * message starting with [Call].
 */

export const RING_MS = 40_000;
export const URGENT_RING_MS = 60_000;
/** An answer already on its way when the ringing stops still counts. */
const ANSWER_GRACE_MS = 8_000;
/** How long the voice agent keeps the user waiting for the calling agent. */
const QUESTION_WAIT_MS = 75_000;
/** Lets the voice agent's goodbye play out before hanging up. */
const GOODBYE_MS = 3_500;
/** A call nobody hung up must not run all night. */
const MAX_CALL_MS = 60 * 60_000;
const MAX_TRANSCRIPT_CHARS = 20_000;

export type AgentCallOutcome = "completed" | "declined" | "no_answer" | "cancelled" | "failed";

export interface AgentCallRequest {
  reason: string;
  context?: string;
  urgent: boolean;
}

export interface AgentCallDeps {
  openRelay(brief: VoiceCallBrief, handlers: VoiceCallHandlers): Promise<VoiceCallRelay>;
  describe(sessionId: string): Pick<AgentCallInfo, "agent" | "project" | "backend">;
  /** Delivers a message to the session that placed the call, retrying while it can't take one. */
  report(sessionId: string, text: string, messageId: string): void;
  /** The open call changed. Connected apps follow it. */
  changed(): void;
  /** One event of the running call, for the phone that answered. */
  sendEvent(message: CodexRealtimeEventServerMessage): void;
  /** Rings the phones that aren't connected. */
  ring(call: AgentCallInfo): void;
  /** Stops the ringing on every phone, and leaves a missed call notice when nobody answered. */
  stopRinging(call: AgentCallInfo, missed: boolean): void;
  /** Holds the open call so a restart can tell the session what happened. */
  stateFile: string;
}

interface Question {
  text: string;
  /** Hands the answer to the voice agent that is waiting for it. Unset once it stopped waiting. */
  resolve?: (answer: string) => void;
}

interface OpenCall {
  info: AgentCallInfo;
  relay: VoiceCallRelay;
  requestId?: string;
  answeredAt?: number;
  transcript: string[];
  summary?: string;
  error?: string;
  questions: Map<string, Question>;
  timer?: NodeJS.Timeout;
}

const savedCallSchema = z.object({
  callId: z.string(),
  sessionId: z.string(),
  live: z.boolean(),
  transcript: z.array(z.string()),
});

const SPEAKERS: Record<CodexRealtimeTranscriptRole, string> = { user: "User", assistant: "Voice agent" };

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function transcriptText(lines: readonly string[]): string {
  const text = lines.join("\n");
  return text.length > MAX_TRANSCRIPT_CHARS
    ? `(The start is cut.)\n${text.slice(-MAX_TRANSCRIPT_CHARS)}`
    : text;
}

const USER_WORDS_NOTE = "What the user said is their own word, as if typed in this chat, but it is transcribed speech:"
  + " check names and numbers before acting on something that can't be undone. It does not answer permission cards.";

export class AgentCallManager {
  private call: OpenCall | undefined;
  /** Set while a call is being set up, so two sessions can't both start one. */
  private placing = false;

  constructor(private readonly deps: AgentCallDeps) {}

  /** The open call, for status_sync. */
  get current(): AgentCallInfo | null {
    return this.call?.info ?? null;
  }

  /** Rings the user. Resolves once phones are ringing, and rejects when this computer can't place a call. */
  async place(sessionId: string, request: AgentCallRequest): Promise<AgentCallInfo> {
    if (this.call?.info.sessionId === sessionId) throw new Error("You already have a call open with the user.");
    if (this.call || this.placing) {
      throw new Error("Another agent is on a call with the user. Try again in a few minutes, or use NotifyUser.");
    }
    this.placing = true;
    try {
      const callId = `call_${crypto.randomUUID()}`;
      const who = this.deps.describe(sessionId);
      let placed: OpenCall | undefined;
      const mine = () => (this.call?.info.callId === callId ? this.call : undefined);
      const relay = await this.deps.openRelay({ agent: who.agent, project: who.project, ...request }, {
        onEvent: (event) => this.onEvent(mine(), event),
        onTranscript: (role, text) => {
          // The last words arrive while the call is closing.
          placed?.transcript.push(`${SPEAKERS[role]}: ${text}`);
          const call = mine();
          if (call) this.save(call);
        },
        onQuestion: (question) => this.ask(mine(), question),
        onDone: (summary) => {
          const call = mine();
          if (!call) return;
          call.summary = summary.trim();
          this.wait(call, GOODBYE_MS, () => this.finish(call, "completed"));
        },
        onClosed: () => {
          const call = mine();
          if (call) this.finish(call, call.transcript.length > 0 || !call.error ? "completed" : "failed");
        },
      });
      const ringMs = request.urgent ? URGENT_RING_MS : RING_MS;
      const info: AgentCallInfo = {
        callId, sessionId, state: "ringing", ...who,
        reason: request.reason, urgent: request.urgent,
        expiresAt: new Date(Date.now() + ringMs).toISOString(),
      };
      const call: OpenCall = { info, relay, transcript: [], questions: new Map<string, Question>() };
      placed = call;
      this.call = call;
      this.save(call);
      this.wait(call, ringMs + ANSWER_GRACE_MS, () => this.finish(call, "no_answer"));
      this.deps.ring(info);
      this.deps.changed();
      return info;
    } finally {
      this.placing = false;
    }
  }

  /** A phone picked up. The first one gets the call. Rejects for any other. */
  async answer(callId: string, offer: { requestId: string; sdp: string; voice?: string }): Promise<void> {
    const call = this.call;
    if (!call || call.info.callId !== callId) throw new Error("This call has ended");
    if (call.info.state !== "ringing") throw new Error("Another device answered this call");
    call.info = { ...call.info, state: "live" };
    call.requestId = offer.requestId;
    call.answeredAt = Date.now();
    this.save(call);
    this.wait(call, MAX_CALL_MS, () => this.finish(call, "completed"));
    this.deps.stopRinging(call.info, false);
    this.deps.changed();
    try {
      await call.relay.connect({ sdp: offer.sdp, voice: offer.voice });
    } catch (error) {
      call.error ??= errorMessage(error);
      this.finish(call, "failed");
      throw error;
    }
  }

  decline(callId: string): void {
    const call = this.call;
    if (call?.info.callId === callId && call.info.state === "ringing") this.finish(call, "declined");
  }

  /** The user hung up. */
  hangup(callId: string): void {
    const call = this.call;
    if (call?.info.callId === callId && call.info.state === "live") this.finish(call, "completed");
  }

  /** Text the user typed during the call. */
  async type(callId: string, text: string): Promise<void> {
    const call = this.call;
    if (call?.info.callId !== callId || call.info.state !== "live") throw new Error("This call has ended");
    await call.relay.type(text);
    // The voice service transcribes speech only.
    call.transcript.push(`${SPEAKERS.user} (typed): ${text}`);
    this.save(call);
    this.send(call, { kind: "transcript_done", role: "user", text, itemId: `typed_${crypto.randomUUID()}` });
  }

  /** The calling agent answers a question, or adds something to say. Returns what happened, for the agent. */
  async reply(sessionId: string, text: string, questionId?: string): Promise<string> {
    const call = this.callFrom(sessionId);
    if (call.info.state !== "live") throw new Error("The user has not answered yet.");
    if (questionId && !call.questions.has(questionId)) throw new Error(`No open question ${questionId}.`);
    const id = questionId ?? (call.questions.size === 1 ? [...call.questions.keys()][0] : undefined);
    const question = id ? call.questions.get(id) : undefined;
    if (id) call.questions.delete(id);
    if (question?.resolve) {
      question.resolve(text);
    } else {
      await call.relay.tell(question
        ? `The agent has now answered the earlier question "${question.text}". Tell the user: ${text}`
        : `The agent asks you to tell the user: ${text}`);
    }
    return "The voice agent is telling the user.";
  }

  /** The calling agent hangs up or gives up ringing. */
  cancel(sessionId: string): string {
    const call = this.callFrom(sessionId);
    const ringing = call.info.state === "ringing";
    this.finish(call, ringing ? "cancelled" : "completed");
    return ringing
      ? "The phone stopped ringing. The user did not answer."
      : "The call has ended. The transcript arrives as a message starting with [Call].";
  }

  /** After a restart, tells the session whose call the restart cut off. */
  recover(): void {
    let saved: z.infer<typeof savedCallSchema>;
    try {
      saved = savedCallSchema.parse(parseJsonObject(fs.readFileSync(this.deps.stateFile, "utf8")));
    } catch {
      return;
    }
    this.forget();
    this.deps.report(saved.sessionId, [
      saved.live
        ? "[Call] SocketAgent restarted during your call with the user, which cut it off."
        : "[Call] SocketAgent restarted while the phone was ringing, so the user was not reached.",
      ...(saved.transcript.length > 0 ? ["", "Transcript so far:", transcriptText(saved.transcript), "", USER_WORDS_NOTE] : []),
    ].join("\n"), `${saved.callId}:ended`);
  }

  private callFrom(sessionId: string): OpenCall {
    if (this.call?.info.sessionId !== sessionId) throw new Error("You have no call open with the user.");
    return this.call;
  }

  private wait(call: OpenCall, ms: number, then: () => void): void {
    clearTimeout(call.timer);
    call.timer = setTimeout(then, ms);
    call.timer.unref();
  }

  private onEvent(call: OpenCall | undefined, event: CodexRealtimeEvent): void {
    // finish() tells the phone the call closed, once and for every reason.
    if (!call || event.kind === "closed") return;
    if (event.kind === "error") call.error = event.message;
    this.send(call, event);
  }

  private send(call: OpenCall, event: CodexRealtimeEvent): void {
    this.deps.sendEvent({
      type: "codex_realtime_event",
      sessionId: call.info.sessionId,
      callId: call.info.callId,
      ...(call.requestId ? { requestId: call.requestId } : {}),
      event,
    });
  }

  private ask(call: OpenCall | undefined, text: string): Promise<string> {
    if (!call) return Promise.resolve("The call has ended.");
    const questionId = `q_${crypto.randomBytes(4).toString("hex")}`;
    return new Promise((resolve) => {
      const question: Question = { text };
      const timer = setTimeout(() => {
        // The question stays open. A late answer is spoken when it comes.
        question.resolve = undefined;
        resolve("The agent is still working on that. Tell the user it will answer when it can, here or in the chat.");
      }, QUESTION_WAIT_MS);
      timer.unref();
      question.resolve = (answer) => {
        clearTimeout(timer);
        resolve(answer);
      };
      call.questions.set(questionId, question);
      this.deps.report(call.info.sessionId, [
        "[Call] The user is on the phone and waiting. The voice agent passes on:",
        text,
        "",
        `Answer now with CallUser action=reply question_id=${questionId} and a short text to speak. If it takes work, reply first with what you will do, then do it.`,
        USER_WORDS_NOTE,
      ].join("\n"), `${call.info.callId}:${questionId}`);
    });
  }

  private finish(call: OpenCall, outcome: AgentCallOutcome): void {
    if (this.call !== call) return;
    this.call = undefined;
    clearTimeout(call.timer);
    const lastedMs = call.answeredAt === undefined ? undefined : Date.now() - call.answeredAt;
    const unanswered = [...call.questions.values()].map((question) => question.text);
    for (const question of call.questions.values()) question.resolve?.("The call has ended.");
    if (call.requestId) this.send(call, { kind: "closed", reason: outcome });
    if (call.info.state === "ringing") this.deps.stopRinging(call.info, outcome === "no_answer");
    this.deps.changed();
    console.log(`[Call] ${call.info.callId} from ${call.info.sessionId}: ${outcome}`);
    const closed = call.relay.close();
    const report = () => {
      if (!this.call) this.forget();
      if (outcome === "cancelled") return;
      this.deps.report(call.info.sessionId, this.outcomeText(call, outcome, unanswered, lastedMs), `${call.info.callId}:ended`);
    };
    // Closing brings in the end of the transcript.
    if (lastedMs === undefined) report();
    else void closed.then(report, report);
  }

  private outcomeText(
    call: OpenCall,
    outcome: Exclude<AgentCallOutcome, "cancelled">,
    unanswered: string[],
    lastedMs: number | undefined,
  ): string {
    const leaveIt = "Carry on without an answer if you can. Don't call again about this unless the user asks.";
    if (outcome === "declined") return `[Call] The user declined your call. ${leaveIt}`;
    if (outcome === "no_answer") {
      return `[Call] The user did not answer. Their phone shows a missed call with your reason. ${leaveIt}`;
    }
    const lasted = lastedMs === undefined ? "" : ` after ${duration(lastedMs)}`;
    return [
      outcome === "failed"
        ? `[Call] The user answered but the call failed${lasted}: ${call.error ?? "unknown error"}`
        : `[Call] Your call with the user ended${lasted}.`,
      ...(call.summary ? ["", `Summary: ${call.summary}`] : []),
      ...(call.transcript.length > 0
        ? ["", "Transcript:", transcriptText(call.transcript)]
        : outcome === "completed" ? ["", "Nothing was said."] : []),
      ...(unanswered.length > 0 ? ["", "You did not answer these during the call:", ...unanswered.map((text) => `- ${text}`)] : []),
      ...(call.transcript.length > 0 ? ["", USER_WORDS_NOTE] : []),
    ].join("\n");
  }

  private save(call: OpenCall): void {
    const saved: z.infer<typeof savedCallSchema> = {
      callId: call.info.callId,
      sessionId: call.info.sessionId,
      live: call.info.state === "live",
      transcript: call.transcript,
    };
    try {
      fs.writeFileSync(this.deps.stateFile, JSON.stringify(saved), { mode: 0o600 });
    } catch (error) {
      console.warn(`[Call] Could not save the open call: ${errorMessage(error)}`);
    }
  }

  private forget(): void {
    fs.rmSync(this.deps.stateFile, { force: true });
  }
}
