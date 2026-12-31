import { describe, expect, it, vi } from "vitest";
import { Osc7501Tracker } from "#src/common/pty-program-status.js";
import { PtyRenderSequencer, type PtySnapshot } from "#src/common/pty-render-sequencer.js";

const encode = (label: string) => Buffer.from(label).toString("base64");

describe("OSC 7501", () => {
  it("answers fragmented BEL and ST probes once without activating status tracking", async () => {
    const tracker = new Osc7501Tracker();
    const onQueryResponse = vi.fn();
    const onStatus = vi.fn();
    const terminal = new PtyRenderSequencer({
      rows: 24,
      cols: 80,
      programStatus: { tracker, onQueryResponse, onStatus },
    });
    const snapshot = () => new Promise<PtySnapshot>((resolve) => terminal.captureSnapshot(resolve));
    try {
      const bytes = Buffer.from("前\x1b]7501;?\x07中\x1b]7501;?\x1b\\后");
      for (const byte of bytes) terminal.write(Uint8Array.of(byte));
      expect((await snapshot()).data).toContain("前中后");
      expect(onQueryResponse.mock.calls).toEqual([["\x1b]7501;?\x1b\\"], ["\x1b]7501;?\x1b\\"]]);
      expect(tracker.isActive).toBe(false);
      expect(onStatus).not.toHaveBeenCalled();

      terminal.write("\x1b]7501;state=work");
      terminal.write("ing\x07\x1b]7501;state=blocked:kind=auth:msg=" + encode("请登录🔑") + "\x1b");
      terminal.write("\\");
      const barrier = snapshot();
      terminal.write("\x1b]7501;state=done\x07");
      await barrier;
      await snapshot();
      expect(onStatus.mock.calls).toEqual([
        [{ state: "working" }],
        [{ state: "approval_wait", meta: { tool: "auth", title: "请登录🔑" } }],
        [{ state: "turn_complete" }],
      ]);
      expect(tracker.isActive).toBe(true);
      expect(onQueryResponse).toHaveBeenCalledTimes(2);
    } finally {
      terminal.dispose();
    }
  });

  it("drops pending status callbacks when the terminal is disposed", async () => {
    vi.useFakeTimers();
    const onQueryResponse = vi.fn();
    const onStatus = vi.fn();
    const terminal = new PtyRenderSequencer({
      rows: 24,
      cols: 80,
      programStatus: { tracker: new Osc7501Tracker(), onQueryResponse, onStatus },
    });
    try {
      terminal.write("\x1b]7501;?\x07\x1b]7501;state=working\x07");
      terminal.dispose();
      await vi.advanceTimersByTimeAsync(10);
      expect(onQueryResponse).not.toHaveBeenCalled();
      expect(onStatus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores invalid states and deduplicates progress updates and repeated approvals", () => {
    const tracker = new Osc7501Tracker();
    for (const invalid of ["?", "state", "msg=working", "state=other", "state=idle="]) {
      expect(tracker.push(invalid)).toBeNull();
    }
    expect(tracker.isActive).toBe(false);
    expect(tracker.push("state=working:app=grok")).toEqual({ state: "working" });
    for (let i = 0; i < 100; i++) {
      expect(tracker.push("progress=" + i + ":state=working:msg=" + encode(String(i)))).toBeNull();
    }
    const title = "授权?";
    const blocked = "state=blocked:title=" + encode(title);
    expect(tracker.push(blocked + ":msg=%%%:kind=")).toEqual({
      state: "approval_wait",
      meta: { title },
    });
    expect(tracker.push(blocked + ":msg=/w==")).toBeNull();
    expect(tracker.push(blocked + ":kind=question")).toEqual({
      state: "approval_wait",
      meta: { title, tool: "question" },
    });
    const question = blocked + ":kind=question:msg=" + encode("Really?");
    expect(tracker.push(question)).toEqual({
      state: "approval_wait",
      meta: { title: "Really?", tool: "question" },
    });
    expect(tracker.push(question + ":progress=42")).toBeNull();
    expect(tracker.push("state=unknown")).toBeNull();
    expect(tracker.semanticState).toBe("approval_wait");
  });

  it("aggregates independent children until the last blocker or worker finishes", () => {
    const tracker = new Osc7501Tracker();
    tracker.push("state=working:id=");
    tracker.push("state=working:id=a:parent=");
    tracker.push("state=working:id=b:parent=a");
    for (const state of ["done", "error", "clear"]) {
      expect(tracker.push("state=" + state + ":id=b")).toBeNull();
      expect(tracker.semanticState).toBe("working");
    }
    tracker.push("id=a:state=blocked:kind=permission");
    tracker.push("state=blocked:id=b:kind=auth");
    expect(tracker.push("state=done")).toBeNull();
    expect(tracker.semanticState).toBe("approval_wait");
    expect(tracker.push("state=clear:id=a")).toEqual({
      state: "approval_wait",
      meta: { tool: "auth" },
    });
    tracker.push("state=working:id=c");
    expect(tracker.push("state=error:id=b")).toEqual({ state: "working" });
    expect(tracker.push("state=idle:id=c")).toEqual({ state: "turn_complete" });
    tracker.push("state=working:id=d");
    tracker.push("state=blocked:id=e");
    expect(tracker.push("state=clear:id=")).toEqual({ state: "turn_complete" });
    expect(tracker.isActive).toBe(true);
    expect(tracker.push("state=idle")).toBeNull();
    expect(tracker.push("state=idle", "working")).toEqual({ state: "turn_complete" });
  });

  it("evicts the oldest child at 64 records without evicting the main record", () => {
    const tracker = new Osc7501Tracker();
    tracker.push("state=working");
    tracker.push("state=blocked:id=first");
    for (let i = 1; i <= 62; i++) tracker.push("state=idle:id=" + i);
    expect(tracker.semanticState).toBe("approval_wait");
    expect(tracker.push("state=idle:id=62")).toBeNull();
    expect(tracker.push("state=done:id=63")).toEqual({ state: "working" });
    expect(tracker.push("state=clear")).toEqual({ state: "turn_complete" });

    tracker.push("state=blocked:id=oldest");
    for (let i = 1; i <= 63; i++) tracker.push("state=done:id=" + i);
    expect(tracker.push("state=idle")).toEqual({ state: "turn_complete" });
  });
});
