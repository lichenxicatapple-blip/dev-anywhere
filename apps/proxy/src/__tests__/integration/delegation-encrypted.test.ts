import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DELEGATION_ACK_BYTES,
  DELEGATION_CHUNK_BYTES,
  DELEGATION_RECORD_OVERHEAD,
  decodeFileStreamFrame,
  delegationWireSize,
  serializeControl,
} from "@dev-anywhere/shared";
import { DelegationCipher } from "#src/common/delegation-crypto.js";
import { requestDelegation } from "#src/common/service-control.js";
import { createDelegateCommand } from "#src/delegate.js";
import { paths, useDelegationHarness } from "./delegation-fixture.js";

const body = "正文金丝雀_Private_delegation_2844";
const name = "Private_delegated_filename_24829.bin";
const canary = "Attachment_plaintext_canary_820994";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Spy below serialization in both directions. This also observes JSON worker
// echoes and newly opened file socket generations, independent of the route.
function capture() {
  const send = vi.spyOn(WebSocket.prototype, "send");
  return () => {
    const calls = send.mock.calls.map(([data]) => data);
    const controls = calls.flatMap((data) => (typeof data === "string" ? [JSON.parse(data)] : []));
    const binary = calls.flatMap((data) =>
      data instanceof Uint8Array ? [decodeFileStreamFrame(data)!] : [],
    );
    const assertPrivate = (...secrets: string[]) => {
      const wire = Buffer.concat(calls.map((data) => Buffer.from(data as Uint8Array)));
      for (const secret of [body, name, canary, "a=fingerprint:", "candidate:", ...secrets])
        expect(wire.includes(secret), secret).toBe(false);
      expect(controls.some((m) => m.type === "agent_delegate_challenge")).toBe(true);
      expect(controls.some((m) => m.type === "agent_delegate_payload")).toBe(true);
      expect(controls.some((m) => m.type === "user_input")).toBe(true);
      expect(
        controls
          .filter((m) => m.type.startsWith("agent_delegate_"))
          .every((m) => !("text" in m) && !("files" in m)),
      ).toBe(true);
    };
    return { controls, binary, assertPrivate };
  };
}

