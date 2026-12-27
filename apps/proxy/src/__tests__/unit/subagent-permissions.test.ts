import { describe, it, expect } from "vitest";
import { providerValues } from "@dev-anywhere/shared";
import {
  terminalPermission,
  tightenCeiling,
  effectivePermission,
} from "#src/common/subagent-permissions.js";
import { resolveCodexPermissionPolicy } from "#src/providers/codex.js";
import { resolveKimiAcpMode } from "#src/providers/kimi.js";
import { GROK_PROVIDER, ANTIGRAVITY_PROVIDER } from "#src/providers/index.js";

describe("subagent spawn ceilings", () => {
  it.each(providerValues)("uses standard approvals for a bare %s wrapper", (provider) => {
    for (const args of [[], ["--", "--yolo"], ["please", "--always-approve"]])
      expect(terminalPermission(provider, args)).toBe("default");
    expect(terminalPermission(provider, ["--unknown-permission=trusted"])).toBe("unresolved");
    expect(() => effectivePermission(provider, "unresolved", "claude", true)).toThrow(
      "permission_unresolved",
    );
  });
  it("parses flags without interpreting prompt data or unknown -c overrides", () => {
    expect(terminalPermission("claude", ["-c", "--permission-mode", "plan"])).toBe("plan");
    expect(
      terminalPermission("claude", ["--permission-mode=plan", "--dangerously-skip-permissions"]),
    ).toBe("unresolved");
    expect(terminalPermission("codex", ["-c", 'model="--yolo"', "-a", "on-request"])).toBe(
      "default",
    );
    expect(terminalPermission("codex", ["--config", 'approval_policy="never"'])).toBe("unresolved");
    expect(terminalPermission("codex", ["--dangerously-bypass-approvals-and-sandbox"])).toBe(
      "bypassPermissions",
    );
    expect(terminalPermission("codex", ["--yolo", "-s", "workspace-write"])).toBe("unresolved");
    expect(
      terminalPermission("codex", ["--sandbox=read-only", "-c", "sandbox_mode='workspace-write'"]),
    ).toBe("unresolved");
    expect(
      terminalPermission("codex", ["-c", "sandbox_mode='workspace-write'", "-a", "on-request"]),
    ).toBe("default");
    expect(terminalPermission("claude", ["--print", "--dangerously-skip-permissions"])).toBe(
      "default",
    );
    expect(terminalPermission("cursor", ["--mode=plan"])).toBe("plan");
    expect(terminalPermission("cursor", ["--yolo", "--yolo"])).toBe("bypassPermissions");
    expect(
      terminalPermission("claude", ["--permission-mode=auto", "--", "--permission-mode", "plan"]),
    ).toBe("auto");
    expect(terminalPermission("grok", ["--always-approve"])).toBe("bypassPermissions");
    expect(terminalPermission("antigravity", ["--dangerously-skip-permissions"])).toBe(
      "bypassPermissions",
    );
    expect(terminalPermission("antigravity", ["--mode", "accept-edits"])).toBe("acceptEdits");
    expect(terminalPermission("claude", ["-r", "sess-1", "--ide"])).toBe("default");
    expect(terminalPermission("antigravity", ["-c"])).toBe("default");
    expect(terminalPermission("kimi", ["-S", "sess-2"])).toBe("default");
    expect(tightenCeiling("default", "bypassPermissions")).toBe("default");
    expect(tightenCeiling("plan", "auto")).toBe("plan");
    expect(tightenCeiling("unresolved", "plan")).toBe("unresolved");
  });
  it("maps each of the 36 provider pairs without widening intermediate grants", () => {
    for (const from of providerValues)
      for (const to of providerValues) {
        for (const mode of ["auto", "acceptEdits"] as const)
          expect(effectivePermission(from, mode, to, false)).toBe(
            from === to && ["claude", "antigravity"].includes(to) ? mode : "default",
          );
        expect(effectivePermission(from, "bypassPermissions", to, false)).toBe("bypassPermissions");
        for (const plan of [true, false]) {
          const map = () => effectivePermission(from, plan ? "default" : "plan", to, plan);
          if (to === "codex" || to === "cursor" || to === "grok")
            expect(map).toThrow("permission_unmappable");
          else expect(map()).toBe("plan");
        }
      }
    expect(effectivePermission("claude", "dontAsk", "claude", false)).toBe("dontAsk");
    expect(() => effectivePermission("claude", "dontAsk", "cursor", false)).toThrow(
      "permission_unmappable",
    );
    expect(resolveCodexPermissionPolicy("subagent-default")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    for (const flag of ["--auto", "--yolo"]) {
      const mode = effectivePermission("kimi", terminalPermission("kimi", [flag]), "kimi", false);
      expect(resolveKimiAcpMode(mode)).toBe("default");
    }
    expect(
      resolveKimiAcpMode(effectivePermission("claude", "bypassPermissions", "kimi", false)),
    ).toBe("auto");
    const env = { GROK_BIN: process.execPath, AGY_BIN: process.execPath };
    for (const [provider, flag] of [
      [GROK_PROVIDER, "--always-approve"],
      [ANTIGRAVITY_PROVIDER, "--dangerously-skip-permissions"],
    ] as const) {
      expect(
        provider.buildJsonCommand({ permissionMode: "bypassPermissions" }, env).args,
      ).toContain(flag);
      expect(provider.buildJsonCommand({ permissionMode: "default" }, env).args).not.toContain(
        flag,
      );
    }
  });
});
