import { assertAnnexB, type DevicePreviewH264Packet } from "./device-preview-frame.js";

const utf8 = new TextEncoder();
type Path = "relay" | "p2p";
type Direction = "c2p" | "p2c";
const MAX_U32 = 0xffffffff;
function positive32(n: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_U32;
}

// The two paths can carry the same IDR at the same time. The authenticated
// stream identity changes on HTTP replacement. The nonce never resets when a
// decoder or socket is recreated for the same lease and display.
type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
export class DesktopCipher {
  private last = { relay: 0n, p2p: 0n };
  private sent = 0n;
  private received = 0n;
  private keys = new Map<string, Promise<WebCryptoKey>>();
  constructor(
    private base: WebCryptoKey | undefined,
    private readonly bindingId: string,
    readonly leaseId: string,
    private readonly tx: Direction,
  ) {}
  destroy() {
    this.base = undefined;
    this.keys.clear();
  }

  private key(purpose: string, direction: Direction) {
    if (!this.base) throw new Error("Desktop cipher closed");
    const id = purpose + "-" + direction;
    let pending = this.keys.get(id);
    if (!pending) {
      pending = crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: utf8.encode(JSON.stringify([this.bindingId, this.leaseId])),
          info: utf8.encode("da-desktop-v1/" + id),
        },
        this.base,
        { name: "AES-GCM", length: 256 },
        false,
        [direction === this.tx ? "encrypt" : "decrypt"],
      );
      this.keys.set(id, pending);
    }
    return pending;
  }

  async packet(path: Path, generation: number, streamId: string, packet: DevicePreviewH264Packet) {
    const { packetSequence: seq, configuration, keyframe, durationMs, annexB } = packet;
    if (!positive32(generation) || !positive32(seq) || !streamId)
      throw new Error("Invalid desktop generation");
    const counter = (BigInt(generation) << 32n) | BigInt(seq);
    if (counter <= this.last[path]) throw new Error("Stale desktop packet");
    const encrypt = this.tx === "p2c";
    if (encrypt) {
      assertAnnexB(annexB);
      this.last[path] = counter;
    }
    const iv = new Uint8Array(12);
    const view = new DataView(iv.buffer);
    view.setUint32(0, path === "relay" ? 1 : 2);
    view.setUint32(4, generation);
    view.setUint32(8, seq);
    const additionalData = utf8.encode(
      JSON.stringify([
        "da-desktop-media-v1",
        this.bindingId,
        this.leaseId,
        path,
        generation,
        streamId,
        seq,
        configuration,
        keyframe,
        durationMs,
      ]),
    );
    const key = await this.key("media", "p2c");
    const data = new Uint8Array(
      await crypto.subtle[encrypt ? "encrypt" : "decrypt"](
        { name: "AES-GCM", iv, additionalData },
        key,
        new Uint8Array(annexB),
      ),
    );
    if (!this.base) throw new Error("Desktop cipher closed");
    if (!encrypt) {
      if (counter <= this.last[path]) throw new Error("Stale desktop packet");
      assertAnnexB(data);
      this.last[path] = counter;
    }
    return { ...packet, annexB: data };
  }

  // Direct input and ACK travel on a different ordered DataChannel from video
  // and WS. Their keys and counters are independent of both, and persist across
  // path changes. The application-level inputSeq remains inside the ciphertext.
  private inputParams(direction: Direction, seq: bigint) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, seq);
    const additionalData = utf8.encode(
      JSON.stringify(["da-desktop-input-v1", this.bindingId, this.leaseId, direction, String(seq)]),
    );
    return { name: "AES-GCM", iv, additionalData };
  }
  async sealInput(message: unknown) {
    const seq = ++this.sent;
    const data = utf8.encode(JSON.stringify(message));
    if (seq >= 1n << 64n || data.length > 4096) throw new Error("Invalid desktop input size");
    const bytes = await crypto.subtle.encrypt(
      this.inputParams(this.tx, seq),
      await this.key("input", this.tx),
      data,
    );
    if (!this.base) throw new Error("Desktop cipher closed");
    return String(seq) + "." + btoa(String.fromCharCode(...new Uint8Array(bytes)));
  }
  async openInput(frame: string) {
    if (frame.length > 8192 || !/^[1-9]\d{0,19}\.[A-Za-z0-9+/]+={0,2}$/u.test(frame))
      throw new Error("Invalid desktop input");
    const [counter, body] = frame.split(".");
    const seq = BigInt(counter);
    if (seq >= 1n << 64n || seq <= this.received) throw new Error("Stale desktop input");
    const rx = this.tx === "p2c" ? "c2p" : "p2c";
    const bytes = await crypto.subtle.decrypt(
      this.inputParams(rx, seq),
      await this.key("input", rx),
      Uint8Array.from(atob(body), (c) => c.charCodeAt(0)),
    );
    if (!this.base || seq <= this.received) throw new Error("Stale desktop input");
    this.received = seq;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  }
}
