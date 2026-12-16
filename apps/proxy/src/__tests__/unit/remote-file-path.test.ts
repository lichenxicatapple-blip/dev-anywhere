import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guessMimeType, resolveRemoteFilePath } from "#src/serve/remote-file-path.js";

describe("remote-file-path", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dev-anywhere-remote-file-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolves relative paths from session cwd", () => {
    const file = join(dir, "notes.txt");
    writeFileSync(file, "hello");

    expect(resolveRemoteFilePath("notes.txt", dir)).toBe(realpathSync(file));
  });

  it("resolves absolute paths without a preview whitelist", () => {
    const file = join(dir, "outside.log");
    writeFileSync(file, "hello");

    expect(resolveRemoteFilePath(file, "/tmp/other-cwd")).toBe(realpathSync(file));
  });

  it("expands shell-style home paths before resolving remote files", () => {
    const homeRelativeDir = join(".dev-anywhere-test", `remote-file-${Date.now()}`);
    const homeDir = join(homedir(), homeRelativeDir);
    mkdirSync(homeDir, { recursive: true });
    const file = join(homeDir, "preview.jpg");
    writeFileSync(file, "jpeg");

    try {
      expect(resolveRemoteFilePath(`~/${relative(homedir(), file)}`, dir)).toBe(realpathSync(file));
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["mp3", "audio/mpeg"],
    ["wav", "audio/wav"],
    ["m4a", "audio/mp4"],
    ["aac", "audio/aac"],
    ["ogg", "audio/ogg"],
    ["oga", "audio/ogg"],
    ["opus", "audio/ogg"],
    ["flac", "audio/flac"],
    ["weba", "audio/webm"],
  ])("reports %s audio for native media players", (ext, mimeType) => {
    expect(guessMimeType(join(dir, `录音.${ext.toUpperCase()}`))).toBe(mimeType);
  });

  it("guesses common mime types and falls back to octet-stream", () => {
    expect(guessMimeType("/tmp/data.json")).toBe("application/json");
    expect(guessMimeType("/tmp/shot.png")).toBe("image/png");
    expect(guessMimeType("/tmp/archive.unknown")).toBe("application/octet-stream");
  });

  it.each([
    ["heic", "image/heic"],
    ["heif", "image/heif"],
    ["bmp", "image/bmp"],
  ])("reports %s images without changing the file representation", (ext, mimeType) => {
    expect(guessMimeType(join(dir, `photo.${ext}`))).toBe(mimeType);
    expect(guessMimeType(join(dir, `photo.${ext.toUpperCase()}`))).toBe(mimeType);
  });

  it.skipIf(process.platform !== "win32")(
    "expands Windows home paths independently of the session cwd",
    () => {
      const file = join(dir, "中文 预览.png");
      writeFileSync(file, "png");

      expect(resolveRemoteFilePath(`~\\${relative(homedir(), file)}`, dir)).toBe(
        realpathSync(file),
      );
    },
  );

  it("resolves the home directory itself", () => {
    expect(resolveRemoteFilePath("~", dir)).toBe(realpathSync(homedir()));
  });
});
