const CONTROL_SLASH_COMMAND_BLACKLIST = new Set([
  "/model",
  "/compact",
  "/status",
  "/cost",
  "/clear",
  "/help",
  "/feedback",
  "/add-dir",
  "/always-approve",
  "/session-info",
  "/context",
  "/login",
  "/logout",
  "/config",
  "/plugin",
  "/mcp",
  "/install",
  "/setup-token",
  "/doctor",
  "/update",
  "/upgrade",
  "/memory",
  "/vim",
  "/terminal-setup",
  "/permissions",
  "/allowed-tools",
  "/ide",
  "/listen",
]);

// These commands belong to a terminal REPL, not the session's skills picker.
export function isControlSlashCommand(name: string): boolean {
  const command = name.trim().toLowerCase();
  return CONTROL_SLASH_COMMAND_BLACKLIST.has(command.startsWith("/") ? command : "/" + command);
}
