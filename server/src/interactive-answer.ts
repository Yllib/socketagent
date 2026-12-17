import type { ServerMessage } from "./protocol";

/**
 * What a permission card asks for. It stays on the server beside the waiting
 * card and never goes to the app. It tells a permission from a plain
 * question, and lets the server decide whether an agent supervising the
 * asking session holds the same permission. See helper-permissions.ts.
 */
export type PermissionRequest =
  /** Run one tool call. [alwaysAsks]: the backend asks for it in every permission mode. */
  | { kind: "tool"; alwaysAsks?: boolean }
  | { kind: "transcript_read"; sessionId: string; archived: boolean }
  | { kind: "transcript_search" }
  | { kind: "subscribe"; sessionId: string };

/**
 * An approval the backend asks for in every permission mode, such as a
 * connected-app confirmation or an MCP server's approve or decline request.
 * No supervising agent holds it, so the user answers it.
 */
export const USER_ONLY_APPROVAL: PermissionRequest = { kind: "tool", alwaysAsks: true };

/** Whether a card just sent should notify the user's phone. */
export type QuestionNotice = "notify" | "silent";

/** Shared lifecycle for SDK callbacks that wait for a phone response. */
export interface PendingInteractiveAnswer {
  questionId: string;
  questionData?: ServerMessage;
  resolve: (answers: Record<string, string>) => void;
  cancel?: () => void;
  /** Date.now() when the card opened. Plugins can add cards without it. */
  openedAt?: number;
  /** Set on a permission card. A plain question has none. */
  permission?: PermissionRequest;
  /** Called once when the card is answered, or with null when it is cancelled. */
  onSettled?: (answers: Record<string, string> | null) => void;
}

/** When the oldest card in [pending] opened, or undefined when none is open. */
export function oldestOpenedAt(pending: Map<string, { openedAt?: number }>): number | undefined {
  let oldest: number | undefined;
  for (const { openedAt } of pending.values()) {
    if (openedAt !== undefined && (oldest === undefined || openedAt < oldest)) oldest = openedAt;
  }
  return oldest;
}

export function waitForInteractiveAnswer(
  pending: Map<string, PendingInteractiveAnswer>,
  questionId: string,
  questionData: ServerMessage,
  signal: AbortSignal | undefined,
  onCancel: () => void,
  permission?: PermissionRequest,
): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (answers: Record<string, string> | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      pending.delete(questionId);
      if (answers === null) onCancel();
      resolve(answers);
      entry.onSettled?.(answers);
    };
    const cancel = () => finish(null);
    const entry: PendingInteractiveAnswer = {
      questionId, questionData, resolve: finish, cancel, openedAt: Date.now(),
      ...(permission ? { permission } : {}),
    };
    pending.set(questionId, entry);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
