import { mkdtempSync, rmSync, statSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestDelegation,
  requestSubagent,
  requestServiceControl,
  startServiceControl,
  type ServiceStatus,
} from "#src/common/service-control.js";
import { localIpcEndpointPath } from "#src/common/paths.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];
const status: ServiceStatus = {
  pid: process.pid,
  instanceId: "test-service",
  profile: "test",
  version: "0.9.2",
  state: "ready",
};

function socketPath(): string {
  const root = mkdtempSync(join(tmpdir(), "da-control-"));
  roots.push(root);
  return localIpcEndpointPath(join(root, "control.sock"));
}

async function rawServer(path: string, handle: (socket: Socket) => void): Promise<Server> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  return server;
}

async function managedServer(path: string, onStop = vi.fn(), value = status) {
  const server = await startServiceControl({ socketPath: path, getStatus: () => value, onStop });
  cleanups.push(() => server.close());
  return { server, onStop };
}

function rawRequest(path: string, data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let response = "";
    socket.once("connect", () => socket.write(data));
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("utf8");
    });
    socket.once("error", reject);
    socket.once("close", () => resolve(response));
  });
}

afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("service control", () => {
  it("routes only authenticated structured subagent commands and filters IPC-only fields", async () => {
    const path = socketPath();
    const input = {
      requestId: "q",
      sessionId: "caller",
      proof: "z".repeat(43),
      action: { kind: "list", all: true },
    } as const;
    const subagent = vi.fn(async () => ({ requestId: "q", children: [], proof: input.proof }));
    const server = await startServiceControl({
      socketPath: path,
      getStatus: () => status,
      onStop: vi.fn(),
      subagent,
    });
    cleanups.push(() => server.close());
    expect(await requestSubagent(path, input)).toEqual({ requestId: "q", children: [] });
    expect(subagent).toHaveBeenCalledWith(input);
    const invalid = JSON.stringify({
      version: 1,
      action: "subagent",
      input: { ...input, action: { ...input.action, force: true } },
    });
    expect(await rawRequest(path, invalid + "\n")).not.toContain(input.proof);
    expect(subagent).toHaveBeenCalledOnce();
  });
  it("reports a missing endpoint as absent", async () => {
    await expect(requestServiceControl(socketPath(), "status")).resolves.toBeNull();
  });

  it("reports independently validated status with a private control socket", async () => {
    const path = socketPath();
    await managedServer(path);
    await expect(requestServiceControl(path, "status")).resolves.toEqual(status);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("accepts a reply number without session credentials over its private socket", async () => {
    const path = socketPath();
    const result = [{ targetSessionId: "sender", status: "delivered" as const }];
    const delegate = vi.fn(async () => result);
    const server = await startServiceControl({
      socketPath: path,
      getStatus: () => status,
      onStop: vi.fn(),
      delegate,
    });
    cleanups.push(() => server.close());
    const reply = {
      text: "The result",
      mode: "collaborative" as const,
      files: [],
      destination: { kind: "reply", reference: "ABC123" } as const,
    };
    await expect(requestDelegation(path, reply)).resolves.toEqual(result);
    expect(delegate).toHaveBeenCalledExactlyOnceWith(
      reply,
      expect.objectContaining({ progress: expect.any(Function), signal: expect.any(AbortSignal) }),
    );
  });

  const attachment = {
    destination: { kind: "reply", reference: "ABC123" } as const,
    mode: "directive" as const,
    text: "",
    files: ["/tmp/log.txt"],
  };

  it("speaks delegate_v2 and consumes fragmented and coalesced progress before the final line", async () => {
    const path = socketPath();
    const deliveries = [{ targetSessionId: "s", status: "transfer_failed" }];
    let request;
    await rawServer(path, (socket) =>
      socket.once("data", (data) => {
        request = JSON.parse(data.toString());
        const line =
          JSON.stringify({ version: 1, progress: { targetSessionId: "s", phase: "prepared" } }) +
          "\n";
        socket.write(line.slice(0, 9));
        socket.end(line.slice(9) + line + JSON.stringify({ version: 1, deliveries }) + "\n");
      }),
    );
    await expect(requestDelegation(path, attachment)).resolves.toEqual(deliveries);
    expect(request).toEqual({ version: 1, action: "delegate_v2", input: attachment });
  });

  it("keeps both ends alive across hashing, pacing and advancing disk writes", async () => {
    const path = socketPath();
    const result = [{ targetSessionId: "s", status: "delivered" as const }];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const server = await startServiceControl({
      socketPath: path,
      onStop: vi.fn(),
      getStatus: () => status,
      async delegate(_input, { progress }) {
        start();
        for (const offset of [100, 200]) {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          progress({ targetSessionId: "s", phase: "hashing", index: 0, offset });
        }
        progress({ targetSessionId: "s", phase: "prepared" });
        for (const waitedMs of [20_000, 40_000]) {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          progress({ targetSessionId: "s", phase: "throttled", index: 0, waitedMs });
        }
        for (const offset of [100, 200, 300]) {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          progress({ targetSessionId: "s", phase: "written", index: 0, offset });
        }
        return result;
      },
    });
    cleanups.push(() => server.close());
    const completed = requestDelegation(path, attachment);
    await started;
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await expect(completed).resolves.toEqual(result);
  });

  it("does not extend a stalled transfer with duplicate or regressing progress and aborts its owner", async () => {
    const path = socketPath();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const cancelled = vi.fn();
    const server = await startServiceControl({
      socketPath: path,
      onStop: vi.fn(),
      getStatus: () => status,
      async delegate(_input, { progress, signal }) {
        const written = { targetSessionId: "a", phase: "written" as const, index: 0, offset: 10 };
        const paused = {
          targetSessionId: "a",
          phase: "throttled" as const,
          index: 0,
          waitedMs: 100,
        };
        progress(written);
        progress(paused);
        start();
        setTimeout(() => {
          progress(written);
          progress(paused);
          progress({ ...paused, waitedMs: 90 });
          progress({ ...paused, index: 1, waitedMs: 200 });
          progress({ ...written, phase: "hashing", offset: 15 });
          progress({ ...written, offset: 9 });
          progress({ targetSessionId: "a", phase: "prepared" });
        }, 20_000);
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        cancelled();
        return [];
      },
    });
    cleanups.push(() => server.close());
    const closed = expect(
      requestDelegation(path, {
        ...attachment,
        files: [...attachment.files, "/tmp/next.txt"],
      }),
    ).rejects.toThrow(/closed|timed out/);
    await started;
    await vi.advanceTimersByTimeAsync(35_000);
    await closed;
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });

  it("rejects old delegation actions and empty messages without attachments", async () => {
    const path = socketPath();
    const delegate = vi.fn();
    const server = await startServiceControl({
      socketPath: path,
      getStatus: () => status,
      onStop: vi.fn(),
      delegate,
    });
    cleanups.push(() => server.close());
    for (const command of [
      { action: "delegate", input: attachment },
      { action: "delegate_v2", input: { ...attachment, files: [] } },
      { action: "delegate_v2", input: { ...attachment, files: ["/tmp/a\n/header"] } },
    ])
      expect(
        JSON.parse(await rawRequest(path, JSON.stringify({ version: 1, ...command }) + "\n")),
      ).toHaveProperty("error");
    expect(delegate).not.toHaveBeenCalled();
  });

  it("acknowledges stop and dispatches shutdown only once", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path);
    await expect(requestServiceControl(path, "stop")).resolves.toMatchObject({ state: "stopping" });
    await expect(requestServiceControl(path, "stop")).resolves.toMatchObject({ state: "stopping" });
    await expect(requestServiceControl(path, "status")).resolves.toMatchObject({
      state: "stopping",
    });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("sends no service information to a client that has not written a request", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path);
    const socket = connect(path);
    const onData = vi.fn();
    socket.on("data", onData);
    socket.on("error", () => {});
    cleanups.push(() => socket.destroy());
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    await sleep(30);
    expect(onData).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("does not require optional session details in order to stop", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path, vi.fn(), {
      ...status,
      info: { invalid: "x".repeat(1024 * 1024) } as unknown as ServiceStatus["info"],
    });
    await expect(requestServiceControl(path, "stop")).resolves.toMatchObject({ state: "stopping" });
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
  });

  it("keeps lifecycle status usable when optional display details change", async () => {
    const path = socketPath();
    await managedServer(path, vi.fn(), {
      ...status,
      info: { future: "display details" } as unknown as ServiceStatus["info"],
    });
    await expect(requestServiceControl(path, "status")).resolves.toEqual(status);
  });

  it("rejects unsupported command envelopes without stopping", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path);
    const response = await rawRequest(path, '{"version":2,"action":"stop"}\n');
    expect(JSON.parse(response)).toHaveProperty("error");
    expect(onStop).not.toHaveBeenCalled();
  });

  it("rejects extra commands in a frame without executing either", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path);
    await rawRequest(path, '{"version":1,"action":"status"}\n{"version":1,"action":"stop"}\n');
    expect(onStop).not.toHaveBeenCalled();
  });

  it("bounds incomplete requests without calling the service", async () => {
    const path = socketPath();
    const { onStop } = await managedServer(path);
    expect(await rawRequest(path, "x".repeat(16 * 1024 + 1))).toBe("");
    expect(onStop).not.toHaveBeenCalled();
  });

  it("rejects connections beyond the bounded pending-command capacity", async () => {
    const path = socketPath();
    const getStatus = vi.fn(() => status);
    const onStop = vi.fn();
    const server = await startServiceControl({ socketPath: path, getStatus, onStop });
    cleanups.push(() => server.close());
    const sockets = Array.from({ length: 64 }, () => connect(path));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
    });
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("error", reject);
          }),
      ),
    );
    // Destroying a socket with an unread request can surface as EOF or a reset, depending on OS.
    await expect(requestServiceControl(path, "status", 500)).rejects.toThrow(
      /^(Service control closed without a response|read ECONNRESET)$/,
    );
    expect(sockets.every((socket) => !socket.destroyed)).toBe(true);
    expect(getStatus).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("reassembles a fragmented response", async () => {
    const path = socketPath();
    await rawServer(path, (socket) => {
      socket.once("data", () => {
        const response = JSON.stringify({ version: 1, service: status });
        socket.write(response.slice(0, 10));
        setImmediate(() => socket.end(`${response.slice(10)}\n`));
      });
    });
    await expect(requestServiceControl(path, "status")).resolves.toEqual(status);
  });

  it("does not treat a connected service with no response as absent", async () => {
    const path = socketPath();
    await rawServer(path, () => {});
    await expect(requestServiceControl(path, "status", 30)).rejects.toThrow("timed out");
  });

  it("does not treat an empty response as absence", async () => {
    const path = socketPath();
    await rawServer(path, (socket) => socket.end());
    await expect(requestServiceControl(path, "status")).rejects.toThrow("without a response");
  });

  it.each([
    "not-json\n",
    '{"version":2,"service":{}}\n',
    `${JSON.stringify({ version: 1, service: { ...status, pid: -1 } })}\n`,
  ])("rejects invalid responses: %s", async (response) => {
    const path = socketPath();
    await rawServer(path, (socket) => socket.end(response));
    await expect(requestServiceControl(path, "status")).rejects.toThrow(
      "Invalid service control response",
    );
  });

  it("bounds response memory even before a newline", async () => {
    const path = socketPath();
    await rawServer(path, (socket) => socket.end("x".repeat(1024 * 1024 + 1)));
    await expect(requestServiceControl(path, "status")).rejects.toThrow("size limit");
  });

  it("rejects invalid client timeout values", async () => {
    await expect(requestServiceControl(socketPath(), "status", 0)).rejects.toThrow(
      "Invalid service control timeout",
    );
  });
});
