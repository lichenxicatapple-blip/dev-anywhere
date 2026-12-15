import { expect, it } from "vitest";
import { parseGrokTranscript } from "#src/serve/history/grok.js";

it("replays Grok dialogue and keeps role headings inside fenced code", () => {
  const markdown = [
    "## User",
    "",
    "Show an example.",
    "",
    "## Assistant",
    "",
    "I'll run a command.",
    "",
    "## Tools",
    "",
    "- Execute: printf example",
    "",
    "## Assistant",
    "",
    "```markdown",
    "## User",
    "This is part of the example.",
    "```",
    "",
  ].join("\r\n");

  expect(parseGrokTranscript(markdown)).toEqual([
    { role: "user", text: "Show an example." },
    { role: "assistant", text: "I'll run a command." },
    { role: "assistant", text: "```markdown\n## User\nThis is part of the example.\n```" },
  ]);
});
it("only normalizes standalone user /compact commands", () => {
  expect(
    parseGrokTranscript("## User\n/compact\n## Assistant\n/compact\n## User\n/compact foo"),
  ).toEqual([
    { role: "system", text: "上下文已压缩" },
    { role: "assistant", text: "/compact" },
    { role: "user", text: "/compact foo" },
  ]);
});
