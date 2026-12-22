import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import { launchInAquaGui, needsAquaBridge, toolEnv } from "./mac-aqua-launch.js";
import { openMacChannel } from "./mac-private-channel.js";

const execute = promisify(execFile);
type Launch = (bin: string, args: string[], signal: AbortSignal) => Promise<unknown>;

// LaunchServices owns the app. Only open(1) needs a short-lived Aqua job.
export async function launchUnicodeAux(
  app: string,
  signal: AbortSignal,
  launch?: Launch,
): Promise<Socket> {
  signal.throwIfAborted();
  const bridge = !launch && (await needsAquaBridge());
  const { socket, job } = await openMacChannel("input", signal, async (bootstrap, opening) => {
    const bin = "/usr/bin/open";
    const args = ["-g", "-n", app, "--args", "--bootstrap", bootstrap];
    if (bridge)
      return launchInAquaGui({
        labelPrefix: "top.vita-tools.dev-anywhere.aux-open",
        programArguments: [bin, ...args],
        env: toolEnv,
        signal: opening,
      });
    if (launch) await launch(bin, args, opening);
    else await execute(bin, args, { signal: opening, timeout: 5000, env: toolEnv });
  });
  try {
    if (signal.aborted || socket.destroyed) {
      socket.destroy();
      throw new Error("Input channel unavailable");
    }
    return socket;
  } finally {
    void job?.bootout();
  }
}