describe("paired delegate send --file", () => {
  const fixture = useDelegationHarness({ paired: true });
  const { file, proxy, serve } = fixture;
  const exit = process.exitCode;
  afterEach(() => {
    process.exitCode = exit;
  });

  async function pair() {
    const a = await proxy("a", ["source", "local"]);
    const b = await proxy("b", ["target"]);
    return { a, b };
  }

  async function cli(a: Awaited<ReturnType<typeof proxy>>, path: string) {
    const socket = await serve(a.agent);
    const input = a.input([path]);
    if (!("sessionId" in input)) throw new Error("Missing origin");
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_CONTEXT", undefined);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SOCKET", socket);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SESSION", input.sessionId);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_PROOF", input.proof);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await createDelegateCommand().parseAsync(
      ["send", "--to=target", "--file=" + path, "-m", body],
      { from: "user" },
    );
    expect(JSON.parse(output.mock.lastCall![0])).toMatchObject({
      deliveries: [{ targetSessionId: "target", status: "delivered" }],
    });
  }

  it.each(["direct", "relay", "takeover"])(
    "keeps body, manifest, ICE and all file records private over %s",
    async (route) => {
      const trace = capture();
      const { a, b } = await pair();
      const direct = vi.spyOn(b.uploads, "receive");
      const append = vi.spyOn(b.uploads, "append");
      const payload = Buffer.alloc(8 * DELEGATION_ACK_BYTES + 37, canary);
      const path = file(name, payload);
      if (route === "relay") vi.spyOn(a.agent.peers, "offer").mockReturnValue(undefined);
      if (route === "takeover") {
        const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
        vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation(
          (id, index, channel, notify) => {
            const read = channel.read.bind(channel);
            let received = 0;
            vi.spyOn(channel, "read").mockImplementation(async () => {
              if (received === 4 * DELEGATION_ACK_BYTES) {
                a.agent.peers.disconnect();
                channel.close();
              }
              const frame = await read();
              if (frame instanceof Uint8Array) received += frame.byteLength;
              return frame;
            });
            return receive(id, index, channel, notify);
          },
        );
      }
      await cli(a, path);
      expect(b.worker).toHaveBeenCalledOnce();
      const prompt = b.worker.mock.calls[0][1].content;
      expect(prompt).toContain(body);
      const [saved] = paths(prompt);
      expect(saved.endsWith(name)).toBe(true);
      const bytes = readFileSync(saved);
      expect(bytes.equals(payload)).toBe(true);
      expect(digest(bytes)).toBe(digest(payload));
      const { assertPrivate, controls, binary } = trace();
      assertPrivate(
        digest(payload),
        path,
        saved,
        a.identity!.ed25519PrivateKey,
        b.identity!.x25519PrivateKey,
      );
      expect(direct).toHaveBeenCalledTimes(route === "relay" ? 0 : 1);
      expect(append).toHaveBeenCalledTimes(route === "direct" ? 0 : 1);
      for (const kind of ["offer", "answer", "candidate"]) {
        const signals = controls.filter((m) => m.type === "agent_delegate_peer_" + kind);
        if (route === "relay") expect(signals).toHaveLength(0);
        else {
          expect(signals.length).toBeGreaterThan(0);
          for (const m of signals) expect(m[kind]).toEqual({ ciphertext: expect.any(String) });
        }
      }
      if (route === "direct") expect(binary).toHaveLength(0);
      else {
        const offset = append.mock.calls[0][1];
        expect(offset).toBe(route === "takeover" ? 4 * DELEGATION_ACK_BYTES : 0);
        expect(offset % DELEGATION_CHUNK_BYTES).toBe(0);
        // One copy on each leg, ciphertext for the suffix only.
        expect(binary.reduce((sum, f) => sum + f.data.length, 0)).toBe(
          2 * delegationWireSize(payload.length - offset),
        );
        expect(binary[0].data.byteLength).toBe(DELEGATION_CHUNK_BYTES + DELEGATION_RECORD_OVERHEAD);
      }
    },
    12000,
  );

  it("retains local paths, conceals the JSON echo and authorizes a reply after the remote session exits", async () => {
    const trace = capture();
    const { a, b } = await pair();
    const path = file(name, canary);
    const request = { ...a.input([path], ["local", "target"]), text: body };
    const results = await a.agent.send(request);
    expect(results.map((r) => r.status)).toEqual(["delivered", "delivered"]);
    expect(paths(a.worker.mock.calls[0][1].content)).toEqual([path]);
    expect(existsSync(a.dir)).toBe(false);
    expect(paths(b.worker.mock.calls[0][1].content)[0]).not.toBe(path);
    const code = b.worker.mock.calls[0][1].content.match(/回复编号 (\w+)/u)![1];
    fixture.relay.registry.setSessionsForProxy("b", []);
    b.sessions.listSessions().splice(0);
    const [reply] = await b.agent.send({
      destination: { kind: "reply", reference: code },
      text: body,
      mode: "directive",
      files: [],
    });
    expect(reply.status).toBe("delivered");
    expect(a.worker.mock.lastCall![1].content).toContain(
      "原消息 " + results[1].messageId!.slice(0, 8),
    );
    expect(a.worker.mock.lastCall![1].content.endsWith(body)).toBe(true);
    trace().assertPrivate(path, code);
  }, 10000);

  it("rejects plaintext on a device-protected Relay before contacting the recipient", async () => {
    const { a, b } = await pair();
    const target = vi.spyOn(b.agent, "handle");
    const response = once(a.ws, "message");
    const requestId = randomUUID();
    a.ws.send(
      serializeControl({
        type: "agent_delegate_send",
        requestId,
        sourceSessionId: "source",
        targetSessionId: "target",
        mode: "directive",
        text: "legacy",
        files: [],
      }),
    );
    expect(JSON.parse((await response)[0].toString())).toMatchObject({
      type: "agent_delegate_result",
      requestId,
      status: "transfer_failed",
    });
    expect(target).not.toHaveBeenCalled();
    expect(b.worker).not.toHaveBeenCalled();
  });

  it.each(["offer", "answer", "candidate"])(
    "rejects a modified encrypted WebRTC %s without delivering",
    async (kind) => {
      const { a, b } = await pair();
      const encrypt = vi.spyOn(DelegationCipher.prototype, "encrypt");
      const endpoint = kind === "answer" ? b : a;
      const send = endpoint.control.getMockImplementation()!;
      let changed = false;
      endpoint.control.mockImplementation((raw) => {
        const m = JSON.parse(raw);
        if (!changed && m.type === "agent_delegate_peer_" + kind) {
          const bytes = Buffer.from(m[kind].ciphertext, "base64url");
          // For the SDP cases change a byte at the actual DTLS fingerprint
          // position, after the 12-byte nonce. Never pass it to native RTC.
          const original = encrypt.mock.calls.find(([type]) => type === m.type)![1];
          const json = Buffer.from(JSON.stringify(original));
          const prefix = "a=fingerprint:sha-256 ";
          const offset = kind === "candidate" ? 0 : json.indexOf(prefix) + prefix.length;
          if (kind !== "candidate" && json.indexOf(prefix) < 0) return send(raw);
          bytes[12 + offset] ^= 1;
          m[kind].ciphertext = bytes.toString("base64url");
          changed = true;
          return send(JSON.stringify(m));
        }
        return send(raw);
      });
      const [result] = await a.agent.send(a.input([file(name, canary)]));
      expect(changed).toBe(true);
      expect(result.status).toBe("transfer_failed");
      expect(b.worker).not.toHaveBeenCalled();
    },
    8000,
  );

  it.each(["hello", "answer", "payload", "commit"])(
    "requires the authentic %s before submitting a prompt",
    async (phase) => {
      const { a, b } = await pair();
      const endpoint = phase === "answer" ? b : a;
      const frame = phase === "hello" ? "init" : phase === "answer" ? "prepared" : phase;
      const send = endpoint.control.getMockImplementation()!;
      let changed = false;
      endpoint.control.mockImplementation((raw) => {
        const msg = JSON.parse(raw);
        if (msg.type !== "agent_delegate_" + frame) return send(raw);
        if (phase === "payload") msg.signature = "a".repeat(86);
        else if (phase === "commit") msg.proof = "b".repeat(43);
        else msg[phase].signature = "c".repeat(86);
        changed = true;
        return send(JSON.stringify(msg));
      });
      const [result] = await a.agent.send({ ...a.input([]), text: body });
      expect(changed).toBe(true);
      expect(result.status).toBe("transfer_failed");
      expect(b.worker).not.toHaveBeenCalled();
    },
  );

  it.each(["proof", "status"])(
    "does not trust a forged final %s after submission",
    async (field) => {
      const { a, b } = await pair();
      const send = b.control.getMockImplementation()!;
      b.control.mockImplementation((raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === "agent_delegate_ack")
          msg[field] = field === "proof" ? "X".repeat(43) : "transfer_failed";
        return send(JSON.stringify(msg));
      });
      const [result] = await a.agent.send({ ...a.input([]), text: body });
      expect(result.status).toBe("delivery_unknown");
      expect(b.worker).toHaveBeenCalledOnce();
    },
  );

  it("blocks a plaintext SDP downgrade at the Relay", async () => {
    const { a, b } = await pair();
    const send = a.control.getMockImplementation()!;
    const incoming = vi.spyOn(b.agent.peers, "handle");
    let changed = false;
    a.control.mockImplementation((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== "agent_delegate_peer_offer") return send(raw);
      changed = true;
      return send(JSON.stringify({ ...msg, offer: "v=0\r\na=fingerprint:sha-256 FF\r\n" }));
    });
    const [result] = await a.agent.send(a.input([file(name, canary)]));
    expect(changed).toBe(true);
    expect(result.status).toBe("transfer_failed");
    expect(incoming).not.toHaveBeenCalled();
    expect(b.worker).not.toHaveBeenCalled();
  });

  it("revokes a live encrypted route when the owning device is revoked", async () => {
    const { a, b } = await pair();
    vi.spyOn(a.agent.peers, "offer").mockReturnValue(undefined);
    const send = a.agent.sender.send.bind(a.agent.sender);
    const closed = once(b.ws, "close");
    const attempt = vi.spyOn(a.agent.sender, "send").mockImplementation(async (transfer) => {
      await fixture.admin!.revoke(b.identity!.deviceId);
      await closed;
      await send(transfer);
    });
    const [result] = await a.agent.send(a.input([file(name, canary)]));
    expect(attempt).toHaveBeenCalledOnce();
    await closed;
    expect(result.status).toBe("transfer_failed");
    expect(b.worker).not.toHaveBeenCalled();
    expect(existsSync(b.dir)).toBe(false);
  });

  it("recovers a lost publication receipt without re-uploading, including empty and tail records", async () => {
    const trace = capture();
    const { a, b } = await pair();
    vi.spyOn(a.agent.peers, "offer").mockReturnValue(undefined);
    const finish = b.uploads.finish.bind(b.uploads);
    const published = vi.spyOn(b.uploads, "finish").mockImplementationOnce(async (upload) => {
      const receipt = await finish(upload);
      b.fileSocket.terminate();
      return receipt;
    });
    const payload = Buffer.alloc(DELEGATION_CHUNK_BYTES + 1, canary);
    const [result] = await a.agent.send({
      ...a.input([
        file(name, payload),
        file("empty-private.txt", ""),
        file("last-private.txt", canary),
      ]),
      text: body,
    });
    expect(result.status).toBe("delivered");
    expect(published).toHaveBeenCalledTimes(4);
    expect(published.mock.calls[0][0].uploadId).toBe(published.mock.calls[1][0].uploadId);
    expect(b.worker).toHaveBeenCalledOnce();
    const saved = paths(b.worker.mock.calls[0][1].content);
    expect(saved.map((path) => readFileSync(path))).toEqual([
      payload,
      Buffer.alloc(0),
      Buffer.from(canary),
    ]);
    expect(readdirSync(b.dir)).toHaveLength(3);
    const { binary, assertPrivate } = trace();
    expect(binary).toHaveLength(6);
    assertPrivate(
      "empty-private.txt",
      "last-private.txt",
      digest(payload),
      digest(Buffer.alloc(0)),
    );
  }, 10000);

  it("keeps encrypted stream generations separate when the file socket reconnects", async () => {
    const trace = capture();
    const { a, b } = await pair();
    vi.spyOn(a.agent.peers, "offer").mockReturnValue(undefined);
    const append = vi.spyOn(b.uploads, "append");
    const payload = Buffer.alloc(16 * DELEGATION_ACK_BYTES + 37, canary);
    let interrupted = false;
    const [result] = await a.agent.send(
      { ...a.input([file(name, payload)]), text: body },
      {
        signal: new AbortController().signal,
        progress(update) {
          if (!interrupted && update.phase === "written") {
            interrupted = true;
            a.fileSocket.terminate();
          }
        },
      },
    );
    expect(result.status).toBe("delivered");
    expect(append).toHaveBeenCalledTimes(2);
    const offset = append.mock.calls[1][1];
    expect(offset).toBeGreaterThanOrEqual(DELEGATION_ACK_BYTES);
    expect(offset % DELEGATION_CHUNK_BYTES).toBe(0);
    const { binary, assertPrivate } = trace();
    expect(new Set(binary.map((f) => f.streamId)).size).toBe(2);
    assertPrivate(digest(payload));
    const [saved] = paths(b.worker.mock.calls[0][1].content);
    expect(readFileSync(saved).equals(payload)).toBe(true);
  }, 10_000);

  it.each(["authentication tag", "plaintext record", "SHA-256"])(
    "rejects a bad %s and removes only this batch",
    async (fault) => {
      const { a, b } = await pair();
      vi.spyOn(a.agent.peers, "offer").mockReturnValue(undefined);
      const previous = await a.agent.send(a.input([file("keep.txt", "previous")]));
      expect(previous[0].status).toBe("delivered");
      const keep = readdirSync(b.dir);
      const original = a.agent.sender.send.bind(a.agent.sender);
      const receive = vi.spyOn(b.agent.receiver, "binary");
      let changed = false;
      vi.spyOn(a.agent.sender, "send").mockImplementation(async (transfer) => {
        if (transfer.index === 1) {
          if (fault === "SHA-256") {
            // A source read changed after hashing. Its AEAD is valid, but its
            // digest must fail before the atomic link into the published folder.
            const read = transfer.file.read.bind(transfer.file);
            vi.spyOn(transfer.file, "read").mockImplementationOnce(async (...args) => {
              const bytes = await read(...args);
              bytes[0] ^= 1;
              changed = true;
              return bytes;
            });
          } else {
            const send = a.fileSocket.send.bind(a.fileSocket);
            vi.spyOn(a.fileSocket, "send").mockImplementation((data, options, cb) => {
              if (!changed && data instanceof Uint8Array) {
                const { data: bytes } = decodeFileStreamFrame(data)!;
                if (fault === "plaintext record") bytes.fill(65);
                else bytes[bytes.length - 1] ^= 1;
                changed = true;
              }
              send(data, options, cb);
            });
          }
        }
        await original(transfer);
      });
      const [result] = await a.agent.send(
        a.input([file("draft", "published prefix"), file(name, randomBytes(180_325))]),
      );
      expect(changed).toBe(true);
      expect(result.status).toBe("transfer_failed");
      if (fault === "plaintext record") expect(receive).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(readdirSync(b.dir)).toEqual(keep));
      expect(b.worker).toHaveBeenCalledOnce();
    },
  );

  it.each(["AEAD", "SHA-256"])(
    "aborts the whole batch on direct %s failure",
    async (fault) => {
      const { a, b } = await pair();
      const records = DelegationCipher.prototype.records;
      let changed = false;
      vi.spyOn(DelegationCipher.prototype, "records").mockImplementation(function (
        this: DelegationCipher,
        ...args
      ) {
        const codec = records.apply(this, args);
        if (args[0].startsWith("delegate:")) return codec;
        return {
          ...codec,
          encrypt(offset, data) {
            if (offset !== DELEGATION_CHUNK_BYTES) return codec.encrypt(offset, data);
            changed = true;
            if (fault === "SHA-256") data[0] ^= 1;
            const record = codec.encrypt(offset, data);
            if (fault === "AEAD") record[record.length - 1] ^= 1;
            return record;
          },
        };
      });
      const [result] = await a.agent.send(
        a.input([file(name, randomBytes(3 * DELEGATION_CHUNK_BYTES))]),
      );
      expect(changed).toBe(true);
      expect(result.status).toBe("transfer_failed");
      await vi.waitFor(() => expect(readdirSync(b.dir)).toEqual([]));
      expect(b.worker).not.toHaveBeenCalled();
    },
    8000,
  );
});

