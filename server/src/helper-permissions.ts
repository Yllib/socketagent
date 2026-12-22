import { answersForQuestion, delegatedQuestionPrompt } from "./delegated-agent-question";
import type { DelegatedAgentRecord } from "./delegated-agent-types";
import type { PendingInteractiveAnswer, PermissionRequest, QuestionNotice } from "./interactive-answer";
import type { Backend, QuestionServerMessage, ServerMessage } from "./protocol";
import {
  ALLOW_ALWAYS, ALLOW_ONCE, readsWithoutAsking, sessionLabel, type TranscriptAccessGrants,
} from "./transcript-access";

/**
 * Who decides a helper's permission card.
 *
 * An agent may pass on a permission it holds itself and no more. So when a
 * helper stops on a permission card, the server walks up the agents
 * supervising it. The first one that holds the permission decides, with
 * AgentSession action=answer, and the user's phone stays quiet. When none
 * does, the card is shown to the user in the top session, the one they talk
 * to. Plain questions are not permissions and do not come through here.
 */

/** The prefix of a question ID for a helper's card shown in a supervising session. */
export const BUBBLED_PERMISSION_PREFIX = "delegated_permission";

export function isBubbledPermissionQuestion(questionId: string): boolean {
  return questionId.startsWith(`${BUBBLED_PERMISSION_PREFIX}_`);
}

/** What an agent hears when it tries to answer a permission card that is the user's to answer. */
export const USER_DECIDES = "The user decides this one. The card is waiting for them in that session's chat.";

export type PermissionRoute =
  /** This supervising agent holds the permission and decides. */
  | { to: "supervisor"; sessionId: string }
  /** No agent above holds it. The user decides on a card in this session. */
  | { to: "user"; sessionId: string }
  /** The card stays in the asking session's own chat and the user decides there. */
  | { to: "self" };

export interface PermissionRouteHost {
  /** The record of the agent that started this session as its helper, if any. */
  helperRecord(sessionId: string): DelegatedAgentRecord | undefined;
  sessionExists(sessionId: string): boolean;
  /** Whether that supervising session holds the permission itself. */
  holds(supervisorSessionId: string, permission: PermissionRequest): boolean;
}

/**
 * Routes one permission card of [childSessionId]. Anything that cannot be
 * checked goes to the user: a supervisor that is gone or has no ID ends the
 * walk, and once a check throws no agent further up decides either. A helper
 * whose supervisor is on a linked computer keeps its own card.
 */
export function routeHelperPermission(
  host: PermissionRouteHost,
  childSessionId: string,
  permission: PermissionRequest,
): PermissionRoute {
  const seen = new Set([childSessionId]);
  let agentsDecide = true;
  let top: string | undefined;
  for (let current = childSessionId; ;) {
    const record = host.helperRecord(current);
    if (!record) break;
    if (record.remoteSupervisor) {
      if (current === childSessionId) return { to: "self" };
      break;
    }
    const supervisor = record.supervisorSessionId.trim();
    if (!supervisor || seen.has(supervisor) || !host.sessionExists(supervisor)) break;
    seen.add(supervisor);
    if (agentsDecide) {
      try {
        if (host.holds(supervisor, permission)) return { to: "supervisor", sessionId: supervisor };
      } catch {
        agentsDecide = false;
      }
    }
    top = supervisor;
    current = supervisor;
  }
  return top ? { to: "user", sessionId: top } : { to: "self" };
}

/**
 * Whether a session in this mode runs every tool call without asking. Super
 * yolo does on every backend. Bypass does on Codex and Gemini. Claude in
 * bypass still asks for its own safety checks and explicit ask rules, and
 * the card does not say whether it is one of those, so that counts as no.
 */
export function runsEveryToolCall(backend: Backend, mode: string | null | undefined): boolean {
  return mode === "superYolo" || (mode === "bypassPermissions" && backend !== "claude");
}

