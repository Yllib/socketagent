import type { ServerMessage, HistoryEntry, QuestionServerMessage } from "./protocol";
import { createInteractiveRequestId } from "./interactive-request-id";
import { waitForInteractiveAnswer, type PendingInteractiveAnswer } from "./interactive-answer";
import { markQuestionAnswered } from "./session-store";
import {
  ALLOW, ALLOW_ALWAYS, ALLOW_ONCE, DENY, TRANSCRIPT_ACCESS_HEADER, TRANSCRIPT_ACCESS_QUESTION_PREFIX,
  type TranscriptAccessChoice, type TranscriptAccessRequest,
} from "./transcript-access";

/**
 * Shows the Transcript access card and waits for the user. It always asks,
 * independent of the agent's permission mode. A session with no ID, an
 * aborted turn and any answer that is not one of the card's choices all deny.
 */
export async function requestTranscriptAccess(
  ctx: {
    sessionId: string;
    pendingQuestions: Map<string, PendingInteractiveAnswer>;
    send(message: ServerMessage): void;
    appendHistory(entry: HistoryEntry): void;
  },
  request: TranscriptAccessRequest,
  signal?: AbortSignal,
): Promise<TranscriptAccessChoice> {
  if (!ctx.sessionId || signal?.aborted) return "deny";
  const questionId = createInteractiveRequestId(TRANSCRIPT_ACCESS_QUESTION_PREFIX);
  const allow = request.always ? ALLOW_ONCE : ALLOW;
  const question = [
    request.summary,
    request.detail,
    ...(request.always ? [`${ALLOW_ONCE} covers this request only. ${request.always}`] : []),
  ].join("\n\n");
  const message: QuestionServerMessage = {
    type: "question", questionId, sessionId: ctx.sessionId,
    questions: [{ question, header: TRANSCRIPT_ACCESS_HEADER, multiSelect: false,
      options: [{ label: allow }, ...(request.always ? [{ label: ALLOW_ALWAYS }] : []), { label: DENY }] }],
  };
  ctx.appendHistory({ role: "question", content: "", questionId,
    questions: message.questions, timestamp: new Date().toISOString() });
  const waiting = waitForInteractiveAnswer(ctx.pendingQuestions, questionId, message, signal, () => {
    markQuestionAnswered(ctx.sessionId, questionId, {});
    ctx.send({ type: "question_answered", questionId, sessionId: ctx.sessionId, answers: {} });
  }, request.permission);
  ctx.send(message);
  const answer = (await waiting)?.[question];
  if (answer === allow) return "once";
  return request.always && answer === ALLOW_ALWAYS ? "always" : "deny";
}
