import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDB_COMPANION_VERSION,
  provisionIdbCompanion,
} from "#src/serve/device-preview/idb-companion.js";

describe.skipIf(process.platform === "win32")("verified idb installation", () => {
  let root: string;
  let cache: string;
  let archive: string;
  let digest: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "da-idb-test-"));
    cache = join(root, "cache");
    archive = join(root, "fixture.tgz");
    const input = join(root, "bundle");
    await mkdir(join(input, "Resources"), { recursive: true });
    for (const file of ["idb_companion", "Resources/SimulatorFrameworkBridge-iOS"]) {
      await writeFile(join(input, file), "fixture", { mode: 0o755 });
    }
    execFileSync("/usr/bin/tar", ["-czf", archive, "-C", input, "."]);
    digest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("downloads once for concurrent requests and reuses the published installation", async () => {
    const download = vi.fn((path: string) => copyFile(archive, path));
    const install = () => provisionIdbCompanion(cache, digest, download);
    const [first, second] = await Promise.all([install(), install()]);
    expect(second).toBe(first);
    expect(await install()).toBe(first);
    expect(download).toHaveBeenCalledTimes(1);
    expect(await readFile(first, "utf8")).toBe("fixture");
  });

  it("rejects invalid bytes before extraction and recovers after a failed download", async () => {
    const download = vi.fn((path: string) => copyFile(archive, path));
    download.mockImplementationOnce((path: string) => writeFile(path, "corrupt archive"));
    await expect(provisionIdbCompanion(cache, digest, download)).rejects.toThrow("SHA-256");
    expect(await readdir(cache)).toEqual([`${IDB_COMPANION_VERSION}.lock`]);
    download.mockRejectedValueOnce(new Error("offline"));
    await expect(provisionIdbCompanion(cache, digest, download)).rejects.toThrow("offline");
    const installed = await provisionIdbCompanion(cache, digest, download);
    expect(await readFile(installed, "utf8")).toBe("fixture");
  });

  it("repairs an incomplete cache and reclaims interrupted staging for this release", async () => {
    const partial = join(cache, IDB_COMPANION_VERSION);
    const abandoned = `.stage-${IDB_COMPANION_VERSION}-dead`;
    await mkdir(join(cache, abandoned), { recursive: true });
    await mkdir(partial);
    await writeFile(join(partial, "idb_companion"), "incomplete", { mode: 0o755 });
    const installed = await provisionIdbCompanion(cache, digest, (path) => copyFile(archive, path));
    expect(await readFile(installed, "utf8")).toBe("fixture");
    expect(await readdir(cache)).not.toContain(abandoned);
  });
});