export interface SupervisorPermissions {
  grants: TranscriptAccessGrants;
  delegationsForChild(sessionId: string): DelegatedAgentRecord[];
  /**
   * Whether the supervisor follows the target by a subscription it asked for
   * and the user allowed on a card. The default one it has for a session it
   * started does not count: see isRequestedSubscription.
   */
  subscribed(supervisorSessionId: string, targetSessionId: string): boolean;
  /** The supervisor's backend and permission mode, when known. */
  permissionMode(sessionId: string): { backend: Backend; mode: string | null | undefined } | undefined;
}

/** Whether [supervisor] itself would get [permission] without a card. */
export function supervisorHoldsPermission(
  own: SupervisorPermissions,
  supervisor: string,
  permission: PermissionRequest,
): boolean {
  const caller = { sessionId: supervisor, supervisorSessionId: supervisor };
  const reads = (target: string) => readsWithoutAsking(own.delegationsForChild(target), caller, target);
  switch (permission.kind) {
    case "tool": {
      if (permission.alwaysAsks) return false;
      const current = own.permissionMode(supervisor);
      return !!current && runsEveryToolCall(current.backend, current.mode);
    }
    case "transcript_read":
      // No grant or exemption covers an archive, so no agent holds it.
      if (permission.archived) return false;
      return reads(permission.sessionId) || own.grants.canRead(supervisor, permission.sessionId);
    case "transcript_search":
      return own.grants.canSearch(supervisor);
    case "subscribe":
      // It must be following that session itself by a subscription the user
      // allowed on a card. Having started the target is not enough, though it
      // follows those by default: the user was never asked about them, and a
      // subscription handed to another helper would outlive the user
      // detaching the target.
      return own.subscribed(supervisor, permission.sessionId);
  }
}

/**
 * The answers a supervising agent may give to a helper's permission card. It
 * holds the permission, so it may allow the request. It may not write a
 * standing grant for the helper, so "Always allow" counts as "Allow once".
 */
export function supervisorAnswers(answers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(answers).map(([question, answer]) =>
    [question, answer === ALLOW_ALWAYS ? ALLOW_ONCE : answer]));
}

/**
 * The helper's card as the user sees it in a supervising session. It names
 * the helper by label and session ID, since an "Always allow" there is stored
 * for the helper, not for the chat showing the card.
 */
export function bubbledPermissionCard(
  question: QuestionServerMessage,
  bubbledQuestionId: string,
  hostSessionId: string,
  helper: { sessionId: string; label: string },
): QuestionServerMessage {
  return {
    type: "question",
    questionId: bubbledQuestionId,
    sessionId: hostSessionId,
    questions: question.questions.map((item) => ({
      ...item,
      question: `Asked by the helper ${sessionLabel(helper.sessionId, helper.label)}.\n\n${item.question}`,
    })),
  };
}

/**
 * Carries answers between a helper's card and its copy in a supervising
 * session. The two ask the same questions in the same order under different
 * text, so answers move by position. Null when they do not line up.
 */
export function translateAnswers(
  from: QuestionServerMessage,
  to: QuestionServerMessage,
  answers: Record<string, string>,
): Record<string, string> | null {
  if (from.questions.length !== to.questions.length) return null;
  const translated: Record<string, string> = {};
  for (const [index, item] of from.questions.entries()) {
    const answer = answers[item.question];
    if (answer === undefined) return null;
    translated[to.questions[index].question] = answer;
  }
  return translated;
}

/** The asking helper's session, as far as its cards need it. */
export interface HelperSession {
  pendingCard(questionId: string): PendingInteractiveAnswer | undefined;
  pendingQuestion(questionId: string): QuestionServerMessage | undefined;
  resolveQuestion(questionId: string, answers: Record<string, string>): boolean;
  send(message: ServerMessage): void;
}

