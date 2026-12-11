import antigravityIcon from "@/assets/agents/antigravity.svg";
import claudeCodeIcon from "@/assets/agents/claudecode.svg";
import codexIcon from "@/assets/agents/codex.svg";
import cursorIcon from "@/assets/agents/cursor.svg";
import grokIcon from "@/assets/agents/grok.svg";
import kimiIcon from "@/assets/agents/kimi.svg";
import type { SessionProvider } from "@/lib/session-provider";

const providerIcons: Record<SessionProvider, string> = {
  claude: claudeCodeIcon,
  codex: codexIcon,
  kimi: kimiIcon,
  cursor: cursorIcon,
  antigravity: antigravityIcon,
  grok: grokIcon,
};

export function AgentProviderIcon({ provider }: { provider: SessionProvider }) {
  return (
    <span
      aria-hidden="true"
      className="size-3.5 shrink-0 bg-current"
      data-slot="agent-provider-icon"
      style={{ mask: `url("${providerIcons[provider]}") center / contain no-repeat` }}
    />
  );
}
