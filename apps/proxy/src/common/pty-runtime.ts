import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { delegationEnvironment } from "./delegation-identity.js";
import { ControlErrorCode, type PtySemanticState } from "@dev-anywhere/shared";
import { defaultShell, normalizeProcessEnvironment } from "./executable.js";
import { prepareCommandLaunch } from "./command-launch.js";
import type { CodexTerminalDirectory } from "./codex-terminal-directory.js";
import { buildTerminalShellCommand } from "./terminal-shell-integration.js";
import { terminalLogger as log } from "./logger.js";
import {
  classifyCodexActiveWriterError,
  sanitizeProviderErrorTail,
} from "./codex-session-conflict.js";
import { extractOscSignals, OscWorkingDirectoryTracker } from "./osc-extractor.js";
import { PtySemanticTracker, type PtySemanticMeta } from "./pty-semantic-tracker.js";
import { PtyRenderSequencer, type PtySnapshot } from "./pty-render-sequencer.js";
import {
  createCodexXtermHistoryCompat,
  type CodexXtermHistoryCompat,
} from "./codex-xterm-history-compat.js";
import { PtySynchronizedOutputCoalescer } from "./pty-synchronized-output-coalescer.js";
import { createPtyInputCompat } from "./pty-input-compat.js";
import { withPtyLocaleFallback } from "./pty-locale.js";
import {
  ANTIGRAVITY_PROVIDER,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  CURSOR_PROVIDER,
  GROK_PROVIDER,
  KIMI_PROVIDER,
  type ProviderAdapter,
  type ProviderHookContext,
  type ProviderId,
} from "../providers/index.js";

const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  claude: CLAUDE_PROVIDER,
  codex: CODEX_PROVIDER,
  kimi: KIMI_PROVIDER,
  cursor: CURSOR_PROVIDER,
  antigravity: ANTIGRAVITY_PROVIDER,
  grok: GROK_PROVIDER,
};

export interface PtyRuntimeExit {
  exitCode: number;
  errorTail?: string;
  runtimeError?:
    | { errorCode: typeof ControlErrorCode.SESSION_ALREADY_ACTIVE; nativeSessionId: string }
    | { errorCode: typeof ControlErrorCode.PROCESS_START_FAILED; error: string };
}

interface PtyRuntimeBaseOptions {
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
  env: NodeJS.ProcessEnv;
}

export type PtyRuntimeOptions = PtyRuntimeBaseOptions &
  (
    | { kind: "terminal"; shell?: string }
    | {
        kind: "agent";
        provider: ProviderId;
        args: string[];
        permissionMode?: string;
        nativeSessionId?: string;
        codexDirectory?: CodexTerminalDirectory;
        hook?: ProviderHookContext;
      }
  );

export interface PtyRuntimeEvents {
  output: (data: string, outputSeq: number) => void;
  resize: (cols: number, rows: number, outputSeq: number) => void;
  title: (title: string) => void;
  cwd: (cwd: string) => void;
  semantic: (state: PtySemanticState, seq: number, meta?: PtySemanticMeta) => void;
  exit: (event: PtyRuntimeExit) => void;
}

export { buildHostedPtyArgs } from "../cli-args.js";

// Hosted children see our headless xterm. A borrowed host identity can disable native
// program status reports (notably inside tmux or when launched from an IDE).
const HOST_TERMINAL_ENV = new Set([
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "ITERM_SESSION_ID",
  "ITERM_PROFILE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "WEZTERM_PANE",
  "WEZTERM_EXECUTABLE",
  "GHOSTTY_RESOURCES_DIR",
  "KITTY_WINDOW_ID",
  "VTE_VERSION",
  "KONSOLE_VERSION",
  "TERMINAL_EMULATOR",
  "WT_SESSION",
  "REX_SESSION",
  "REX_BLOCK",
  "HC_TERMINAL_ID",
]);

export function normalizePtyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    withPtyLocaleFallback(normalizeProcessEnvironment(env)),
  )) {
    if (HOST_TERMINAL_ENV.has(process.platform === "win32" ? key.toUpperCase() : key)) continue;
    if (value !== undefined) result[key] = value;
  }
  delete result.NO_COLOR;
  if (result.CLICOLOR === "0") delete result.CLICOLOR;
  result.TERM = "xterm-256color";
  result.COLORTERM = "truecolor";
  result.CLICOLOR = "1";
  return result;
}