export interface HelperPermissionHost extends PermissionRouteHost {
  /** Continues the supervising session with [text]. Rejects when it cannot take a report now. */
  tellSupervisor(sessionId: string, text: string, questionId: string): Promise<void>;
  /** Saves the card in its session's history, shows it on every device and notifies the phone. */
  showCard(card: QuestionServerMessage): void;
  /** Marks that card answered in history and on every device. */
  closeCard(card: QuestionServerMessage, answers: Record<string, string>): void;
  /** Notifies the phone about a card in the helper's own chat. */
  notify(question: QuestionServerMessage): void;
  /** An ID for a card shown in a supervising session. See BUBBLED_PERMISSION_PREFIX. */
  newQuestionId(): string;
  /** How long to wait before telling a busy supervisor again. */
  retryMs: number;
}

interface WaitingCard {
  child: HelperSession;
  childSessionId: string;
  /** The helper's own record, for its label. */
  record: DelegatedAgentRecord;
  question: QuestionServerMessage;
  permission: PermissionRequest;
  /** The supervising session that holds the permission and may answer. */
  decider?: string;
  /** The copy the user answers in a supervising session. */
  shown?: QuestionServerMessage;
}

/** Tries before a supervisor that cannot be told loses the decision to the user. */
const TELL_ATTEMPTS = 4;

/** The permission cards of helpers that are waiting, and who decides each. */
export class HelperPermissionCards {
  /** By the helper's question ID. */
  private readonly waiting = new Map<string, WaitingCard>();
  /** The question ID of a card shown to the user, to the helper's question ID. */
  private readonly shownCards = new Map<string, string>();

  constructor(private readonly host: HelperPermissionHost) {}

  /**
   * Called as a helper's permission card is sent, before the phone is
   * notified. Returns "silent" when a supervising agent decides or the user
   * gets the card in a supervising session, and "notify" when the helper's
   * own card is the one the user answers.
   */
  opened(
    child: HelperSession,
    childSessionId: string,
    record: DelegatedAgentRecord,
    question: QuestionServerMessage,
  ): QuestionNotice {
    const pending = child.pendingCard(question.questionId);
    const permission = pending?.permission;
    if (!pending || !permission) return "notify";
    const route = this.route(childSessionId, permission, true);
    if (route.to === "self") return "notify";
    const card: WaitingCard = { child, childSessionId, record, question, permission };
    if (route.to === "supervisor") {
      card.decider = route.sessionId;
      setImmediate(() => this.tell(card, TELL_ATTEMPTS));
    } else if (!this.show(card, route.sessionId)) {
      return "notify";
    }
    this.waiting.set(question.questionId, card);
    pending.onSettled = (answers) => this.settled(question.questionId, answers);
    return "silent";
  }

  /** Whether the card with this question ID is one shown to the user that still waits. */
  showsCard(shownQuestionId: string): boolean {
    return this.shownCards.has(shownQuestionId);
  }

  /**
   * AgentSession action=answer from [supervisorSessionId]. False when the
   * question is not a card routed here. Throws when that session is not the
   * one that decides, or no longer holds the permission.
   */
  answerAsSupervisor(supervisorSessionId: string, questionId: string, given: readonly string[]): boolean {
    const card = this.waiting.get(questionId);
    if (!card) return false;
    if (card.decider !== supervisorSessionId) throw new Error(whoDecides(card));
    // It may have lost the permission since the card was routed.
    const route = this.route(card.childSessionId, card.permission, true);
    if (route.to !== "supervisor" || route.sessionId !== supervisorSessionId) {
      this.escalate(card);
      throw new Error(whoDecides(card));
    }
    const pending = card.child.pendingQuestion(questionId);
    if (!pending) throw new Error(`Question ${questionId} is no longer waiting. It may already be answered.`);
    const answers = supervisorAnswers(answersForQuestion(pending, given));
    card.child.resolveQuestion(questionId, answers);
    card.child.send({ type: "question_answered", questionId, sessionId: pending.sessionId, answers });
    return true;
  }

