import type { Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import xterm from "@xterm/headless";
import { describe, expect, it, vi } from "vitest";
import { attachTerminal, ownSessions } from "#src/attach.js";
import { attachLine, type AttachSession } from "#src/ipc/attach-protocol.js";
import {
  resolveAttachTarget,
  resumeHint,
  selectAttachSession,
  sessionRow,
} from "#src/terminal/attach-selector.js";

const a: AttachSession = {
  id: "abcdefgh1",
  kind: "agent",
  mode: "pty",
  name: "Red",
  provider: "codex",
  ptyOwner: "proxy-hosted",
  cwd: "/dir/a",
  state: "working",
  updatedAt: 2,
  createdAt: 1,
  attachable: true,
};
const b: AttachSession = {
  ...a,
  id: "abcdefgi2",
  name: "Blue",
  cwd: "/dir/b",
  ptyOwner: "local-terminal",
  state: "waiting_approval",
};
const chat: AttachSession = {
  ...a,
  id: "json-only",
  mode: "json",
  ptyOwner: undefined,
  name: "Chat",
  attachable: false,
  cwd: "/my project",
  historySessionId: "native",
};

function tty() {
  const input = new PassThrough();
  const output = new PassThrough();
  const raw = vi.fn();
  const stdin = Object.assign(input, {
    isTTY: true,
    setRawMode: raw,
  }) as unknown as NodeJS.ReadStream;
  const stdout = Object.assign(output, {
    isTTY: true,
    columns: 100,
    rows: 25,
  }) as unknown as NodeJS.WriteStream;
  let text = "";
  output.on("data", (data) => (text += data.toString()));
  return { input, stdin, stdout, raw, text: () => text };
}

describe("attach targets", () => {
  it("prefers exact IDs, then case-sensitive prefixes, then case-insensitive names", () => {
    const exact = { ...b, id: "ab", name: a.id };
    const byName = { ...a, id: "other", name: "abcdefgh" };
    const sessions = [a, b, exact, byName];
    expect(resolveAttachTarget(sessions, "ab")).toBe(exact);
    expect(resolveAttachTarget(sessions, a.id)).toBe(a);
    expect(resolveAttachTarget(sessions, "abcdefgh")).toBe(a);
    expect(resolveAttachTarget(sessions, "bLUe")).toBe(b);
    expect(() => resolveAttachTarget(sessions, "ABC")).toThrow(/找不到/);
    expect(() => resolveAttachTarget([{ ...a, attachable: false }], a.id)).toThrow(/尚未连接/);
  });

  it("shows candidates including directories on either ambiguity", () => {
    for (const target of ["abc", "RED"]) {
      expect(() => resolveAttachTarget([a, { ...b, name: "red" }], target)).toThrow(
        /abcdefgh.*Red.*\/dir\/a\nabcdefgi.*red.*\/dir\/b/,
      );
    }
  });

  it("blocks both environment markers and pre-upgrade PTY ancestors", () => {
    const self = ownSessions(
      {},
      { DEV_ANYWHERE_DELEGATE_SESSION: a.id, DEV_ANYWHERE_ATTACH_SESSION: b.id },
    );
    expect(self).toEqual(new Set([a.id, b.id]));
    expect(ownSessions({ [a.id]: process.ppid }, {})).toEqual(new Set([a.id]));
  });

  it("explains native JSON resumption and sanitizes display metadata", () => {
    expect(() => resolveAttachTarget([chat], chat.id)).toThrow(
      /对话模式.*无终端画面.*\n\s+cd '\/my project'\n\s+dev-anywhere.*codex resume native/,
    );
    expect(resumeHint({ ...chat, provider: "claude", claudeSessionId: "latest" })).toContain(
      "claude --resume latest",
    );
    expect(resumeHint({ ...chat, provider: "kimi" })).toContain("kimi --session native");
    expect(sessionRow({ ...a, name: "a\x1b[2Jb\nc" })).toContain("ab c");
  });
});

describe("attach selector", () => {
  it.each(["\x1b[B", "j", "\x1b[A", "k"])(
    "visits only available PTYs with %j and clears the temporary display",
    async (key) => {
      const t = tty();
      const selected = selectAttachSession([chat, a, b], t.stdin, t.stdout);
      const display = stripVTControlCharacters(t.text());
      expect(display).toContain("❯ abcdefgh  codex  working  web");
      expect(display).toContain("waiting_approval  local");
      expect(display.indexOf("Blue")).toBeLessThan(display.indexOf("对话模式"));
      expect(display).toContain("↑/↓ 选择  Enter 挂载  Ctrl+] 退出  Esc 取消");
      t.input.write(key + "\r");
      await expect(selected).resolves.toBe(b);
      expect(t.raw.mock.calls).toEqual([[true], [false]]);
      expect(t.text()).toMatch(/\[3A.*\[J$/);
      expect(t.stdout.listenerCount("resize")).toBe(0);
    },
  );

  it.each(["q", "\x03", "\x1b"])("cancels with %j", async (key) => {
    const t = tty();
    const selected = selectAttachSession([a], t.stdin, t.stdout);
    t.input.write(key);
    await expect(selected).resolves.toBeUndefined();
    expect(t.raw).toHaveBeenLastCalledWith(false);
    expect(t.text()).toMatch(/\[1A.*\[J$/);
  });

  it("explains empty and JSON-only lists without taking over stdin", () => {
    const t = tty();
    expect(() => selectAttachSession([], t.stdin, t.stdout)).toThrow(/没有活跃/);
    expect(() => selectAttachSession([chat], t.stdin, t.stdout)).toThrow(/codex resume native/);
    expect(t.raw).not.toHaveBeenCalled();
  });
});

describe("attached terminal", () => {
  function open(screen: string | null = "\x1b[?1049h\x1b[?25l\x1b[?1003h", splashMs = 0) {
    const t = tty();
    const sent: { type: string; data?: string }[] = [];
    const transport = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        sent.push(JSON.parse(chunk.toString()));
        done();
      },
    });
    const socket = Object.assign(transport, {
      destroySoon: () => transport.end(),
    }) as unknown as Socket;
    const status = attachTerminal(socket, a, t.stdin, t.stdout, splashMs);
    const receive = (part: string | Buffer) => socket.emit("data", Buffer.from(part));
    function frame(type: "snapshot" | "output", data: string | Buffer) {
      receive(attachLine({ type, bytes: Buffer.byteLength(data) }));
      if (data.length) receive(data);
    }
    if (screen !== null) frame("snapshot", screen);
    const typed = () =>
      sent
        .slice(1)
        .map((m) => m.data)
        .join("");
    return { ...t, socket, sent, status, receive, frame, typed };
  }

  function expectReset(t: ReturnType<typeof open>) {
    expect(t.raw.mock.calls).toEqual([[true], [false]]);
    for (const mode of [
      "[<u",
      "[?1000l",
      "[?1002l",
      "[?1003l",
      "[?1006l",
      "[?1004l",
      "[?2004l",
      "[?1l",
      "[?6l",
      "[?7h",
      ">",
      "[?1049l",
      "[0m",
      "[?25h",
    ]) {
      expect(t.text()).toContain("\x1b" + mode);
    }
    expect(t.text()).toContain("\x1b[?1049l\x1b[0m\x1b[?25h");
    expect(t.stdin.listenerCount("data")).toBe(0);
    expect(t.socket.listenerCount("drain")).toBe(0);
    expect(t.stdout.listenerCount("resize")).toBe(0);
  }

  it("forwards split UTF-8, CSI and Ctrl+C, then detaches immediately at the first Ctrl+]", async () => {
    const t = open();
    expect(t.sent[0]).toMatchObject({ type: "open", sessionId: a.id, cols: 100, rows: 25 });
    for (const byte of Buffer.from("中文\x1b[1;5A\x03")) t.input.write(Buffer.of(byte));
    expect(t.raw).toHaveBeenCalledTimes(1);
    t.input.write("tail\x1dignored");
    expectReset(t);
    expect(t.typed()).toBe("中文\x1b[1;5A\x03tail");
    await expect(t.status).resolves.toContain("后台继续运行");
  });

  it("only reads input after the entire snapshot and respects backpressure both ways", async () => {
    const t = open(null);
    t.receive(attachLine({ type: "snapshot", bytes: 2 }));
    t.receive("a");
    t.input.write("queued");
    t.socket.emit("drain");
    expect(t.stdin.listenerCount("data")).toBe(0);
    expect(t.stdin.isPaused()).toBe(true);
    expect(t.typed()).toBe("");
    t.receive("b");
    await vi.waitFor(() => expect(t.typed()).toBe("queued"));

    const write = t.socket.write.bind(t.socket);
    vi.spyOn(t.socket, "write").mockImplementationOnce((chunk) => {
      write(chunk);
      return false;
    });
    t.input.write("1");
    expect(t.stdin.isPaused()).toBe(true);
    t.input.write("2");
    expect(t.typed()).toBe("queued1");
    t.socket.emit("drain");
    await vi.waitFor(() => expect(t.typed()).toBe("queued12"));
    vi.spyOn(t.stdout, "write").mockReturnValueOnce(false);
    t.frame("output", "next");
    expect(t.socket.isPaused()).toBe(true);
    t.stdout.emit("drain");
    expect(t.socket.isPaused()).toBe(false);
    t.input.write("\x1d");
    await t.status;
    t.socket.emit("drain");
    expect(t.stdin.isPaused()).toBe(true);
    expectReset(t);
  });

  it.each(["end", "error", "close"])("does not claim a clean detach on stdin %s", async (event) => {
    for (const screen of [null, ""]) {
      const t = open(screen);
      t.stdin.emit(event);
      await expect(t.status).rejects.toThrow(/输入已关闭/);
      expect(t.socket.destroyed).toBe(true);
      expect(t.raw).toHaveBeenLastCalledWith(false);
      if (screen !== null) expectReset(t);
    }
  });

  it("rejects an incomplete handshake even if Ctrl+] was typed before the error", async () => {
    const t = open(null);
    t.input.write("\x1d");
    t.receive(attachLine({ type: "error", code: "terminal_unavailable" }));
    await expect(t.status).rejects.toThrow(/尚未连接/);
    expect(t.typed()).toBe("");
    expect(t.text()).toBe("");
    expect(t.raw).toHaveBeenLastCalledWith(false);
  });

  it.each(["\x1d", "\x1b[93;5u", "\x1b[29;5u"])(
    "passes literal paste content and detaches outside it with split %j",
    async (chord) => {
      const t = open("");
      const pasted = "\x1b[200~A\x1dB\x1b[93;5u\x1b[29;5u中\x1b[201~";
      for (const byte of Buffer.from(pasted + "\x1b[93;4u" + chord)) {
        t.input.write(Buffer.of(byte));
      }
      expectReset(t);
      expect(t.typed()).toBe(pasted + "\x1b[93;4u");
      await expect(t.status).resolves.toContain("后台继续运行");
    },
  );

  it("forwards a lone Escape and tracks slowly fragmented paste markers", async () => {
    vi.useFakeTimers();
    try {
      const t = open("");
      const data = "\x1b\x1b[200~\x1d\x1b[201~";
      for (const byte of data) {
        t.input.write(byte);
        vi.advanceTimersByTime(100);
      }
      expect(t.typed()).toBe(data);
      t.input.write("\x1d");
      await t.status;
      expectReset(t);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters only OSC 10/11 questions across frames, preserving arbitrary output bytes", async () => {
    const t = open("start\x1b]1");
    const before = t.text();
    const write = vi.spyOn(t.stdout, "write");
    const keep = "\x1b]10;#fff\x07\x1b]11;?;?\x07\x1b]12;?\x1b\\\x1b[6n";
    const probes = "0;?\x07\x1b]11;?\x1b\\\x1b]10;?\x1b\\\x1b]11;?\x07";
    const bytes = Buffer.concat([Buffer.from(keep + "中文"), Buffer.of(0, 0xff)]);
    for (const byte of Buffer.concat([Buffer.from(probes), bytes])) {
      t.frame("output", Buffer.of(byte));
    }
    expect(before).toBe("\x1b[H\x1b[2Jstart");
    expect(Buffer.concat(write.mock.calls.map(([chunk]) => Buffer.from(chunk)))).toEqual(bytes);
    t.input.write("\x1d");
    await t.status;
  });

  it.each([false, true])(
    "lets the remote own the alternate screen (detach in TUI: %s)",
    async (inTui) => {
      const host = new xterm.Terminal({ allowProposedApi: true });
      const t = open("shell" + (inTui ? "\x1b[?1049h\x1b[Hvim" : ""));
      let offset = 0;
      async function replay() {
        const text = t.text().slice(offset);
        offset += text.length;
        await new Promise<void>((done) => host.write(text, done));
      }
      const firstLine = () => host.buffer.active.getLine(0)?.translateToString(true);
      try {
        await replay();
        expect(host.buffer.active.type).toBe(inTui ? "alternate" : "normal");
        if (!inTui) {
          t.frame("output", "\x1b[?1049h\x1b[Hvim");
          await replay();
        }
        expect(firstLine()).toBe("vim");
        if (!inTui) {
          t.frame("output", "\x1b[?1049l");
          await replay();
          expect(firstLine()).toBe("shell");
        }
        t.frame("output", "\x1b[?6h\x1b[?7l");
        await replay();
        expect(host.modes).toMatchObject({ originMode: true, wraparoundMode: false });
        t.input.write("\x1d");
        await t.status;
        await replay();
        expect(host.buffer.active.type).toBe("normal");
        await new Promise<void>((done) => host.write("detached\r\n", done));
        expect(firstLine()).toBe("shell");
        expect(host.modes).toMatchObject({ originMode: false, wraparoundMode: true });
      } finally {
        host.dispose();
        if (!t.socket.writableEnded) t.input.write("\x1d");
      }
    },
  );

  it.each(["close", "error"])("restores modes exactly once on socket %s", async (event) => {
    const t = open();
    t.socket.emit(event);
    t.socket.emit("close");
    await expect(t.status).rejects.toThrow(/异常中断/);
    expectReset(t);
  });

  it("bounds large paste lines without losing code points at the split or forwarding Ctrl+]", async () => {
    const t = open();
    const text = "\x1b[200~" + "\x00".repeat(32_761) + "🧑‍💻".repeat(20_000) + "\x1b[201~";
    t.input.write(text + "\x1d");
    await t.status;
    const parts = t.sent.slice(1);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts)
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(256 * 1024);
    expect(parts.map((part) => part.data).join("")).toBe(text);
    expectReset(t);
  });

  it("shows the exit hint briefly before revealing the snapshot and skips immediately on input", async () => {
    vi.useFakeTimers();
    try {
      const delayed = open("hello", 700);
      delayed.frame("output", " world");
      expect(delayed.text()).toBe("\r\x1b[K按 Ctrl+] 退出");
      vi.advanceTimersByTime(699);
      expect(delayed.text()).toBe("\r\x1b[K按 Ctrl+] 退出");
      vi.advanceTimersByTime(1);
      expect(delayed.text()).toBe("\r\x1b[K按 Ctrl+] 退出\x1b[H\x1b[2Jhello world");
      delayed.input.write("\x1d");
      await expect(delayed.status).resolves.toBe("已退出 Red (abcdefgh)，后台继续运行");

      const skipped = open("prompt> ", 700);
      expect(skipped.text()).toBe("\r\x1b[K按 Ctrl+] 退出");
      skipped.input.write("ls\r");
      expect(skipped.text()).toBe("\r\x1b[K按 Ctrl+] 退出\x1b[H\x1b[2Jprompt> ");
      expect(skipped.typed()).toBe("ls\r");
      skipped.input.write("\x1d");
      await skipped.status;

      const earlyExit = open("secret", 700);
      expect(earlyExit.text()).toBe("\r\x1b[K按 Ctrl+] 退出");
      earlyExit.input.write("\x1d");
      await expect(earlyExit.status).resolves.toBe("已退出 Red (abcdefgh)，后台继续运行");
      expect(earlyExit.text()).toBe("\r\x1b[K按 Ctrl+] 退出\r\x1b[K");
      expect(earlyExit.raw.mock.calls).toEqual([[true], [false]]);

      const closedDuringSplash = open("final line", 700);
      closedDuringSplash.receive(
        attachLine({ type: "closed", reason: "session_exited", exitCode: 0 }),
      );
      await expect(closedDuringSplash.status).resolves.toBe("会话已结束（退出码 0）");
      expect(closedDuringSplash.text()).toContain("\x1b[H\x1b[2Jfinal line");
    } finally {
      vi.useRealTimers();
    }
  });
});
