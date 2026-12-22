import type { Socket } from "node:net";
import { launchUnicodeAux } from "./mac-aux-channel.js";
import { createInterface } from "node:readline";
import type { RemoteDesktopUnicodeInput } from "@dev-anywhere/shared";
import { DesktopError } from "./adapter.js";

type State = RemoteDesktopUnicodeInput;
type Operation = "preflight" | "request" | "type";
type Pending = { resolve: (ok: boolean) => void; timer: NodeJS.Timeout };
const CHECK_MS = 1500;
const WINDOW_MS = 30_000;

// A generation owns just the event-poster. Replacing it never touches RFB,
// the encoder, or a lease. The only retained request data is an opaque id.
export class MacUnicodeInput {
  private channel?: Socket;
  private starting?: AbortController;
  private readonly pending = new Map<number, Pending>();
  private revision = 0;
  private serial = 0;
  private active = false;
  private monitor?: NodeJS.Timeout;
  private until = 0;
  private restartAt = Infinity;
  private state: State = "unavailable";

  constructor(
    private readonly tool: () => Promise<string>,
    private readonly consoleUUID: string,
    private readonly changed: (state: State) => void,
  ) {}

  get availability() {
    return this.state;
  }

  private setState(state: State) {
    if (state === this.state) return;
    this.state = state;
    if (state === "ready") this.restartAt = Infinity;
    this.changed(state);
  }

  resume() {
    if (this.active) return;
    this.active = true;
    this.until = Date.now() + WINDOW_MS;
    void this.launch();
  }

  pause() {
    this.active = false;
    this.restartAt = Infinity;
    this.stopChannel();
    this.state = "unavailable";
  }

  private stopChannel() {
    ++this.revision;
    clearTimeout(this.monitor);
    this.starting?.abort();
    this.starting = undefined;
    this.channel?.destroy();
    this.channel = undefined;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.resolve(false);
    }
    this.pending.clear();
  }

  private failed(proc: Socket) {
    if (this.channel !== proc) return;
    this.stopChannel();
    // macOS can ask the user to quit and reopen the authorized tool. Only
    // recheck permission, once, inside an explicit request's bounded window.
    if (this.active && Number.isFinite(this.restartAt) && Date.now() < this.until) {
      this.restartAt = Infinity;
      void this.launch();
    } else this.setState("unavailable");
  }

  private async launch() {
    const revision = this.revision;
    try {
      const file = await this.tool();
      if (revision !== this.revision) return;
      this.starting = new AbortController();
      const proc = await launchUnicodeAux(file, this.starting.signal);
      if (revision !== this.revision) return void proc.destroy();
      if (proc.destroyed) throw new Error("Input channel closed");
      this.starting = undefined;
      this.channel = proc;
      const failed = () => this.failed(proc);
      proc.once("error", failed);
      proc.once("close", failed);
      const lines = createInterface({ input: proc });
      lines.on("error", failed);
      lines.on("line", (line) => {
        if (this.channel !== proc) return;
        try {
          const { serial, state, ok } = JSON.parse(line);
          const item = this.pending.get(serial);
          if (
            !item ||
            typeof ok !== "boolean" ||
            (state !== "ready" && state !== "permission_required" && state !== "unavailable")
          )
            return failed();
          clearTimeout(item.timer);
          this.pending.delete(serial);
          this.setState(state);
          item.resolve(ok);
        } catch {
          failed();
        }
      });
      await this.call("preflight");
      if (revision === this.revision) this.schedule();
    } catch {
      if (revision !== this.revision) return;
      this.stopChannel();
      this.setState("unavailable");
    }
  }

  private schedule() {
    clearTimeout(this.monitor);
    if (!this.active || !this.channel || Date.now() >= this.until) return;
    this.monitor = setTimeout(() => {
      if (Date.now() > this.until) return;
      if (!this.pending.size) {
        if (Date.now() >= this.restartAt) {
          // A permission decision may remain cached in this process. Check
          // once in a fresh process, without re-posting any text or prompts.
          this.restartAt = Infinity;
          this.stopChannel();
          void this.launch();
          return;
        }
        void this.call("preflight");
      }
      this.schedule();
    }, CHECK_MS).unref();
  }

  private call(op: Operation, text?: string): Promise<boolean> {
    const proc = this.channel;
    if (!proc?.writable || this.pending.size >= 4) return Promise.resolve(false);
    const serial = ++this.serial;
    return new Promise((resolve) => {
      const fail = () => this.failed(proc);
      const timer = setTimeout(fail, op === "request" ? 4500 : 2000).unref();
      this.pending.set(serial, { timer, resolve });
      try {
        proc.write(
          JSON.stringify({ serial, consoleUUID: this.consoleUUID, op, text }) + "\n",
          (error) => {
            if (error) fail();
          },
        );
      } catch {
        fail();
      }
    });
  }

  async requestAccess() {
    if (!this.active || !this.channel) return false;
    if (this.state === "ready") return true;
    this.until = Date.now() + WINDOW_MS;
    this.restartAt = Date.now() + 9000;
    this.schedule();
    return this.call("request");
  }

  async type(text: string) {
    if (!this.active || this.state !== "ready")
      throw new DesktopError(
        this.state === "permission_required" ? "permission_required" : "text_unsupported",
      );
    const ok = await this.call("type", text);
    if (!ok)
      throw new DesktopError(
        this.availability === "permission_required" ? "permission_required" : "text_unsupported",
      );
    return true;
  }
}