  /**
   * The user's answer to a card shown in a supervising session. It releases
   * the helper, and both cards end up answered. An answer that does not fit
   * the card denies the request. False when no such card is waiting, as
   * after a restart.
   */
  answerAsUser(shownQuestionId: string, answers: Record<string, string>): boolean {
    const questionId = this.shownCards.get(shownQuestionId);
    const card = questionId === undefined ? undefined : this.waiting.get(questionId);
    if (questionId === undefined || !card?.shown) return false;
    const translated = translateAnswers(card.shown, card.question, answers);
    if (translated && card.child.resolveQuestion(questionId, translated)) {
      card.child.send({ type: "question_answered", questionId, sessionId: card.question.sessionId, answers: translated });
      return true;
    }
    card.child.pendingCard(questionId)?.cancel?.();
    this.settled(questionId, null);
    return true;
  }

  private route(childSessionId: string, permission: PermissionRequest, agentsDecide: boolean): PermissionRoute {
    try {
      return routeHelperPermission({
        helperRecord: (sessionId) => this.host.helperRecord(sessionId),
        sessionExists: (sessionId) => this.host.sessionExists(sessionId),
        holds: (supervisor, asked) => agentsDecide && this.host.holds(supervisor, asked),
      }, childSessionId, permission);
    } catch {
      return { to: "self" };
    }
  }

  /** Tells the deciding supervisor, again while it is busy. One that stays unreachable loses the decision. */
  private tell(card: WaitingCard, attemptsLeft: number): void {
    const questionId = card.question.questionId;
    const stillTheirs = () => this.waiting.get(questionId) === card && card.decider !== undefined
      && !!card.child.pendingQuestion(questionId);
    if (!stillTheirs() || card.decider === undefined) return;
    const text = delegatedQuestionPrompt(card.record, card.question, {
      nested: card.decider !== card.record.supervisorSessionId,
    });
    this.host.tellSupervisor(card.decider, text, questionId).catch(() => {
      if (!stillTheirs()) return;
      if (attemptsLeft <= 1) {
        this.escalate(card);
        return;
      }
      setTimeout(() => this.tell(card, attemptsLeft - 1), this.host.retryMs).unref?.();
    });
  }

  /** Shows the card to the user in [hostSessionId]. False when it could not be shown. */
  private show(card: WaitingCard, hostSessionId: string): boolean {
    try {
      const shown = bubbledPermissionCard(card.question, this.host.newQuestionId(), hostSessionId, {
        sessionId: card.childSessionId, label: card.record.label,
      });
      this.host.showCard(shown);
      card.shown = shown;
      card.decider = undefined;
      this.shownCards.set(shown.questionId, card.question.questionId);
      return true;
    } catch {
      return false;
    }
  }

  /** Takes the decision from the supervising agent and gives it to the user. */
  private escalate(card: WaitingCard): void {
    card.decider = undefined;
    const route = this.route(card.childSessionId, card.permission, false);
    if (route.to === "user" && this.show(card, route.sessionId)) return;
    // Nowhere above to show it. The helper's own card is the user's now.
    this.waiting.delete(card.question.questionId);
    this.host.notify(card.question);
  }

  private settled(questionId: string, answers: Record<string, string> | null): void {
    const card = this.waiting.get(questionId);
    if (!card) return;
    this.waiting.delete(questionId);
    if (!card.shown) return;
    this.shownCards.delete(card.shown.questionId);
    this.host.closeCard(card.shown, (answers && translateAnswers(card.question, card.shown, answers)) || {});
  }
}

function whoDecides(card: WaitingCard): string {
  if (card.shown) return `The user decides this one. The card is waiting for them in session ${card.shown.sessionId}.`;
  if (card.decider) return `Session ${card.decider} holds this permission and decides it, not this chat.`;
  return USER_DECIDES;
}
