import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFileStreamFrame, SessionState } from "@dev-anywhere/shared";
import { RemoteFileUploadManager } from "#src/serve/remote-file-upload.js";
import { recoverInterruptedUploads, stageUpload } from "#src/serve/upload-storage.js";
import type { RelayConnection } from "#src/serve/relay-connection.js";
import type { SessionManager } from "#src/serve/session-manager.js";

async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("waitFor timed out");
}

describe("RemoteFileUploadManager", () => {
  let dataDir: string;
  let relayConnection: Pick<RelayConnection, "sendRaw">;
  let sessionManager: Pick<SessionManager, "getSession">;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-upload-"));
    relayConnection = { sendRaw: vi.fn() };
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
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("writes streamed upload chunks and returns the created path", async () => {
    const manager = new RemoteFileUploadManager({
      relayConnection: relayConnection as RelayConnection,
      sessionManager: sessionManager as SessionManager,
      dataDir,
      randomSuffix: () => "abc123",
    });

    manager.start({
      type: "remote_file_upload_stream_request",
      uploadId: "upload-1",
      sessionId: "s1",
      kind: "file",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
    });
    expect(
      manager.handleBinary(
        Buffer.from(encodeFileStreamFrame("upload-1", 0, Buffer.from("hello "))),
      ),
    ).toBe(true);
    expect(
      manager.handleBinary(Buffer.from(encodeFileStreamFrame("upload-1", 1, Buffer.from("world")))),
    ).toBe(true);
    manager.complete({ type: "remote_file_upload_stream_complete", uploadId: "upload-1" });

    await waitFor(() => expect(relayConnection.sendRaw).toHaveBeenCalledTimes(1));
    const response = JSON.parse(vi.mocked(relayConnection.sendRaw).mock.calls[0]?.[0] ?? "{}");
    expect(response).toMatchObject({
      type: "remote_file_upload_stream_response",
      uploadId: "upload-1",
      sessionId: "s1",
      success: true,
      path: join(dataDir, "up-abc123.txt"),
    });
    expect(readFileSync(response.path, "utf8")).toBe("hello world");
  });

  it("rejects unsupported clipboard image mime types before creating a file", async () => {
    const manager = new RemoteFileUploadManager({
      relayConnection: relayConnection as RelayConnection,
      sessionManager: sessionManager as SessionManager,
      dataDir,
      randomSuffix: () => "badmime",
    });

    manager.start({
      type: "remote_file_upload_stream_request",
      uploadId: "upload-2",
      sessionId: "s1",
      kind: "clipboard_image",
      fileName: "shot.bmp",
      mimeType: "image/bmp",
      size: 10,
    });

    expect(relayConnection.sendRaw).toHaveBeenCalledTimes(1);
    const response = JSON.parse(vi.mocked(relayConnection.sendRaw).mock.calls[0]?.[0] ?? "{}");
    expect(response).toMatchObject({
      type: "remote_file_upload_stream_response",
      uploadId: "upload-2",
      sessionId: "s1",
      success: false,
      error: "不支持这种图片格式",
    });
    expect(existsSync(join(dataDir, "paste-badmime.bmp"))).toBe(false);
  });

  it("removes a partial file when an upload is canceled", async () => {
    const manager = new RemoteFileUploadManager({
      relayConnection: relayConnection as RelayConnection,
      sessionManager: sessionManager as SessionManager,
      dataDir,
      randomSuffix: () => "canceled",
    });
    const path = join(dataDir, "up-canceled.mp4");

    manager.start({
      type: "remote_file_upload_stream_request",
      uploadId: "upload-canceled",
      sessionId: "s1",
      kind: "file",
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      size: 1024,
    });
    manager.handleBinary(
      Buffer.from(encodeFileStreamFrame("upload-canceled", 0, Buffer.from("partial"))),
    );
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(dataDir)).toEqual([expect.stringMatching(/\.part$/u)]);
    manager.cancel({
      type: "remote_file_upload_stream_cancel",
      uploadId: "upload-canceled",
    });

    await waitFor(() => expect(readdirSync(dataDir)).toEqual([]));
    expect(relayConnection.sendRaw).not.toHaveBeenCalled();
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
