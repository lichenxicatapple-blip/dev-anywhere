import { createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DirectFileChannel,
  LAN_DOWNLOAD_RECORD_BYTES,
  lanDownloadNonce,
} from "@dev-anywhere/shared";
import { expect, it, vi } from "vitest";
import { openLanDownload, waitForLanDownloadSaved } from "#src/serve/lan-download.js";

it("serves authenticated records only once to the selected browser", async () => {
  const root = await mkdtemp(join(tmpdir(), "da-lan-download-"));
  const controller = new AbortController();
  const fixture = randomBytes(LAN_DOWNLOAD_RECORD_BYTES + 37);
  const file = join(root, "fixture.bin");
  const origin = "https://relay.example";
  const onActivity = vi.fn();
  try {
    await writeFile(file, fixture);
    const download = await openLanDownload({
      file,
      size: fixture.length,
      localAddress: "127.0.0.1",
      remoteAddress: "127.0.0.1",
      origin,
      signal: controller.signal,
      onActivity,
    });
    const denied = await fetch(download.source.url, {
      headers: { Origin: "https://unrelated.example" },
    });
    expect(denied.status).toBe(404);
    expect(onActivity).not.toHaveBeenCalled();

    const response = await fetch(download.source.url, { headers: { Origin: origin } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    const payload = Buffer.from(await response.arrayBuffer());
    // The authorized request resumes the idle timeout even before the first record is ready.
    expect(onActivity).toHaveBeenCalledTimes(3);
    const key = Buffer.from(download.source.key, "base64");
    const firstLength = LAN_DOWNLOAD_RECORD_BYTES + 16;
    const records = [payload.subarray(0, firstLength), payload.subarray(firstLength)];
    const decoded = records.map((record, index) => {
      const decipher = createDecipheriv("aes-256-gcm", key, lanDownloadNonce(index));
      decipher.setAuthTag(record.subarray(-16));
      return Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
    });
    expect(Buffer.concat(decoded)).toEqual(fixture);
    expect((await fetch(download.source.url, { headers: { Origin: origin } })).status).toBe(404);
    controller.abort();
    await expect(fetch(download.source.url)).rejects.toThrow();
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

it("extends the LAN download lease only on increasing read or write progress", async () => {
  const channel = new DirectFileChannel(() => {});
  const onActivity = vi.fn();
  const saved = waitForLanDownloadSaved(channel, 20, onActivity);
  for (const [received, written] of [
    [30, 0],
    [30, 0],
    [36, 0],
    [36, 20],
    [36, 20],
  ]) {
    channel.receive(JSON.stringify({ type: "lan-progress", received, written }));
  }
  channel.receive(JSON.stringify({ type: "saved" }));
  await saved;
  expect(onActivity).toHaveBeenCalledTimes(3);
});

it.each([
  [36, 21],
  [37, 0],
  [10, 0],
  [20, 9],
  [20, 21],
])("rejects impossible LAN progress (%i received, %i written)", async (received, written) => {
  const channel = new DirectFileChannel(() => {});
  const saved = waitForLanDownloadSaved(channel, 20, () => {});
  channel.receive(JSON.stringify({ type: "lan-progress", received: 20, written: 10 }));
  channel.receive(JSON.stringify({ type: "lan-progress", received, written }));
  await expect(saved).rejects.toThrow("接收端确认的文件大小不一致");
});
