import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { startTerminal } from "#src/terminal.js";
import type { PtyManager } from "#src/terminal/pty-manager.js";

const local = vi.hoisted(() => ({
  writeRaw: vi.fn(),
  capture: vi.fn<(options: ConstructorParameters<typeof PtyManager>[0]) => void>(),
}));
const socket = Object.assign(new EventEmitter(), {
  writable: true,
  write: vi.fn<(data: string | Buffer) => void>(),
  end: vi.fn(),
});
vi.mock("#src/terminal/pty-manager.js", () => ({
  PtyManager: class {
    constructor(options: ConstructorParameters<typeof PtyManager>[0]) {
      local.capture(options);
    }
    start() {}
    writeRaw = local.writeRaw;
  },
}));
vi.mock("#src/terminal/tty.js", () => ({ readTtySize: () => ({ cols: 80, rows: 24 }) }));
vi.mock("#src/terminal/admission-client.js", () => ({ requestTerminalAdmission: vi.fn() }));
vi.mock("#src/terminal/serve-bootstrap.js", () => ({
  ensureService: async () => socket,
  waitForMessage: async () => ({ success: true, sessionId: "local-agent" }),
}));

it("drives local terminal IPC from parsed status without a following PTY chunk or keyboard event", async () => {
  vi.useFakeTimers();
  const original = process.listeners("SIGTERM");
  try {
    await startTerminal([], "grok");
    const { tap, onInput, onSessionExit } = local.capture.mock.calls[0][0];
    const semanticEvents = () =>
      socket.write.mock.calls
        .flatMap(([raw]) => (typeof raw === "string" ? [JSON.parse(raw)] : []))
        .filter((msg) => msg.type === "pty_semantic_event");
    const states = () => semanticEvents().map((msg) => msg.state);

    tap("\x1b]10;?\x07\x1b]7501;?\x1b");
    tap("\\\x1b]7501;state=working\x07");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(local.writeRaw.mock.calls).toEqual([["\x1b]7501;?\x1b\\"]]);
    expect(states()).toEqual(["working"]);
    tap("\x1b]7501;state=blocked:kind=permission\x07");
    await vi.advanceTimersByTimeAsync(1);
    onInput!("\x1b[A");
    onInput!("\t");
    onInput!("\r");
    tap("\x1b]0;spinner\x07");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(states()).toEqual(["working", "approval_wait"]);
    tap("\x1b]7501;state=done\x07");
    await vi.advanceTimersByTimeAsync(5_000);
    tap("\x1b]7501;state=working\x07");
    await vi.advanceTimersByTimeAsync(5_000);
    tap("\x1b]7501;state=idle\x07");
    await vi.advanceTimersByTimeAsync(1);
    expect(states()).toEqual([
      "working",
      "approval_wait",
      "turn_complete",
      "working",
      "turn_complete",
    ]);
    onInput!("\r");
    expect(states().at(-1)).toBe("working");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(states().at(-1)).toBe("turn_complete");
    expect(
      semanticEvents()
        .filter((msg) => msg.state === "turn_complete")
        .map((msg) => msg.source),
    ).toEqual(["authoritative", "authoritative", "idle_timeout"]);
    onSessionExit!(0);
    expect(socket.end).toHaveBeenCalledOnce();
  } finally {
    for (const listener of process.listeners("SIGTERM")) {
      if (!original.includes(listener)) process.off("SIGTERM", listener);
    }
    vi.useRealTimers();
  }
});
