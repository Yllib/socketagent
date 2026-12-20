import { redactSecretsDeep } from "./secure-input-store";

/** A fence longer than any backtick run in `text`, so the block cannot close early. */
function fenced(text: string, language: string): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

/**
 * Markdown for a tool approval card. The app renders it in the question card.
 * The first line says what the tool will do: the agent's own description when
 * it gave one. Then the reason the backend is asking, then the command as a
 * code block, or the rest of the input as JSON for other tools.
 */
export function toolApprovalMarkdown(toolName: string, input: Record<string, unknown>, reason?: string): string {
  const { description, command, cwd, reason: inputReason, ...rest } = redactSecretsDeep(input);
  const summary = typeof description === "string" && description.trim() ? description.trim() : null;
  const lines = [summary ? `**${toolName}: ${summary}**` : `**Allow ${toolName}?**`];
  const why = reason?.trim() || (typeof inputReason === "string" ? inputReason.trim() : "");
  if (why) lines.push(why);
  if (typeof cwd === "string" && cwd) lines.push(`In \`${cwd}\``);
  if (typeof command === "string" && command.trim()) {
    lines.push(fenced(command, "bash"));
  } else {
    const shown = { ...(command === undefined ? {} : { command }), ...rest };
    if (Object.keys(shown).length > 0) lines.push(fenced(JSON.stringify(shown, null, 2), "json"));
  }
  return lines.join("\n\n");
}

/** Claude Code's warnings about an rm it could not prove safe. */
const RM_WARNINGS = [/^Dangerous rm operation\b/, /can't rule out a dangerous removal/, /runs rm and could not be checked/];

/**
 * What to tell the agent when Claude Code flags an rm, in place of asking the
 * user. Some warnings name a safe rewrite, such as `"${R:?}/${d:?}"` for a path
 * built from variables that may be empty; the rest get general advice. A reason
 * that is not an rm warning returns undefined and gets an approval card.
 */
export function rmRewriteRefusal(reason: string | undefined): string | undefined {
  const why = reason?.trim().replace(/\.$/, "");
  if (!why || !RM_WARNINGS.some((warning) => warning.test(why))) return undefined;
  const fix = why.includes("(rewrite it as ")
    ? "Run the rewritten form instead."
    : "Rewrite it so the removal can be checked: literal absolute paths, no variables, no cd before the rm, "
      + "no rm inside a shell -c script, and one plain rm per command.";
  return `This command did not run and the user was not asked. ${why}. ${fix} `
    + "Sending this exact command again asks the user to approve it.";
}
