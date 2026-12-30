import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { buildHostedPtyArgs } from "../cli-args.js";
import { PROFILE_NAME, tildify } from "../common/paths.js";
import type { AttachSession } from "../ipc/attach-protocol.js";

// Session names and paths may come from another client. Only the PTY byte stream owns VT controls.
function plain(value: string): string {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
}

function program(session: AttachSession): string {
  return session.kind === "terminal" ? (session.shellFamily ?? "shell") : session.provider;
}

export function sessionTitle(session: AttachSession): string {
  return plain(session.name ?? "").trim() || program(session);
}

function quote(value: string): string {
  const safe = plain(value);
  if (/^[\w./-]+$/u.test(safe)) return safe;
  return "'" + safe.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
}

export function resumeHint(session: AttachSession): string {
  const nativeId = session.claudeSessionId || session.historySessionId;
  const args = buildHostedPtyArgs(session.provider, nativeId ? quote(nativeId) : "原生会话ID");
  const profile = PROFILE_NAME === "default" ? "" : ` --profile ${PROFILE_NAME}`;
  const command = `dev-anywhere${profile} ${session.provider} ${args.join(" ")}`;
  const placeholder = nativeId ? "" : "请将「原生会话ID」替换为对应的历史 ID。";
  return `${sessionTitle(session)} (${session.id.slice(0, 8)}) 是对话模式，无终端画面。结束原对话后可用原生 CLI 续接。${placeholder}\n  cd ${quote(session.cwd)}\n  ${command}`;
}

function clip(value: string, width: number): string {
  let out = "";
  // Reserve two cells for wide characters. Keep the cursor on one line even with CJK names.
  for (const char of value) {
    width -= char.codePointAt(0)! > 0xff ? 2 : 1;
    if (width < 1) return out + "…";
    out += char;
  }
  return out;
}

export function sessionRow(session: AttachSession, width = Infinity): string {
  const source = session.ptyOwner === "local-terminal" ? "local" : "web";
  const mode =
    session.mode === "json"
      ? "json · 对话模式，无终端画面"
      : session.attachable
        ? source
        : `${source} · 终端未连接`;
  const info = `${session.id.slice(0, 8)}  ${program(session)}  ${session.state}  ${mode}`;
  const title = clip(sessionTitle(session), Math.max(8, (width - info.length) / 2));
  return clip(`${info}  ${title}  ${plain(tildify(session.cwd))}`, width);
}

export function resolveAttachTarget(sessions: AttachSession[], target: string): AttachSession {
  const exact = sessions.find((s) => s.id === target);
  let candidates = exact ? [exact] : sessions.filter((s) => s.id.startsWith(target));
  if (!candidates.length) {
    candidates = sessions.filter((s) => s.name?.toLowerCase() === target.toLowerCase());
  }
  if (!candidates.length) throw new Error(`找不到会话 ${plain(target)}，请用 attach --list 查看。`);
  if (candidates.length > 1) {
    throw new Error(
      `匹配到多个会话，请指定更长的 ID：\n${candidates.map((s) => sessionRow(s)).join("\n")}`,
    );
  }
  const session = candidates[0];
  if (session.mode === "json") throw new Error(resumeHint(session));
  if (!session.attachable) throw new Error("会话的终端尚未连接，请稍后重试。");
  return session;
}

export function selectAttachSession(
  sessions: AttachSession[],
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
): Promise<AttachSession | undefined> {
  if (!sessions.length) throw new Error("当前没有活跃会话。");
  const available = sessions.filter((s) => s.attachable);
  if (!available.length) {
    const hints = sessions.filter((s) => s.mode === "json").map(resumeHint);
    throw new Error(["没有可挂载的终端。", ...hints].join("\n"));
  }
  const entries = [...available, ...sessions.filter((s) => !s.attachable)];
  return new Promise((resolve) => {
    let selected = 0;
    let lines = 0;
    const keys = new PassThrough();
    const clear = () => `\r${lines ? `\x1b[${lines}A` : ""}\x1b[J`;
    function render() {
      const width = Math.max(1, stdout.columns - 4);
      const count = Math.max(1, stdout.rows - 1);
      const start = Math.max(0, selected + 1 - count);
      const rows = entries.slice(start, start + count).map((session, i) => {
        const row = sessionRow(session, width);
        if (start + i === selected) return `\x1b[1;36m❯ ${row}\x1b[0m`;
        return session.attachable ? `  ${row}` : `\x1b[2m  ${row}\x1b[0m`;
      });
      const hint = clip("↑/↓ 选择 · Enter 挂载 · Ctrl+] 脱离 · Esc 取消", stdout.columns - 1);
      stdout.write(clear() + rows.join("\r\n") + "\r\n" + hint);
      lines = rows.length;
    }
    function finish(session?: AttachSession) {
      keys.off("keypress", keypress);
      stdin.unpipe(keys);
      keys.destroy();
      restore();
      stdout.off("resize", render);
      stdout.write(clear());
      resolve(session);
    }
    function keypress(_text: string, key: Key) {
      if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c")) {
        finish();
      } else if (key.name === "return" || key.name === "enter") {
        finish(available[selected]);
      } else if (key.name === "up" || key.name === "k" || key.name === "down" || key.name === "j") {
        const delta = key.name === "up" || key.name === "k" ? -1 : 1;
        selected = (selected + delta + available.length) % available.length;
        render();
      }
    }
    const restore = rawInput(stdin, () => finish());
    emitKeypressEvents(keys);
    keys.on("keypress", keypress);
    stdout.on("resize", render);
    render();
    stdin.pipe(keys);
  });
}

export function rawInput(stdin: NodeJS.ReadStream, stop: () => void, onClosed = stop) {
  if (stdin.isTTY) stdin.setRawMode(true);
  const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
  for (const signal of signals) process.on(signal, stop);
  stdin.on("end", onClosed);
  stdin.on("error", onClosed);
  stdin.on("close", onClosed);
  return () => {
    for (const signal of signals) process.off(signal, stop);
    stdin.off("end", onClosed);
    stdin.off("error", onClosed);
    stdin.off("close", onClosed);
    stdin.pause();
    if (stdin.isTTY) {
      try {
        stdin.setRawMode(false);
      } catch {
        // The controlling TTY may already have disappeared on SIGHUP.
      }
    }
  };
}
