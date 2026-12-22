import type { AgentSessionToolArgs } from "./delegated-agent-types";
import type { Backend } from "./protocol";

/**
 * The permission modes, from least to most permissive. An agent may start a
 * session in its own mode or one earlier in this list, never a later one.
 * A name ranks the same on every backend, so every pair of modes compares.
 */
export const PERMISSION_MODES = [
  // Reads and plans. Nothing changes until the user approves a plan. Codex
  // runs it in a read-only sandbox.
  "plan",
  // May edit files and run commands, and asks the user first. Codex writes
  // inside its workspace sandbox and asks before it leaves it.
  "default",
  // File edits in the working folder stop asking. Commands still ask.
  // Claude and Gemini only.
  "acceptEdits",
  // Commands stop asking too. A classifier decides each call in the user's
  // place and stops the ones it judges risky. Claude only.
  "auto",
  // No classifier. Every call runs, except that protected files and the
  // backend's own safety checks still ask.
  "bypassPermissions",
  // Those last checks are answered yes as well, so nothing asks.
  "superYolo",
] as const;

export type PermissionModeName = typeof PERMISSION_MODES[number];

export function isPermissionMode(value: unknown): value is PermissionModeName {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/** The modes each backend has, in the order above. */
const BACKEND_MODES: Record<Backend, readonly PermissionModeName[]> = {
  claude: PERMISSION_MODES,
  // agy's modes are default, accept-edits and plan; the Yolo modes answer its prompts.
  gemini: ["plan", "default", "acceptEdits", "bypassPermissions", "superYolo"],
  codex: ["plan", "default", "bypassPermissions", "superYolo"],
};

/** The mode a new session of each backend runs in when none is set. */
const BACKEND_DEFAULT_MODE: Record<Backend, PermissionModeName> = {
  claude: "bypassPermissions",
  codex: "bypassPermissions",
  gemini: "default",
};

/** The modes every backend has. They stand in for a backend another computer picks. */
const COMMON_MODES = PERMISSION_MODES.filter((mode) =>
  Object.values(BACKEND_MODES).every((modes) => modes.includes(mode)));

/** The most permissive default of any backend, for the same case. */
const HIGHEST_DEFAULT_MODE = Object.values(BACKEND_DEFAULT_MODE).reduce((highest, mode) =>
  isMorePermissive(mode, highest) ? mode : highest);

export function backendHasPermissionMode(backend: Backend, mode: string): mode is PermissionModeName {
  return isPermissionMode(mode) && BACKEND_MODES[backend].includes(mode);
}

/** Whether [mode] lets a session do more without asking than [other] does. */
export function isMorePermissive(mode: PermissionModeName, other: PermissionModeName): boolean {
  return PERMISSION_MODES.indexOf(mode) > PERMISSION_MODES.indexOf(other);
}

/**
 * The mode a chat keeps when it moves to [backend]: its own, or the nearest
 * one below it that the backend has, so a move never loosens it. [mode] is
 * the mode it had on [from]; when none was recorded it had that backend's
 * default.
 */
export function permissionModeOn(backend: Backend, from: Backend, mode: string | null | undefined): PermissionModeName {
  const had: PermissionModeName = isPermissionMode(mode) ? mode : BACKEND_DEFAULT_MODE[from];
  // Never empty: every backend has plan, and nothing ranks below it.
  return BACKEND_MODES[backend].filter((candidate) => !isMorePermissive(candidate, had)).pop() ?? "plan";
}

export interface StartPermissionModeRequest {
  /**
   * The calling session's live mode, read on the server from the session and
   * never from tool arguments. Anything that is not a known mode counts as
   * plan, the most restrictive.
   */
  callerMode: string | null | undefined;
  /** The new session's backend. Undefined when another computer picks it. */
  backend: Backend | undefined;
  /** The mode the agent asked for, when it gave one. */
  requested?: string;
}

/**
 * The permission mode of a session an agent starts or schedules. An agent
 * cannot hand out more than it has, so the mode is capped at the caller's.
 *
 * Throws when the agent asked for a mode above its own, one the backend does
 * not have, or an unknown one. It never lowers a requested mode in silence:
 * an agent that asked for bypass and got ask mode would not expect the cards.
 *
 * With no mode asked for, undefined means "leave it out": the backend's
 * default is within the cap. Otherwise it returns the caller's own mode, or
 * the nearest one below it that the backend has.
 */
export function startPermissionMode(request: StartPermissionModeRequest): PermissionModeName | undefined {
  const readable = isPermissionMode(request.callerMode);
  const caller: PermissionModeName = isPermissionMode(request.callerMode) ? request.callerMode : "plan";
  const available = request.backend ? BACKEND_MODES[request.backend] : COMMON_MODES;
  // Never empty: every backend has plan, and nothing ranks below it.
  const highest = available.filter((mode) => !isMorePermissive(mode, caller)).pop() ?? "plan";
  const requested = request.requested?.trim();

  if (!requested) {
    const usual = request.backend ? BACKEND_DEFAULT_MODE[request.backend] : HIGHEST_DEFAULT_MODE;
    return isMorePermissive(usual, caller) ? highest : undefined;
  }
  if (!isPermissionMode(requested)) {
    throw new Error(`Unknown permission mode. Use one of: ${available.join(", ")}.`);
  }
  if (!available.includes(requested)) {
    throw new Error(request.backend
      ? `${request.backend} has no ${requested} mode. It has: ${available.join(", ")}.`
      : `Not every backend has ${requested} mode. Give backend as well, or use one of: ${available.join(", ")}.`);
  }
  if (isMorePermissive(requested, caller)) {
    const own = readable
      ? `Your session is in ${caller} mode`
      : "Your session's permission mode could not be read, so it counts as plan";
    throw new Error(`${own}. A session you start may use ${highest} at most, not ${requested}.`
      + " Ask the user to raise this session's mode if the work needs more.");
  }
  return requested;
}

/**
 * AgentSession start arguments with the permission mode capped at the
 * caller's. Helpers, chats started for the user and starts on a linked
 * computer all come through here. [computer] is set when the session starts
 * on another computer, which picks the backend when the agent names none.
 */
export function capAgentStartMode(
  args: AgentSessionToolArgs,
  callerMode: string | null | undefined,
  defaultBackend: Backend,
  computer?: string,
): AgentSessionToolArgs {
  const permissionMode = startPermissionMode({
    callerMode,
    backend: computer ? args.backend : args.backend || defaultBackend,
    requested: args.permissionMode,
  });
  return { ...args, permissionMode };
}
