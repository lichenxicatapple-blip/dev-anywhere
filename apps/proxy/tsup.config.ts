import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig } from "tsup";

// noExternal @dev-anywhere/shared: 发 npm 时 shared 是 workspace-only 包, 不对外单独发,
// 所以 inline 进 dist 让 dev-anywhere 成为 self-contained 可独立安装的包
// node-pty 是 native addon, 保留 external 让 npm install 时走 prebuild / node-gyp
export default defineConfig({
  entry: [
    "src/index.ts",
    "src/serve.ts",
    "src/session-worker.ts",
    "src/terminal-worker.ts",
    "src/preview-worker.ts",
    "src/update-runner.ts",
  ],
  format: ["esm"],
  dts: false,
  clean: true,
  sourcemap: true,
  target: "node20",
  external: ["node-datachannel"],
  // Bundle the patched terminal addons so npm installations receive the fixes too.
  noExternal: ["@dev-anywhere/shared", "@xterm/addon-serialize", "@xterm/addon-unicode-graphemes"],
  // 构建期将 process.env.NODE_ENV 替换为 "production"，
  // 让 src/common/env.ts 里的 IS_DEV 静态折叠为 false，dev 分支被 DCE 删除。
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  banner: {
    js: "#!/usr/bin/env node",
  },
  async onSuccess() {
    for (const name of ["da-delegate", "da-subagent"]) {
      const skillDirectory = resolve("dist/skills", name);
      await mkdir(skillDirectory, { recursive: true });
      await copyFile(
        resolve("../../skills", name, "SKILL.md"),
        resolve(skillDirectory, "SKILL.md"),
      );
    }
  },
});
