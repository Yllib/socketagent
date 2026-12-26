import { z } from "zod";
import type { McpTextResult } from "./app-tool-handlers";
import type { AgentCallManager } from "./agent-calls";
import { errorMessage } from "./value-guards";

export const CALL_USER_TOOL_DESCRIPTION =
  "Call the user's phone for a live voice conversation. The phone rings, and a voice agent that knows only your reason and context talks for you. call returns once the phone is ringing and does not wait: keep working or end your turn. Messages starting with [Call] then arrive in this session: questions and instructions the user gives during the call, which you answer with reply, and at the end the outcome, summary and transcript, or that the user declined or did not answer. Use it when the user asked to be called, or when something urgent needs a spoken answer and waiting would cost them. For anything else use NotifyUser or ask in chat. A call does not approve permission cards, and secrets never belong in one.";

export const CALL_USER_TOOL_INPUT = {
  action: z.enum(["call", "reply", "hangup"]).describe("call rings the user; reply answers a question from the running call, or gives the voice agent something to say; hangup ends the call or stops the ringing"),
  reason: z.string().max(300).optional().describe("For call: why you are calling and what you need, in one or two sentences. The user sees it on the ringing screen, which can show on a locked phone, so leave out anything private."),
  context: z.string().max(4_000).optional().describe("For call: facts the voice agent needs to talk about this, such as the options and what each means. Include only what this call needs."),
  priority: z.enum(["normal", "urgent"]).optional().describe("For call: urgent rings longer and is marked urgent. Default normal."),
  text: z.string().max(4_000).optional().describe("For reply: what to tell the user, short and in spoken language"),
  question_id: z.string().optional().describe("For reply: the question this answers, from the [Call] message"),
};

export type CallUserToolArgs = z.infer<z.ZodObject<typeof CALL_USER_TOOL_INPUT>>;

/** What index.ts lends the tool: the one call manager, and who may ring the user. */
export interface CallUserRuntime {
  calls: Pick<AgentCallManager, "place" | "reply" | "cancel">;
  /** Why this session may not call the user, or null. */
  blockedReason(sessionId: string): string | null;
}
let runtime: CallUserRuntime | undefined;
export function setCallUserRuntime(value: CallUserRuntime): void {
  runtime = value;
}

async function run(sessionId: string, args: CallUserToolArgs): Promise<string> {
  if (!runtime || !sessionId) throw new Error("Calls are not available in this session.");
  switch (args.action) {
    case "call": {
      const reason = args.reason?.trim();
      if (!reason) throw new Error("reason is required for call.");
      const blocked = runtime.blockedReason(sessionId);
      if (blocked) throw new Error(blocked);
      const call = await runtime.calls.place(sessionId, {
        reason, context: args.context?.trim() || undefined, urgent: args.priority === "urgent",
      });
      const seconds = Math.round((Date.parse(call.expiresAt) - Date.now()) / 1000);
      return `The user's phone is ringing for up to ${seconds} seconds. This tool does not wait. Keep working on anything that doesn't need the call, or end your turn; messages starting with [Call] continue this session.`;
    }
    case "reply": {
      const text = args.text?.trim();
      if (!text) throw new Error("text is required for reply.");
      return runtime.calls.reply(sessionId, text, args.question_id?.trim() || undefined);
    }
    case "hangup":
      return runtime.calls.cancel(sessionId);
  }
}

export async function handleCallUserTool(ctx: { getSessionId(): string }, args: CallUserToolArgs): Promise<McpTextResult> {
  try {
    return { content: [{ type: "text", text: await run(ctx.getSessionId(), args) }] };
  } catch (error) {
    return { content: [{ type: "text", text: `CallUser: ${errorMessage(error)}` }], isError: true };
  }
}