describe("encrypted delegation under the shared Relay bandwidth budget", () => {
  const { file, proxy, serve } = useDelegationHarness({
    paired: true,
    relayOnly: true,
    bitsPerSecond: 1600,
  });

  it.each([0, 25])(
    "keeps IPC and the five-minute partial file lease alive across a 327s queue wait (tail delay %ims)",
    async (tailDelayMs) => {
      const realSetTimeout = globalThis.setTimeout;
      const a = await proxy("a", ["source"]);
      const b = await proxy("b", ["target"]);
      if (tailDelayMs > 0) {
        const rawSend = a.fileSocket.send.bind(a.fileSocket);
        let binarySent = 0;
        vi.spyOn(a.fileSocket, "send").mockImplementation((data, cb) => {
          if (typeof data !== "string" && ++binarySent === 2) {
            realSetTimeout(() => rawSend(data, cb), tailDelayMs);
            return;
          }
          rawSend(data, cb);
        });
      }
      const socket = await serve(a.agent);
      const payload = randomBytes(DELEGATION_CHUNK_BYTES + 123);
      const chunks = vi.spyOn(b.agent.receiver, "binary");
      const paced = vi.spyOn(b.agent.receiver, "paced");
      const sender = vi.spyOn(a.agent.sender, "handle");
      vi.useFakeTimers({
        toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      });
      // Wait until chunk 0 is delivered/ACKed and chunk 1 has actually entered
      // Relay's rate-pacing interval before advancing fake time.
      const intervals = vi.spyOn(globalThis, "setInterval");
      const acks = () => sender.mock.calls.filter(([m]) => m.type === "agent_delegate_file_ack");
      const delivery = requestDelegation(socket, a.input([file(name, payload)]));
      delivery.catch(() => {});
      await vi.waitFor(
        () => {
          expect(chunks).toHaveBeenCalledOnce();
          expect(intervals).toHaveBeenCalledOnce();
          expect(acks()).toHaveLength(1);
        },
        { interval: 5, timeout: 5000 },
      );
      for (let i = 1; i <= 32; i++) {
        await vi.advanceTimersByTimeAsync(10000);
        await vi.waitFor(() => expect(paced).toHaveBeenCalledTimes(i), {
          interval: 5,
          timeout: 5000,
        });
        expect(chunks).toHaveBeenCalledOnce();
        expect(acks()).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(8000);
      expect((await delivery)?.[0].status).toBe("delivered");
      expect(chunks).toHaveBeenCalledTimes(2);
      expect(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]).equals(payload)).toBe(true);
    },
  );
});
