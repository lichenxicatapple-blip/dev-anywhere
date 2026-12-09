import { get, request } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudflareFileTunnel } from "#src/serve/cloudflare-file-tunnel.js";
import { CloudflaredLocator } from "#src/serve/preview/cloudflared-locator.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { createChildProcessFake } from "./test-fakes.js";

afterEach(() => vi.useRealTimers());

it("serves inline video ranges with a readable cross-origin Content-Range header", async () => {
  const directory = await mkdtemp(join(tmpdir(), "file-tunnel-preview-"));
  const sendRaw = vi.fn();
  const locator = new CloudflaredLocator();
  vi.spyOn(locator, "inspect").mockResolvedValue({
    capability: { available: true, command: "cloudflared" },
    command: "cloudflared",
    env: {},
  });
  let origin = "";
  const tunnel = new CloudflareFileTunnel(
    { getSession: vi.fn().mockReturnValue({ cwd: directory }) },
    { sendRaw },
    new FileUploadReceiver(directory),
    locator,
    (options) => {
      origin = options.originUrl;
      const publicUrl = Promise.resolve("https://test.trycloudflare.com");
      return {
        child: createChildProcessFake(),
        stop: vi.fn(),
        getOutput: () => "",
        publicUrl,
        connectionReady: Promise.resolve(),
        publicReady: publicUrl,
      };
    },
  );
  try {
    const bytes = Uint8Array.from({ length: 80 }, (_, index) => index);
    await writeFile(join(directory, "preview.mp4"), bytes);
    await tunnel.issue({
      type: "remote_file_tunnel_request",
      requestId: "preview",
      sessionId: "s1",
      transfer: { direction: "download", disposition: "inline", path: "preview.mp4" },
    });
    const { pathname } = new URL(JSON.parse(sendRaw.mock.lastCall![0]).url);
    const url = origin + pathname;
    const meta = await fetch(url, { method: "HEAD" });
    expect(meta.headers.get("Content-Type")).toBe("video/mp4");
    expect(meta.headers.get("Content-Disposition")).toMatch(/^inline;/);
    const response = await fetch(url, { headers: { Range: "bytes=12-27" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 12-27/80");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("Content-Range");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.slice(12, 28));
  } finally {
    await tunnel.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps an idle, opted-in tunnel, expires individual grants, and replaces an exited child", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const sendRaw = vi.fn();
  const locator = new CloudflaredLocator();
  vi.spyOn(locator, "inspect").mockResolvedValue({
    capability: { available: true, command: "cloudflared" },
    command: "cloudflared",
    env: {},
  });
  const children: ReturnType<typeof createChildProcessFake>[] = [];
  const stop = vi.fn(async () => {});
  let loopback = "";
  const tunnel = new CloudflareFileTunnel(
    { getSession: vi.fn().mockReturnValue({ cwd: process.cwd() }) },
    { sendRaw },
    new FileUploadReceiver(),
    locator,
    (options) => {
      expect(options.protocol).toBe("http2");
      const child = createChildProcessFake();
      children.push(child);
      loopback = options.originUrl;
      const url = Promise.resolve("https://file-" + children.length + ".trycloudflare.com");
      return {
        child,
        stop,
        getOutput: () => "",
        publicUrl: url,
        connectionReady: Promise.resolve(),
        publicReady: url,
      };
    },
  );
  const grant = async () => {
    await tunnel.issue({
      type: "remote_file_tunnel_request",
      requestId: "test",
      sessionId: "s1",
      transfer: {
        direction: "upload",
        fileName: "x",
        mimeType: "text/plain",
        kind: "file",
        size: 1,
      },
    });
    return new URL(JSON.parse(sendRaw.mock.lastCall![0]).url);
  };
  const status = (url: URL) =>
    new Promise<number | undefined>((resolve, reject) => {
      get(loopback + url.pathname, { method: "HEAD" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }).on("error", reject);
    });
  try {
    tunnel.setWarm(true);
    tunnel.setWarm(true);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const first = await grant();
    expect(await status(first)).toBe(204);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(await status(first)).toBe(404);
    expect((await grant()).origin).toBe(first.origin);
    expect(stop).not.toHaveBeenCalled();
    children[0]!.emit("exit", 1, null);
    expect(sendRaw).toHaveBeenCalledWith(expect.stringContaining('"origin":null'));
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect((await grant()).origin).not.toBe(first.origin);
    tunnel.setWarm(false);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(children).toHaveLength(2);
  } finally {
    await tunnel.close();
  }
});

it.each(["relay", "expiry"] as const)("discards a stalled partial upload on %s", async (reason) => {
  const directory = await mkdtemp(join(tmpdir(), "file-tunnel-cleanup-"));
  const sendRaw = vi.fn();
  const locator = new CloudflaredLocator();
  vi.spyOn(locator, "inspect").mockResolvedValue({
    capability: { available: true, command: "cloudflared" },
    command: "cloudflared",
    env: {},
  });
  let origin = "";
  const tunnel = new CloudflareFileTunnel(
    { getSession: vi.fn().mockReturnValue({ cwd: directory }) },
    { sendRaw },
    new FileUploadReceiver(directory),
    locator,
    (options) => {
      origin = options.originUrl;
      const publicUrl = Promise.resolve("https://test.trycloudflare.com");
      return {
        child: createChildProcessFake(),
        stop: vi.fn(),
        getOutput: () => "",
        publicUrl,
        publicReady: publicUrl,
        connectionReady: Promise.resolve(),
      };
    },
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    tunnel.setWarm(true);
    await tunnel.issue({
      type: "remote_file_tunnel_request",
      requestId: "issue",
      sessionId: "s1",
      transfer: { direction: "upload", kind: "file", mimeType: "text/plain", size: 16 },
    });
    const issued = sendRaw.mock.calls
      .map(([data]) => JSON.parse(data))
      .find((m) => m.requestId === "issue");
    const { pathname } = new URL(issued.url);
    const upload = request(origin + pathname + "?offset=0", { method: "POST" });
    const closed = new Promise<void>((resolve) => {
      upload.on("error", () => {});
      upload.on("close", resolve);
    });
    upload.write("first");
    const partial = async () => {
      const [name] = await readdir(directory);
      return name?.endsWith(".part") ? readFile(join(directory, name), "utf8") : undefined;
    };
    await vi.waitFor(async () => expect(await partial()).toBe("first"));
    if (reason === "relay") {
      const cancel = {
        type: "remote_file_tunnel_cancel_upload",
        requestId: "cancel",
        sessionId: "s1",
        grantId: pathname.slice("/files/".length),
      } as const;
      await tunnel.cancelUpload({ ...cancel, sessionId: "another-session" });
      expect(await partial()).toBe("first");
      await tunnel.cancelUpload(cancel);
      expect(await readdir(directory)).toEqual([]);
      await tunnel.cancelUpload(cancel);
      expect(JSON.parse(sendRaw.mock.lastCall![0])).toMatchObject({
        requestId: "cancel",
        cancelled: true,
      });
    } else {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      upload.write("second");
      await vi.waitFor(async () => expect(await partial()).toBe("firstsecond"));
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(await partial()).toBe("firstsecond");
      await vi.advanceTimersByTimeAsync(60_001);
    }
    await closed;
    await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));
  } finally {
    await tunnel.close();
    await rm(directory, { recursive: true, force: true });
  }
});
