import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
type Launch = (bin: string, args: string[], signal: AbortSignal) => Promise<unknown>;

function removeBootstrap(dir: string, accepted?: Socket) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    // A failed cleanup prevents returning the channel to its owner.
    accepted?.destroy();
    throw error;
  }
}

// LaunchServices owns the process. Shutdown closes the authenticated socket,
// including when the user pauses while open(1) is still running.
export async function launchUnicodeAux(
  app: string,
  signal: AbortSignal,
  launch: Launch = (bin, args, signal) =>
    execute(bin, args, {
      signal,
      timeout: 5000,
      env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME },
    }),
): Promise<Socket> {
  signal.throwIfAborted();
  const nonce = randomBytes(32).toString("hex");
  const dir = mkdtempSync(join(realpathSync("/tmp"), "da-aux-"));
  const socketPath = join(dir, "input.sock");
  const bootstrap = join(dir, "bootstrap.json");
  const pending = new Set<Socket>();
  const server = createServer();
  let accepted: Socket | undefined;
  let cleanup: (() => void) | undefined;
  try {
    chmodSync(dir, 0o700);
    return await new Promise<Socket>((resolve, reject) => {
      const abort = () => reject(new Error("Input channel unavailable"));
      const timer = setTimeout(abort, 5000).unref();
      signal.addEventListener("abort", abort, { once: true });
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      cleanup = finish;
      server.on("error", abort);
      server.on("connection", (socket) => {
        if (accepted || pending.size >= 4) return socket.destroy();
        pending.add(socket);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => pending.delete(socket));
        let buffer = "";
        const hello = (chunk: Buffer) => {
          if (accepted || buffer.length + chunk.length > 65) return socket.destroy();
          buffer += chunk.toString("latin1");
          if (buffer.length < 65) return;
          if (buffer !== nonce + "\n" || signal.aborted) return socket.destroy();
          accepted = socket;
          socket.off("data", hello);
          socket.pause();
          pending.delete(socket);
          socket.write("ready\n");
          resolve(socket);
        };
        socket.on("data", hello);
      });
      server.listen(socketPath, () => {
        if (signal.aborted) return abort();
        try {
          chmodSync(socketPath, 0o600);
          writeFileSync(bootstrap, JSON.stringify({ socketPath, parentPid: process.pid, nonce }), {
            mode: 0o600,
            flag: "wx",
          });
          launch(
            "/usr/bin/open",
            ["-g", "-n", app, "--args", "--bootstrap", bootstrap],
            signal,
          ).catch(abort);
        } catch {
          abort();
        }
      });
    });
  } finally {
    cleanup?.();
    server.close();
    for (const socket of pending) socket.destroy();
    removeBootstrap(dir, accepted);
  }
}
