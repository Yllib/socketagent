import * as path from "path";

/**
 * One readable line for a tool call, shown as a session's preview while the
 * agent works: "Editing chat_view.dart", "Searching the web for flutter
 * markdown". The app builds the same line for the chat that is open
 * (lib/util/tool_preview.dart); keep the two in step.
 */
export function toolCallPreview(rawName: string, input: Record<string, unknown>): string {
  const name = rawName.replace(/^mcp__.+?__/, "");
  const text = (key: string): string => {
    const value = input[key];
    return typeof value === "string" ? firstLine(value) : "";
  };
  const file = (key: string): string => {
    const value = text(key);
    return value ? path.basename(value.replace(/\\/g, "/")) : "";
  };
  const described = (fallback: string): string => text("description") || fallback;
  switch (name) {
    case "Bash":
    case "PowerShell":
      return described(text("command"));
    case "Read":
      return labelled("Reading", file("file_path"));
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return labelled("Editing", file("file_path") || file("notebook_path"));
    case "Write":
      return labelled("Writing", file("file_path"));
    case "Grep":
      return labelled("Searching for", text("pattern"));
    case "Glob":
      return labelled("Finding files", text("pattern"));
    case "WebSearch":
      return labelled("Searching the web for", text("query"));
    case "WebFetch":
      return labelled("Reading", host(text("url")));
    case "Task":
    case "Agent":
      return labelled("Agent:", described(text("prompt")));
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return "Updating the task list";
    case "Skill":
      return labelled("Using", text("skill"));
  }
  const detail = ["action", "title", "file_path", "query", "url", "prompt", "description"]
    .map((key) => (key === "file_path" ? file(key) : key === "url" ? host(text(key)) : text(key)))
    .filter(Boolean)
    .slice(0, 2)
    .join(" ");
  return labelled(humanize(name) + (detail ? ":" : ""), detail);
}

function labelled(label: string, detail: string): string {
  return detail ? `${label} ${detail}` : label.replace(/:$/, "");
}

function firstLine(value: string): string {
  return value.trim().split("\n")[0].replace(/\s+/g, " ").trim();
}

function host(url: string): string {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return url;
  }
}

/** "ProjectBoard" and "list_cards" become "Project board" and "List cards". */
function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