/** Owns one PTY and its canonical screen independently of any Proxy connection. */
export class PtyRuntime {
  private child: IPty | null = null;
  private childExit: Promise<void> = Promise.resolve();
  private resolveChildExit: (() => void) | null = null;
  private readonly renderSequencer: PtyRenderSequencer;
  private readonly synchronizedOutput: PtySynchronizedOutputCoalescer;
  private readonly xtermHistoryCompat: CodexXtermHistoryCompat | null;
  private readonly semantics?: PtySemanticTracker;
  private readonly inputCompat: ReturnType<typeof createPtyInputCompat>;
  private closed = false;
  private started = false;
  private stateSeq = 0;
  private outputTail = "";
  private compatReported = false;
  private readonly workingDirectoryTracker = new OscWorkingDirectoryTracker();

  constructor(
    private readonly options: PtyRuntimeOptions,
    private readonly events: PtyRuntimeEvents,
  ) {
    this.inputCompat = createPtyInputCompat(
      options.kind === "agent" ? options.provider : undefined,
    );
    const directory = options.kind === "agent" ? options.codexDirectory : undefined;
    if (options.kind === "agent") {
      this.semantics = new PtySemanticTracker(
        options.provider,
        (state, meta) => this.events.semantic(state, ++this.stateSeq, meta),
        (title) => this.events.title(title),
      );
    }
    const respond = (data: string) => {
      if (!this.closed) this.child?.write(data);
    };
    this.renderSequencer = new PtyRenderSequencer({
      ...options,
      onTitleChange: directory
        ? (title) => directory.observeTitle(title, this.events.cwd)
        : undefined,
      onDefaultColorResponse: respond,
      programStatus: this.semantics?.programStatus(respond) ?? { onQueryResponse: respond },
    });
    this.xtermHistoryCompat = createCodexXtermHistoryCompat(
      options.kind === "agent" ? options.provider : null,
      options.rows,
      options.env,
    );
    this.synchronizedOutput = new PtySynchronizedOutputCoalescer({
      emit: (data) => {
        const seq = this.renderSequencer.write(data);
        if (seq !== null) this.events.output(data, seq);
      },
      onOverflow: (event) =>
        log.warn(
          { sessionId: options.sessionId, ...event },
          "PTY synchronized-output transaction exceeded buffer limit; streaming remainder",
        ),
    });
  }

  start(): number {
    if (this.started || this.closed)
      throw new Error("PTY runtime has already been started or disposed");
    this.started = true;
    const options = this.options;
    const env = {
      ...options.env,
      ...delegationEnvironment(options.kind === "agent" ? options.sessionId : undefined),
      DEV_ANYWHERE_ATTACH_SESSION: options.sessionId,
    };
    const command =
      options.kind === "terminal"
        ? buildTerminalShellCommand(options.shell ?? defaultShell(env), env)
        : PROVIDERS[options.provider].buildTerminalCommand(
            {
              args: options.codexDirectory?.launchArgs(options.args) ?? options.args,
              cwd: options.cwd,
              permissionMode: options.permissionMode,
              hook: options.hook,
            },
            env,
          );
    const launch = prepareCommandLaunch(
      command.command,
      command.args,
      command.env,
      process.platform,
      options.cwd,
    );
    let child: IPty;
    try {
      child = pty.spawn(launch.command, launch.ptyArgs ?? launch.args, {
        // Keep synchronized VT redraws intact; node-pty ships the DLL for x64/arm64.
        ...(process.platform === "win32" && ["x64", "arm64"].includes(process.arch)
          ? { useConptyDll: true }
          : {}),
        name: "xterm-256color",
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: normalizePtyEnv(launch.env),
      });
    } catch (error) {
      this.dispose();
      throw error;
    }
    this.child = child;
    this.childExit = new Promise<void>((resolve) => {
      this.resolveChildExit = resolve;
    });
    child.onData((data) => this.handleData(data));
    child.onExit(({ exitCode, signal }) => {
      // Disposal stops application work immediately; public PTY close may arrive later.
      this.resolveChildExit?.();
      this.resolveChildExit = null;
      if (this.closed) return;
      const code = signal ? 128 + signal : exitCode;
      const errorTail = code === 0 ? "" : sanitizeProviderErrorTail(this.outputTail);
      const activeWriter =
        code !== 0 && options.kind === "agent" && options.provider === "codex"
          ? classifyCodexActiveWriterError(this.outputTail)
          : null;
      const nativeSessionId =
        activeWriter?.threadId ??
        (code !== 0 &&
        options.kind === "agent" &&
        options.provider === "codex" &&
        /already has an active writer/i.test(this.outputTail)
          ? options.nativeSessionId
          : undefined);
      const event: PtyRuntimeExit = {
        exitCode: code,
        ...(errorTail ? { errorTail } : {}),
        ...(nativeSessionId
          ? {
              runtimeError: { errorCode: ControlErrorCode.SESSION_ALREADY_ACTIVE, nativeSessionId },
            }
          : {}),
      };
      this.flushPendingOutput();
      if (this.semantics) {
        this.events.semantic("turn_complete", ++this.stateSeq, { source: "authoritative" });
      }
      this.dispose();
      this.events.exit(event);
    });
    log.info(
      {
        sessionId: options.sessionId,
        kind: options.kind,
        pid: child.pid,
        command: command.command,
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows,
      },
      "PTY runtime started",
    );
    return child.pid;
  }

