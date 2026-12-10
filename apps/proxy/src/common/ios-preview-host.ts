import { execFileSync } from "node:child_process";
import { release } from "node:os";

function detectIdbHost(): boolean {
  if (process.platform !== "darwin" || Number.parseInt(release(), 10) < 24) return false;
  if (process.arch === "arm64") return true;
  // A Proxy running x86 Node through Rosetta can still launch an arm64 companion.
  try {
    return (
      execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_000,
      }).trim() === "1"
    );
  } catch {
    return false;
  }
}

let supported: boolean | undefined;
export function supportsManagedIdbCompanion(): boolean {
  return (supported ??= detectIdbHost());
}
