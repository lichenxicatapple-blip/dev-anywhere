import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DirectFileChannel,
  encodeFileStreamFrame,
  SessionState,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { RemoteFileUploadManager } from "#src/serve/remote-file-upload.js";
import { recoverInterruptedUploads, stageUpload } from "#src/serve/upload-storage.js";
import type { RelayConnection } from "#src/serve/relay-connection.js";
import type { SessionManager } from "#src/serve/session-manager.js";

type UploadRequest = ControlMessage<"remote_file_upload_stream_request">;
const upload = {
  bindingId: "binding-1",
  uploadId: crypto.randomUUID(),
  sessionId: "s1",
  kind: "file",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 11,
} as const;

describe("RemoteFileUploadManager", () => {
  let dataDir: string;
  let manager: RemoteFileUploadManager;
  let receiver: FileUploadReceiver;
  let replies: ControlMessage<
    "remote_file_upload_stream_response" | "remote_file_upload_stream_ack"
  >[];
  let sequence: number;
  let relayConnection: Pick<RelayConnection, "sendRaw">;
  let sessionManager: Pick<SessionManager, "getSession">;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-upload-"));
    replies = [];
    sequence = 0;
    receiver = new FileUploadReceiver(dataDir);
    relayConnection = { sendRaw: (raw) => replies.push(JSON.parse(raw)) };
    sessionManager = {
      getSession: vi.fn(() => ({
        id: "s1",
        kind: "agent" as const,
        mode: "pty" as const,
        provider: "claude" as const,
        ptyOwner: "local-terminal" as const,
        state: SessionState.IDLE,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        cwd: dataDir,
        pid: 1,
      })),
    };
    manager = new RemoteFileUploadManager({ relayConnection, sessionManager, receiver });
  });

  afterEach(async () => {
    vi.useRealTimers();
    manager.cancelAll();
    await receiver.discard(upload);
    rmSync(dataDir, { recursive: true, force: true });
  });

  function command(action: UploadRequest["action"], fields: Partial<UploadRequest> = {}) {
    const requestId = "request-" + ++sequence;
    const done = manager.start({
      type: "remote_file_upload_stream_request",
      ...upload,
      action,
      requestId,
      ...fields,
    });
    const send = (text: string, seq = 0) =>
      manager.handleBinary(Buffer.from(encodeFileStreamFrame(requestId, seq, Buffer.from(text))));
    const complete = () =>
      manager.complete({ type: "remote_file_upload_stream_complete", requestId });
    return { requestId, send, complete, done };
  }

  async function append(offset: number, text: string) {
    const chunk = command({ type: "append", offset, length: text.length });
    chunk.send(text);
    chunk.complete();
    await chunk.done;
    return replies.at(-1);
  }

  it("reports only written bytes and publishes exactly once even when the finish receipt is lost", async () => {
    const chunk = command({ type: "append", offset: 0, length: 11 });
    chunk.send("hello ");
    chunk.send("world", 1);
    chunk.complete();
    await chunk.done;
    expect(replies).toEqual([
      expect.objectContaining({ requestId: chunk.requestId, success: true, offset: 11 }),
    ]);
    expect(readdirSync(dataDir)).toEqual([expect.stringMatching(/\.part$/u)]);
    expect(readFileSync(join(dataDir, readdirSync(dataDir)[0]!), "utf8")).toBe("hello world");
    await Promise.all([command({ type: "finish" }).done, command({ type: "finish" }).done]);
    const saved = receiver.status(upload);
    expect(saved).toEqual({ offset: 11, path: expect.stringMatching(/up-[\w-]+\.txt$/u) });
    for (const result of replies.slice(1))
      expect(result).toMatchObject({ ...saved, success: true });
    await command({ type: "discard" }).done;
    expect(await new FileUploadReceiver(dataDir).finish(upload)).toEqual(saved);
    expect(readFileSync(saved.path!, "utf8")).toBe("hello world");
    expect(readdirSync(dataDir)).toHaveLength(1);
  });

  it("rejects unsupported clipboard image mime types before creating a file", async () => {
    await command(
      { type: "append", offset: 0, length: 10 },
      {
        kind: "clipboard_image",
        fileName: "shot.bmp",
        mimeType: "image/bmp",
      },
    ).done;
    expect(replies.at(-1)).toMatchObject({ success: false, error: "不支持这种图片格式" });
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("retains a written prefix across file socket loss and rejects stale offsets or concurrent writers", async () => {
    const first = command({ type: "append", offset: 0, length: 11 });
    first.send("hello ");
    await vi.waitFor(() => expect(receiver.status(upload)).toEqual({ offset: 6 }));
    expect(await append(6, "world")).toMatchObject({
      success: false,
      errorCode: "OPERATION_CONFLICT",
    });
    manager.cancelAll();
    await first.done;
    expect(await append(0, "again")).toMatchObject({
      success: false,
      errorCode: "OPERATION_CONFLICT",
    });
    await command({ type: "finish" }).done;
    expect(replies.at(-1)).toMatchObject({ success: false, errorCode: "OPERATION_CONFLICT" });
    expect(receiver.status(upload)).toEqual({ offset: 6 });
    // A stale frame from the detached request must not enter its replacement.
    const next = command({ type: "append", offset: 6, length: 5 });
    first.send("xxxxx", 1);
    next.send("world");
    next.complete();
    await next.done;
    const saved = await receiver.finish(upload);
    expect(readFileSync(saved.path!, "utf8")).toBe("hello world");
  });

  it("cancels an active writer, removes its partial file and releases the reservation", async () => {
    const chunk = command({ type: "append", offset: 0, length: 11 });
    chunk.send("prefix");
    await vi.waitFor(() => expect(receiver.status(upload).offset).toBe(6));
    await command({ type: "discard" }).done;
    await chunk.done;
    expect(receiver.status(upload)).toEqual({ offset: 0 });
    expect(readdirSync(dataDir)).toEqual([]);
    expect(receiver).toMatchObject({ reservedBytes: 0n });
    await receiver.discard(upload);
  });

  it("drains already forwarded frames before detaching the HTTP writer", async () => {
    const first = command({ type: "append", offset: 0, length: 11 });
    first.send("hello ");
    manager.cancel(first.requestId);
    await first.done;
    expect(receiver.status(upload)).toEqual({ offset: 6 });
    expect(await append(6, "world")).toMatchObject({ offset: 11, success: true });
    expect(readFileSync((await receiver.finish(upload)).path!, "utf8")).toBe("hello world");
  });

  it("expires a stalled writer even if its socket never closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stalled = command({ type: "append", offset: 0, length: 11 });
    stalled.send("hello");
    await vi.waitFor(() => expect(receiver.status(upload).offset).toBe(5));
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    vi.useRealTimers();
    await stalled.done;
    await vi.waitFor(() => expect(readdirSync(dataDir)).toEqual([]));
    expect(receiver).toMatchObject({ reservedBytes: 0n });
  });

  it("expires an abandoned part between requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await append(0, "hello");
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(readdirSync(dataDir)).toEqual([]));
    expect(receiver.status(upload)).toEqual({ offset: 0 });
    expect(receiver).toMatchObject({ reservedBytes: 0n });
  });

  it("does not resume or recreate a direct upload canceled during writer takeover", async () => {
    const ready = vi.fn();
    const channel = new DirectFileChannel(ready);
    const receiving = receiver.receive(channel, upload).catch((error: unknown) => error);
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    const consume = vi.fn();
    const recovery = receiver.recover(upload);
    const append = receiver.append(upload, 0, { consume, interrupt: vi.fn() });
    const discard = receiver.discard(upload);
    await Promise.all([
      expect(recovery).rejects.toThrow("上传已取消"),
      expect(append).rejects.toThrow("上传已取消"),
      discard,
    ]);
    expect(await receiving).toBeInstanceOf(Error);
    expect(consume).not.toHaveBeenCalled();
    expect(readdirSync(dataDir)).toEqual([]);
    expect(receiver).toMatchObject({ reservedBytes: 0n });
  });

  it.each(["status", "append"])(
    "takes over a half-open direct writer on Relay %s without racing its offset",
    async (method) => {
      const channel = new DirectFileChannel(() => {});
      const stopped = receiver.receive(channel, upload).catch((error: unknown) => error);
      channel.receive(Buffer.from("hello "));
      await vi.waitFor(() => expect(receiver.status(upload)).toEqual({ offset: 6 }));
      await command({ type: "status", takeover: true }, { bindingId: "other" }).done;
      expect(replies.at(-1)).toMatchObject({ offset: 0 });
      await command({ type: "status" }).done;
      expect(receiver.status(upload)).toEqual({ offset: 6 });
      if (method === "status") {
        await command({ type: "status", takeover: true }).done;
        expect(replies.at(-1)).toMatchObject({ success: true, offset: 6 });
      }
      expect(await append(6, "world")).toMatchObject({ success: true, offset: 11 });
      expect(await stopped).toBeInstanceOf(Error);
      channel.receive(Buffer.from("stale"));
      const receipt = await receiver.finish(upload);
      expect(readFileSync(receipt.path!, "utf8")).toBe("hello world");
      expect(replies.every((message) => !("error" in message))).toBe(true);
      expect(receiver).toMatchObject({ reservedBytes: 0n });
    },
  );

  it("resumes an interrupted direct upload via the same receiver and preserves a lost direct receipt", async () => {
    const direct = new DirectFileChannel(() => {});
    const receiving = receiver.receive(direct, upload);
    direct.receive(Buffer.from("hello "));
    await vi.waitFor(() => expect(receiver.status(upload)).toEqual({ offset: 6 }));
    direct.close();
    await expect(receiving).rejects.toThrow("文件直连已断开");
    expect(await append(6, "world")).toMatchObject({ success: true, offset: 11 });
    const saved = await receiver.finish(upload);
    expect(readFileSync(saved.path!, "utf8")).toBe("hello world");

    const empty = { ...upload, size: 0, uploadId: "direct-empty" };
    const losesReceipt = new DirectFileChannel((raw) => {
      if (typeof raw === "string" && JSON.parse(raw).type === "saved")
        throw new Error("receipt lost");
    });
    losesReceipt.receive(JSON.stringify({ type: "finish" }));
    await expect(receiver.receive(losesReceipt, empty)).rejects.toThrow("receipt lost");
    const receipt = receiver.status(empty);
    expect(receipt.path).toBeDefined();
    expect(await receiver.finish(empty)).toEqual(receipt);
    expect(readFileSync(receipt.path!)).toHaveLength(0);
  });

  it("reclaims only this profile's abandoned staging files after restart", async () => {
    const transfer = {
      kind: "file",
      fileName: "document.part",
      mimeType: "application/octet-stream",
    } as const;
    const interrupted = stageUpload(transfer, dataDir, "interrupted");
    writeFileSync(interrupted.partial, "incomplete");
    const committed = stageUpload(transfer, dataDir, "committed");
    writeFileSync(committed.partial, "complete");
    // Process exit after publishing, before dropping the extra hard link.
    linkSync(committed.partial, committed.path);
    const foreign = ".partial-" + "0".repeat(64) + "-up-foreign.part";
    writeFileSync(join(dataDir, foreign), "active in another profile");
    await recoverInterruptedUploads(dataDir);
    await recoverInterruptedUploads(dataDir);
    expect(readdirSync(dataDir).sort()).toEqual([foreign, "up-committed.part"].sort());
    expect(readFileSync(committed.path, "utf8")).toBe("complete");
  });
});