  write(data: string): void {
    if (!this.child || this.closed) return;
    this.semantics?.onInput(data);
    this.child.write(this.inputCompat.encodeRemote(data));
  }

  resize(cols: number, rows: number): void {
    if (!this.child || this.closed) return;
    this.flushPendingOutput();
    this.xtermHistoryCompat?.setTerminalRows(rows);
    const seq = this.renderSequencer.resize(cols, rows);
    if (seq === null) return;
    this.events.resize(cols, rows, seq);
    this.child.resize(cols, rows);
  }

  snapshot(callback: (snapshot: PtySnapshot) => void): void {
    if (!this.closed) this.renderSequencer.captureSnapshot(callback);
  }

  setApprovalWaiting(waiting: boolean): void {
    if (this.semantics) this.semantics.approvalWaiting = waiting;
  }

  replaySemanticState(): void {
    if (!this.closed) this.semantics?.replay();
  }

  terminate(): Promise<void> {
    if (this.closed) return this.childExit;
    const child = this.child;
    this.dispose();
    try {
      child?.kill();
    } catch {
      /* The owned child may already have exited. */
    }
    return this.childExit;
  }

  private handleData(data: string): void {
    if (this.closed) return;
    this.outputTail = `${this.outputTail}${data}`.slice(-8_192);
    const previousRewrites = this.xtermHistoryCompat?.stats.rewrittenTransactions ?? 0;
    this.synchronizedOutput.push(this.xtermHistoryCompat?.push(data) ?? data);
    const stats = this.xtermHistoryCompat?.stats;
    if (stats && stats.rewrittenTransactions !== previousRewrites) {
      log[this.compatReported ? "debug" : "info"](
        { sessionId: this.options.sessionId, ...stats },
        "Codex xterm history transaction rewritten",
      );
      this.compatReported = true;
    }
    const provider = this.options.kind === "agent" ? this.options.provider : undefined;
    const oscSignal = extractOscSignals(
      data,
      provider,
      this.options.kind === "agent" && !!this.options.codexDirectory,
    );
    if (this.semantics) this.semantics.onOutput(data, oscSignal);
    else if (oscSignal?.title) this.events.title(oscSignal.title);
    const cwd = this.workingDirectoryTracker.push(data);
    if (cwd) this.events.cwd(cwd);
  }

  private flushPendingOutput(): void {
    this.synchronizedOutput.push(this.xtermHistoryCompat?.flush() ?? "");
    this.synchronizedOutput.flush();
  }

  private dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.options.kind === "agent") this.options.codexDirectory?.dispose();
    this.semantics?.stop();
    this.synchronizedOutput.push(this.xtermHistoryCompat?.flush() ?? "");
    this.synchronizedOutput.dispose();
    this.renderSequencer.dispose();
    this.child = null;
  }
}
