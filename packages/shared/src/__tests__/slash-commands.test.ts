import { describe, expect, it } from "vitest";
import { isControlSlashCommand } from "../slash-commands.js";

describe("slash command discovery", () => {
  it.each([
    "/model",
    "compact",
    " /STATUS ",
    "/clear",
    "/cost",
    "/help",
    "/feedback",
    "/add-dir",
    "/always-approve",
    "/session-info",
    "/context",
    "/login",
    "/permissions",
    "/mcp",
  ])("reserves terminal command %s", (name) => expect(isControlSlashCommand(name)).toBe(true));
  it.each(["/compactly", "/model-check", "/review", "/plugin:help"])(
    "keeps a distinct skill %s",
    (name) => expect(isControlSlashCommand(name)).toBe(false),
  );
});
