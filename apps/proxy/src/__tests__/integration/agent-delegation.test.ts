import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DELEGATION_ACK_BYTES,
  RELAY_CONTROL_PROTOCOL_VERSION,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { requestDelegation, type DelegationProgress } from "#src/common/service-control.js";
import { paths, useDelegationHarness } from "./delegation-fixture.js";

describe("delegation over v3 control and /proxy-files", () => {
  const fixture = useDelegationHarness({ relayOnly: true });
  const { proxy, serve, file, close } = fixture;
  it("passes through local paths and publishes distinct complete sets for concurrent remote recipients via delegate_v2", async () => {
    const a = await proxy("a", ["source", "local"]);
    const b = await proxy("b", ["target", "peer", "busy"]);
    b.canSend.mockImplementation((session) => session !== "busy");
    const localRead = vi.spyOn(a.uploads, "append");
    const store = vi.spyOn(b.replies, "store");
    const binary = randomBytes(1_900_501);
    const files = [file("新 视频@1.mp4", binary), file("blank.txt", "")];
    const socketPath = await serve(a.agent);
    const results = await requestDelegation(
      socketPath,
      a.input(files, ["target", "local", "peer", "busy", "missing", "target"]),
    );
    expect(results?.map(({ status }) => status)).toEqual([
      "delivered",
      "delivered",
      "delivered",
      "target_unavailable",
      "session_missing",
    ]);
    expect(a.worker).toHaveBeenCalledOnce();
    expect(paths(a.worker.mock.calls[0][1].content)).toEqual(files);
    expect(localRead).not.toHaveBeenCalled();
    expect(existsSync(a.dir)).toBe(false);
    expect(JSON.stringify(a.control.mock.calls)).not.toContain(fixture.root);
    expect(store).toHaveBeenCalledTimes(2);
    expect(b.worker).toHaveBeenCalledTimes(2);
    expect(b.observer.onTurnStart).toHaveBeenCalledTimes(2);
    expect(readdirSync(b.dir)).toHaveLength(4);
    for (const [sessionId, { content }] of b.worker.mock.calls) {
      expect(["target", "peer"]).toContain(sessionId);
      expect(content).toMatch(
        /^来自会话 source · 命令模式 · da-delegate 回复编号 [A-Z0-9]{6}\n- /u,
      );
      const [video, blank] = paths(content);
      expect(dirname(dirname(video))).toBe(b.dir);
      expect(basename(dirname(video))).toMatch(/^delegate-[\w-]{24}$/u);
      expect(basename(video)).toBe("新_视频_1.mp4");
      expect(readFileSync(video).equals(binary)).toBe(true);
      expect(readFileSync(blank)).toHaveLength(0);
    }
    expect(JSON.stringify(b.echo.envelopes)).not.toContain("回复编号");
    expect(JSON.stringify(b.echo.envelopes)).toContain("新_视频_1.mp4");
    const code = b.worker.mock.calls[0][1].content.match(/回复编号 (\w+)/u)![1];
    fixture.relay.registry.setSessionsForProxy("b", []);
    b.sessions.listSessions().splice(0);
    const reply = await b.agent.send({
      text: "结果",
      files: [files[1]],
      mode: "collaborative",
      destination: { kind: "reply", reference: code },
    });
    expect(reply[0].status).toBe("delivered");
    const prompt = a.worker.mock.lastCall![1].content;
    expect(prompt).toContain(
      " · 原消息 " +
        results
          ?.find((r) => r.targetSessionId === b.worker.mock.calls[0][0])!
          .messageId!.slice(0, 8) +
        " · 协作模式 · ",
    );
    expect(prompt.endsWith("\n\n结果")).toBe(true);
    expect(readFileSync(paths(prompt)[0])).toHaveLength(0);
  });

  it("keeps IPC, both Proxies and Relay alive for a simulated minute of real disk progress", async () => {
    const a = await proxy("a", ["source"]);
    const b = await proxy("b", ["target"]);
    const socketPath = await serve(a.agent);
    const original = b.uploads.append.bind(b.uploads);
    let elapsed = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(b.uploads, "append").mockImplementation((upload, offset, source) =>
      original(upload, offset, {
        interrupt: source.interrupt,
        consume: (write) =>
          source.consume(async (chunk) => {
            vi.advanceTimersByTime(1_000);
            elapsed += 1_000;
            return write(chunk);
          }),
      }),
    );
    const bytes = randomBytes(4 * 1024 * 1024);
    const result = await requestDelegation(socketPath, a.input([file("large.bin", bytes)]));
    expect(result?.[0].status).toBe("delivered");
    expect(elapsed).toBeGreaterThanOrEqual(60_000);
    expect(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]).equals(bytes)).toBe(true);
  });

  it.each(["sender", "receiver"])(
    "resumes at the receiver's actual offset after losing the %s file socket",
    async (side) => {
      const a = await proxy("a", ["source"]);
      const b = await proxy("b", ["target"]);
      const bytes = randomBytes(3_543_219);
      const offsets: number[] = [];
      const append = b.uploads.append.bind(b.uploads);
      vi.spyOn(b.uploads, "append").mockImplementation((file, offset, body) => {
        offsets.push(offset);
        return append(file, offset, body);
      });
      const events: DelegationProgress[] = [];
      const results = await a.agent.send(a.input([file("视频.mp4", bytes)]), {
        signal: new AbortController().signal,
        progress(event) {
          events.push(event);
          if (event.phase === "written" && event.offset === DELEGATION_ACK_BYTES)
            (side === "sender" ? a : b).fileSocket.terminate();
        },
      });
      expect(results[0].status).toBe("delivered");
      expect(offsets).toHaveLength(2);
      expect(offsets[0]).toBe(0);
      expect(offsets[1]).toBeGreaterThanOrEqual(DELEGATION_ACK_BYTES);
      expect(offsets[1]).toBeLessThan(bytes.length);
      expect(events[0].phase).toBe("prepared");
      expect(events.slice(-2).map((e) => e.phase)).toEqual(["published", "committing"]);
      const confirmed = events.flatMap((event) =>
        event.phase === "written" ? [event.offset] : [],
      );
      expect(confirmed).toEqual([...new Set(confirmed)].sort((x, y) => x - y));
      expect(confirmed.at(-1)).toBe(bytes.length);
      expect(b.worker).toHaveBeenCalledOnce();
      const [saved] = paths(b.worker.mock.calls[0][1].content);
      expect(readFileSync(saved).equals(bytes)).toBe(true);
      expect(readdirSync(b.dir)).toHaveLength(1);
    },
    10_000,
  );

  it("recovers a lost saved receipt after publication without duplicating the attachment or the prompt", async () => {
    const a = await proxy("a", ["source"]);
    const b = await proxy("b", ["target"]);
    const original = b.uploads.finish.bind(b.uploads);
    const finish = vi.spyOn(b.uploads, "finish").mockImplementationOnce(async (upload) => {
      const receipt = await original(upload);
      b.fileSocket.terminate();
      return receipt;
    });
    const [result] = await a.agent.send(a.input([file("original.patch", "patch")]));
    expect(result.status).toBe("delivered");
    expect(finish).toHaveBeenCalledTimes(2);
    expect(b.worker).toHaveBeenCalledOnce();
    expect(readdirSync(b.dir)).toHaveLength(1);
    expect(readFileSync(paths(b.worker.mock.calls[0][1].content)[0], "utf8")).toBe("patch");
  }, 10_000);

  it.each(["mutate", "abort", "unavailable", "ambiguous"])(
    "removes only the failed batch before commit (%s)",
    async (action) => {
      const a = await proxy("a", ["source"]);
      const b = await proxy("b", ["target"]);
      const earlier = await a.agent.send(a.input([file("keep", "kept")]));
      expect(earlier[0].status).toBe("delivered");
      const saved = paths(b.worker.mock.calls[0][1].content)[0];
      const first = file("first", "earlier file in failed batch");
      const second = file("second", randomBytes(2_097_152));
      const controller = new AbortController();
      const [result] = await a.agent.send(a.input([first, second]), {
        signal: controller.signal,
        progress(event) {
          if (
            event.phase !== "written" ||
            event.index !== 1 ||
            event.offset !== DELEGATION_ACK_BYTES
          )
            return;
          if (action === "mutate") writeFileSync(second, "replaced");
          if (action === "abort") controller.abort();
          if (action === "unavailable") b.canSend.mockReturnValue(false);
          if (action === "ambiguous")
            fixture.relay.registry.setSessionsForProxy("a", ["source", "target"]);
        },
      });
      expect(result.status).toBe(
        action === "unavailable" ? "target_unavailable" : "transfer_failed",
      );
      await vi.waitFor(() => expect(readdirSync(b.dir)).toEqual([basename(dirname(saved))]));
      expect(readFileSync(saved, "utf8")).toBe("kept");
      expect(b.worker).toHaveBeenCalledOnce();
      expect(b.observer.onTurnStart).toHaveBeenCalledOnce();
    },
  );

  it("retains the file and rejects redelivery when input was accepted but acknowledgement is uncertain", async () => {
    const a = await proxy("a", ["source"]);
    const b = await proxy("b", ["target"]);
    vi.mocked(b.observer.onTurnStart).mockImplementationOnce(() => {
      throw new Error("injected after worker write");
    });
    const [result] = await a.agent.send(a.input([file("review.log", "log")]));
    expect(result.status).toBe("delivery_unknown");
    expect(b.worker).toHaveBeenCalledOnce();
    expect(readFileSync(paths(b.worker.mock.calls[0][1].content)[0], "utf8")).toBe("log");
    const original = a.control.mock.calls.find(
      ([message]) => JSON.parse(message).type === "agent_delegate_send",
    )![0];
    const response = once(a.ws, "message");
    a.ws.send(original);
    expect(JSON.parse((await response)[0].toString())).toMatchObject({
      type: "agent_delegate_result",
      status: "target_unavailable",
    });
    expect(b.worker).toHaveBeenCalledOnce();
    expect(readdirSync(b.dir)).toHaveLength(1);
  });

  it("rejects a local path replacement between source verification and commit, without opening a stream", async () => {
    const a = await proxy("a", ["source", "local"]);
    const local = file("original.log", "before");
    const send = vi.spyOn(a.agent.sender, "send");
    const [result] = await a.agent.send(a.input([local], ["local"]), {
      signal: new AbortController().signal,
      progress(event) {
        if (event.phase === "committing") {
          rmSync(local);
          writeFileSync(local, "after!");
        }
      },
    });
    expect(result.status).toBe("transfer_failed");
    expect(send).not.toHaveBeenCalled();
    expect(a.worker).not.toHaveBeenCalled();
    expect(existsSync(a.dir)).toBe(false);
    expect(readFileSync(local, "utf8")).toBe("after!");
  });

  it.each(["before", "after"])(
    "distinguishes a lost control socket %s submission",
    async (when) => {
      const a = await proxy("a", ["source"]);
      const b = await proxy("b", ["target"]);
      const send = b.control.getMockImplementation()!;
      b.control.mockImplementation((raw) => {
        if (when === "after" && JSON.parse(raw).type === "agent_delegate_ack") {
          b.ws.terminate();
          return false;
        }
        return send(raw);
      });
      const bytes = randomBytes(2_200_000);
      const [result] = await a.agent.send(a.input([file("capture.mp4", bytes)]), {
        signal: new AbortController().signal,
        progress(e) {
          if (when === "before" && e.phase === "written" && e.offset === DELEGATION_ACK_BYTES)
            b.ws.terminate();
        },
      });
      if (when === "before") {
        expect(result.status).toBe("transfer_failed");
        expect(b.worker).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(readdirSync(b.dir)).toEqual([]));
      } else {
        expect(result.status).toBe("delivery_unknown");
        expect(b.worker).toHaveBeenCalledOnce();
        const [path] = paths(b.worker.mock.calls[0][1].content);
        expect(readFileSync(path).equals(bytes)).toBe(true);
      }
    },
  );

  it("lets an HTTP upload finish while a delegated writer is stalled on the same socket and keeps control frames private", async () => {
    const a = await proxy("a", ["source"]);
    const b = await proxy("b", ["target"]);
    const client = new WebSocket(fixture.url + "/client");
    close.push(() => client.terminate());
    await once(client, "open");
    const received: string[] = [];
    client.on("message", (data) => received.push(data.toString()));
    async function exchange(request: RelayControlMessage, response: string) {
      client.send(serializeControl(request));
      for (;;) {
        const message = JSON.parse((await once(client, "message"))[0].toString());
        if (message.type === response) return message;
      }
    }
    await exchange(
      {
        type: "client_register",
        clientId: "viewer",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      },
      "client_register_response",
    );
    await exchange({ type: "proxy_select", proxyId: "b" }, "proxy_select_response");
    const { uploadUrl } = await exchange(
      {
        type: "remote_file_upload_url_request",
        uploadId: crypto.randomUUID(),
        requestId: "url",
        sessionId: "target",
        kind: "file",
        fileName: "web.log",
        mimeType: "text/plain",
        size: 3,
      },
      "remote_file_upload_url_response",
    );
    const endpoint = fixture.url.replace("ws:", "http:") + uploadUrl;
    let unblock!: () => void, stalled!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    const original = b.uploads.append.bind(b.uploads);
    vi.spyOn(b.uploads, "append").mockImplementationOnce((upload, offset, source) =>
      original(upload, offset, {
        interrupt: source.interrupt,
        consume: (write) =>
          source.consume(async (chunk) => {
            stalled();
            await gate;
            return write(chunk);
          }),
      }),
    );
    const pending = a.agent.send(a.input([file("delegated.bin", randomBytes(2_500_000))]));
    try {
      await blocked;
      const res = await fetch(endpoint, {
        method: "PUT",
        headers: { "Upload-Offset": "0" },
        body: "web",
        signal: AbortSignal.timeout(2_000),
      });
      expect(res.status).toBe(200);
      const saved = await fetch(endpoint + "/finish", {
        method: "POST",
        signal: AbortSignal.timeout(2_000),
      });
      expect(readFileSync((await saved.json()).path, "utf8")).toBe("web");
      expect(b.worker).not.toHaveBeenCalled();
    } finally {
      unblock();
    }
    expect((await pending)[0].status).toBe("delivered");
    expect(
      received.some((raw) => raw.includes("agent_delegate_") || raw.includes("delegated.bin")),
    ).toBe(false);
  });
});
