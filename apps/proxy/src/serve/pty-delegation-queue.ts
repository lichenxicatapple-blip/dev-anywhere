import type { Socket } from "node:net";
import { SessionState } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { PtyDelegationStore, type PendingPtyDelegation } from "./pty-delegation-store.js";
import { serializeRawPtyInput } from "./pty-input.js";
import { isPtyUserInput } from "./pty-input-activity.js";
import type { PermissionBroker } from "./permission-broker.js";
import type { SessionInfo, SessionManager } from "./session-manager.js";

const QUIET_MS = 4_000;
const BETWEEN_PASTES_MS = 250;
type Target = Extract<SessionInfo, { kind: "agent"; mode: "pty" }>;
export type PtyDelegationSubmission = Pick<
  PendingPtyDelegation,
  "messageId" | "deliveryId" | "prompt"
>;

interface Options {
  sessionManager: Pick<SessionManager, "getSession" | "getRuntimeSession">;
  terminalSockets: Map<string, Socket>;
  permissionBroker?: Pick<PermissionBroker, "listSession">;
  persistPath?: string;
  platform?: NodeJS.Platform;
}

interface Lane {
  // Monotonic, in-memory deadline. Never infer activity from a prompt's age or PTY output.
  notBefore: number;
  timer?: NodeJS.Timeout;
  cancelWrite?: () => void;
  awaitingRegister?: boolean;
}

function writable(socket?: Socket): socket is Socket {
  return !!socket?.writable && !socket.destroyed && !socket.writableEnded;
}

function frame(session: Target, prompt: string, platform = process.platform): string {
  const paste = prompt.replace(/\r\n|\n/g, "\r");
  // ConPTY + Codex can absorb the submit key into a fast paste. End flushes
  // it without adding text. Send paste and submit together in one IPC frame.
  const submit = platform === "win32" && session.provider === "codex" ? "\x1b[F\r" : "\r";
  return serializeRawPtyInput(session.id, `\x1b[200~${paste}\x1b[201~${submit}`);
}

function pending(session: Target, submission: PtyDelegationSubmission): PendingPtyDelegation {
  return {
    sessionId: session.id,
    sessionCreatedAt: session.createdAt,
    ...submission,
    enqueuedAt: Date.now(),
  };
}

export class PtyDelegationQueue {
  private readonly store: PtyDelegationStore;
  private readonly lanes = new Map<string, Lane>();
  private stopped = false;

  constructor(private readonly options: Options) {
    this.store = new PtyDelegationStore(options.persistPath, options.sessionManager);
  }

  private lane(id: string): Lane {
    let lane = this.lanes.get(id);
    if (!lane) {
      lane = { notBefore: 0 };
      this.lanes.set(id, lane);
    }
    return lane;
  }

  queuedDeliveryId(messageId: string) {
    return this.store.byMessage(messageId)?.deliveryId;
  }

  private awaitingApproval(session: Target): boolean {
    return (
      session.state === SessionState.WAITING_APPROVAL ||
      !!this.options.permissionBroker?.listSession(session.id).length
    );
  }

  private mustQueue(session: Target): boolean {
    const lane = this.lanes.get(session.id);
    return (
      !!this.store.head(session.id) ||
      !!lane?.cancelWrite ||
      (lane?.notBefore ?? 0) > performance.now() ||
      this.awaitingApproval(session)
    );
  }

  private availableSocket(session: Target): Socket | undefined {
    const socket = this.options.terminalSockets.get(session.id);
    if (
      this.stopped ||
      session.state === SessionState.TERMINATED ||
      this.lanes.get(session.id)?.awaitingRegister ||
      !writable(socket) ||
      !this.store.hasRoom(session.id)
    )
      return undefined;
    return socket;
  }

  canAccept(session: Target, submission?: PtyDelegationSubmission): boolean {
    if (!this.availableSocket(session)) return false;
    return (
      !this.mustQueue(session) || this.store.canAppend(submission && pending(session, submission))
    );
  }

  deliver(
    session: Target,
    submission: PtyDelegationSubmission,
  ): "delivered" | "target_unavailable" {
    const existing = this.store.byMessage(submission.messageId);
    if (existing) {
      return existing.deliveryId === submission.deliveryId && existing.sessionId === session.id
        ? "delivered"
        : "target_unavailable";
    }
    const socket = this.availableSocket(session);
    if (!socket) return "target_unavailable";
    if (!this.mustQueue(session)) {
      this.store.retryDirty();
      socket.write(frame(session, submission.prompt, this.options.platform));
      return "delivered";
    }
    const item = pending(session, submission);
    if (!this.store.append(item)) return "target_unavailable";
    if (this.store.head(session.id) === item) this.schedule(session.id);
    return "delivered";
  }

