import {
  DevicePreviewInputAckSchema,
  type ControlMessage,
  type PreviewScope,
  type DesktopCipher,
} from "@dev-anywhere/shared";
import { samePreviewScope } from "./preview-scope";

type Ack = ControlMessage<"device_preview_input_ack">;
type Event = Pick<ControlMessage<"device_preview_input">, "grantEpoch" | "inputSeq" | "input">;
type Sequenced = { inputSeq: number; grantEpoch: number };
type Acknowledgement = Sequenced & { leaseId: string; scope: PreviewScope };
type Request<E, A> = {
  event: E;
  signal: AbortSignal;
  relay: () => Promise<A>;
  canRelay?: () => boolean;
  resolve: (ack: A) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

const MAX_PENDING = 32;
const DIRECT_ACK_MS = 850;

/** A route switch is a barrier, not a per-point wait. On ambiguous delivery
 * only the original epoch/sequence may cross to the reliable WS route. */
export class OrderedInputRoute<
  E extends Sequenced & { input: { kind: string } },
  A extends Acknowledgement,
> {
  private channel?: RTCDataChannel;
  private readonly pending = new Map<number, Request<E, A>>();
  private readonly waiting: Request<E, A>[] = [];
  private relaying = 0;
  private closed = false;
  private lastSeq?: number;
  private authorized?: number;
  private writing = Promise.resolve();

  authorize(grantEpoch: number) {
    if (this.authorized === grantEpoch) return;
    this.cancel();
    this.lastSeq = undefined;
    this.authorized = grantEpoch;
  }

  revoke(grantEpoch: number) {
    if (this.authorized !== grantEpoch) return;
    this.cancel();
    this.authorized = undefined;
  }

  constructor(
    private readonly scope: PreviewScope,
    private readonly leaseId: string,
    private readonly ackSchema: { parse(value: unknown): A },
    private readonly cipher: DesktopCipher | "device_preview",
  ) {}

  attach(channel: RTCDataChannel) {
    if (this.closed) return channel.close();
    this.fallback();
    this.channel = channel;
    const stop = () => {
      if (this.channel === channel) this.fallback();
    };
    channel.addEventListener("close", stop, { once: true });
    channel.addEventListener("error", stop, { once: true });
    const accept = (value: unknown) => {
      if (this.channel !== channel) return;
      const ack = this.ackSchema.parse(value);
      const request = this.pending.get(ack.inputSeq);
      if (
        !request ||
        ack.leaseId !== this.leaseId ||
        !samePreviewScope(this.scope, ack.scope) ||
        request.event.grantEpoch !== ack.grantEpoch
      )
        return;
      request.cleanup();
      request.resolve(ack);
      this.flush();
    };
    let receiving = Promise.resolve();
    let queued = 0;
    channel.addEventListener("message", ({ data }) => {
      if (this.channel !== channel) return;
      try {
        if (typeof data !== "string" || data.length > 8192) return stop();
        const cipher = this.cipher;
        if (cipher === "device_preview") return accept(JSON.parse(data));
        if (++queued > MAX_PENDING * 2) return stop();
        receiving = receiving
          .then(async () => {
            if (this.channel === channel) accept(await cipher.openInput(data));
          })
          .catch(stop)
          .finally(() => {
            queued--;
          });
      } catch {
        stop();
      }
    });
  }

  send(
    event: E,
    signal: AbortSignal,
    relay: () => Promise<A>,
    reliable = false,
    canRelay?: () => boolean,
  ): Promise<A> {
    if (this.closed || signal.aborted)
      return Promise.reject(signal.reason ?? new Error("控制连接已关闭"));
    if (this.pending.size + this.waiting.length + this.relaying >= MAX_PENDING)
      return Promise.reject(new Error("设备输入队列已满"));
    if (event.grantEpoch !== this.authorized) return Promise.reject(new Error("设备控制权已失效"));
    this.lastSeq = event.inputSeq;
    return new Promise<A>((resolve, reject) => {
      const request: Request<E, A> = {
        event,
        signal,
        relay,
        canRelay,
        resolve,
        reject,
        cleanup: () => {},
      };
      const channel = this.channel;
      if (
        reliable ||
        event.input.kind === "text" ||
        !channel ||
        channel.readyState !== "open" ||
        this.relaying ||
        this.waiting.length
      ) {
        if (this.pending.size) this.waiting.push(request);
        else this.overRelay(request);
        return;
      }
      const timeout = setTimeout(() => this.fallback(), DIRECT_ACK_MS);
      const abort = () => {
        request.cleanup();
        reject(signal.reason);
        this.flush();
      };
      request.cleanup = () => {
        this.pending.delete(event.inputSeq);
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      };
      this.pending.set(event.inputSeq, request);
      signal.addEventListener("abort", abort, { once: true });
      const cipher = this.cipher;
      if (cipher !== "device_preview") {
        this.writing = this.writing
          .then(async () => {
            const frame = await cipher.sealInput(event);
            if (this.channel === channel && this.pending.get(event.inputSeq) === request)
              channel.send(frame);
          })
          .catch(() => {
            if (this.channel === channel) this.fallback();
          });
        return;
      }
      try {
        channel.send(JSON.stringify(event));
      } catch {
        this.fallback();
      }
    });
  }

  private overRelay(request: Request<E, A>) {
    if (request.signal.aborted) return request.reject(request.signal.reason);
    // Check at the actual handoff, including requests queued behind a route barrier.
    if (request.canRelay && !request.canRelay()) return request.reject(new Error("输入已过期"));
    this.relaying++;
    try {
      void request
        .relay()
        .then(request.resolve, request.reject)
        .finally(() => this.relaying--);
    } catch (error) {
      this.relaying--;
      request.reject(error);
    }
  }

  private flush() {
    if (this.pending.size) return;
    for (const request of this.waiting.splice(0)) this.overRelay(request);
  }

  private fallback() {
    const previous = this.channel;
    this.channel = undefined;
    previous?.close();
    for (const request of this.pending.values()) {
      request.cleanup();
      if (request.event.input.kind === "shortcut") request.reject(new Error("快捷键发送结果未知"));
      else this.overRelay(request);
    }
    this.flush();
  }

  cancel(grantEpoch?: number): number | undefined {
    if (grantEpoch !== undefined && this.authorized !== grantEpoch) return;
    for (const request of [...this.pending.values(), ...this.waiting.splice(0)]) {
      request.cleanup();
      request.reject(new Error("设备触控已结束"));
    }
    return this.lastSeq;
  }

  close() {
    this.closed = true;
    this.cancel();
    this.fallback();
  }
}

export class DevicePreviewInputRoute extends OrderedInputRoute<Event, Ack> {
  constructor(scope: PreviewScope, leaseId: string) {
    super(scope, leaseId, DevicePreviewInputAckSchema, "device_preview");
  }
}
