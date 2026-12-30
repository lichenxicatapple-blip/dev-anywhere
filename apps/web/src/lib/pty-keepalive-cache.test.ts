import { describe, expect, it } from "vitest";
import { ptyEntryKey, touchPtyKeepAliveEntry, type PtyKeepAliveEntry } from "./pty-keepalive-cache";

describe("pty keep-alive cache", () => {
  it("touches by machine and session, keeping a deterministic visit order", () => {
    let entries: PtyKeepAliveEntry[] = [];
    for (const proxyId of ["a", "b", "a"]) {
      entries = touchPtyKeepAliveEntry(entries, { proxyId, sessionId: "same" });
    }
    expect(entries).toEqual([
      { proxyId: "a", sessionId: "same", touchedAt: 2 },
      { proxyId: "b", sessionId: "same", touchedAt: 1 },
    ]);
    expect(ptyEntryKey("a:b", "c")).not.toBe(ptyEntryKey("a", "b:c"));
  });

  it("evicts only the least recently viewed sibling on the ninth activation", () => {
    let entries: PtyKeepAliveEntry[] = [];
    for (const proxyId of ["a", "b", "c"]) {
      for (let i = 1; i <= 8; i++) {
        entries = touchPtyKeepAliveEntry(entries, { proxyId, sessionId: String(i) });
      }
    }
    const others = entries.filter((entry) => entry.proxyId !== "b");
    entries = touchPtyKeepAliveEntry(entries, { proxyId: "b", sessionId: "1" });
    entries = touchPtyKeepAliveEntry(entries, { proxyId: "b", sessionId: "9" });
    expect(entries).toHaveLength(24);
    expect(
      entries.filter((entry) => entry.proxyId === "b").map((entry) => entry.sessionId),
    ).toEqual(["1", "3", "4", "5", "6", "7", "8", "9"]);
    expect(entries.filter((entry) => entry.proxyId !== "b")).toEqual(others);
  });
});