  recordInput(sessionId: string, data: string): void {
    if (this.stopped || !isPtyUserInput(data)) return;
    const session = this.options.sessionManager.getSession(sessionId);
    if (session?.kind !== "agent" || session.mode !== "pty") return;
    this.lane(sessionId).notBefore = performance.now() + QUIET_MS;
    this.schedule(sessionId);
  }

  onTerminalRegistered(sessionId: string): void {
    if (this.stopped) return;
    this.store.retryDirty();
    const lane = this.lanes.get(sessionId);
    lane?.cancelWrite?.();
    if (lane) lane.awaitingRegister = false;
    if (!this.store.head(sessionId)) return;
    // The worker replays semantic state after registration. A user may also
    // have continued typing after the last snapshot was saved.
    this.lane(sessionId).notBefore = performance.now() + QUIET_MS;
    this.schedule(sessionId);
  }

  onApprovalChange(sessionId: string): void {
    this.schedule(sessionId);
  }

  private schedule(id: string): void {
    if (this.stopped) return;
    const head = this.store.head(id);
    if (!head) return;
    const lane = this.lane(id);
    if (lane.timer) clearTimeout(lane.timer);
    lane.timer = undefined;
    if (lane.cancelWrite || lane.awaitingRegister) return;

    const socket = this.options.terminalSockets.get(id);
    if (!writable(socket)) return;

    const timer = setTimeout(
      () => {
        if (lane.timer !== timer || this.stopped) return;
        lane.timer = undefined;
        const session = this.options.sessionManager.getSession(id);
        if (
          this.options.terminalSockets.get(id) !== socket ||
          !writable(socket) ||
          session?.mode !== "pty" ||
          session.kind !== "agent" ||
          session.state === SessionState.TERMINATED ||
          session.createdAt !== head.sessionCreatedAt ||
          this.store.head(id) !== head ||
          this.awaitingApproval(session)
        )
          return;
        if (performance.now() < lane.notBefore) return this.schedule(id);
        this.flush(session, socket, lane, head);
      },
      Math.max(0, Math.ceil(lane.notBefore - performance.now())),
    ).unref();
    lane.timer = timer;
  }

  private flush(session: Target, socket: Socket, lane: Lane, head: PendingPtyDelegation): void {
    const id = session.id;
    // A write callback and drain can arrive in either order. Only the callback
    // commits the head. Both must complete before another paste can start.
    let written = false;
    let drained = false;
    let accepted: boolean | undefined;
    const cancel = () => {
      socket.off("close", failed);
      socket.off("error", failed);
      socket.off("drain", drain);
      if (lane.cancelWrite === cancel) lane.cancelWrite = undefined;
    };
    const failed = () => {
      if (lane.cancelWrite !== cancel) return;
      cancel();
      lane.awaitingRegister = true;
      serviceLogger.warn("PTY delegation write interrupted, waiting for terminal registration");
    };
    const advance = () => {
      if (
        lane.cancelWrite !== cancel ||
        !written ||
        accepted === undefined ||
        (!accepted && !drained)
      )
        return;
      cancel();
      if (!this.store.head(id)) return;
      lane.notBefore = Math.max(lane.notBefore, performance.now() + BETWEEN_PASTES_MS);
      this.schedule(id);
    };
    const drain = () => {
      drained = true;
      advance();
    };
    lane.cancelWrite = cancel;
    socket.once("close", failed);
    socket.once("error", failed);
    socket.once("drain", drain);
    try {
      accepted =
        socket.write(frame(session, head.prompt, this.options.platform), (error) => {
          if (lane.cancelWrite !== cancel || written) return;
          if (
            error ||
            !writable(socket) ||
            this.options.terminalSockets.get(id) !== socket ||
            this.store.head(id) !== head
          )
            return failed();
          written = true;
          this.store.remove(id, head);
          advance();
        }) !== false;
      advance();
    } catch {
      failed();
    }
  }

  private clear(id: string): void {
    const lane = this.lanes.get(id);
    if (lane?.timer) {
      clearTimeout(lane.timer);
      lane.timer = undefined;
    }
    lane?.cancelWrite?.();
    this.lanes.delete(id);
  }

  removeSession(id: string): void {
    if (this.stopped) return;
    this.clear(id);
    this.store.remove(id);
  }

  destroy(): void {
    this.stopped = true;
    for (const id of this.lanes.keys()) this.clear(id);
  }
}
