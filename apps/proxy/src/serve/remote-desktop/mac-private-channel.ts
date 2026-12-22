import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";

type Job = { bootout: () => Promise<void> };
type Launch = (bootstrap: string, signal: AbortSignal) => Promise<Job | void>;

// Both LaunchServices and launchd helpers authenticate to the owning Proxy.
// Neither the nonce nor a reusable endpoint is part of the launch arguments.
export async function openMacChannel(
  kind: "bridge" | "input",
  signal: AbortSignal,
  launch: Launch,
) {
  signal.throwIfAborted();
  const nonce = randomBytes(32).toString("hex");
  const dir = mkdtempSync(join(realpathSync("/tmp"), kind === "input" ? "da-aux-" : "da-rfb-"));
  const socketPath = join(dir, kind + ".sock");
  const bootstrap = join(dir, "bootstrap.json");
  const pending = new Set<Socket>();
  const server = createServer();
  const stop = new AbortController();
  const opening = AbortSignal.any([signal, stop.signal]);
  const fail = () => stop.abort();
  const timeout = setTimeout(fail, 5000).unref();
  let accepted: Socket | undefined;
  let job: Job | undefined;
  let launched = false;
  let abort: (() => void) | undefined;
  try {
    try {
      chmodSync(dir, 0o700);
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(new Error("Helper handshake cancelled"));
        opening.addEventListener("abort", abort, { once: true });
        server.on("error", fail);
        server.on("connection", (socket) => {
          if (accepted || opening.aborted || pending.size >= 4) return socket.destroy();
          pending.add(socket);
          socket.on("error", () => socket.destroy());
          socket.once("close", () => {
            pending.delete(socket);
            if (accepted === socket) fail();
          });
          let buffer = "";
          const hello = (chunk: Buffer) => {
            if (accepted || buffer.length + chunk.length > 65) return socket.destroy();
            buffer += chunk.toString("latin1");
            if (buffer.length < 65) return;
            if (buffer !== nonce + "\n" || opening.aborted) return socket.destroy();
            accepted = socket;
            socket.off("data", hello);
            socket.pause();
            pending.delete(socket);
            // Only one authenticated owner. Keep its first binary record
            // buffered until the caller has attached the stream parser.
            socket.write("ready\n");
            if (launched) resolve();
          };
          socket.on("data", hello);
        });
        server.listen(socketPath, () => {
          if (opening.aborted) return;
          try {
            chmodSync(socketPath, 0o600);
            writeFileSync(
              bootstrap,
              JSON.stringify({ socketPath, parentPid: process.pid, nonce }),
              {
                mode: 0o600,
                flag: "wx",
              },
            );
            void launch(bootstrap, opening).then((handle) => {
              // A launchctl result can race both the nonce and cancellation.
              if (opening.aborted) return void handle?.bootout();
              job = handle || undefined;
              launched = true;
              if (accepted) resolve();
            }, fail);
          } catch {
            fail();
          }
        });
      });
    } finally {
      clearTimeout(timeout);
      if (abort) opening.removeEventListener("abort", abort);
      server.close();
      for (const socket of pending) socket.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
    if (!accepted || accepted.destroyed || opening.aborted) throw new Error("Helper closed");
    return { socket: accepted, job };
  } catch {
    stop.abort();
    accepted?.destroy();
    await job?.bootout();
    throw new Error(kind === "input" ? "Input channel unavailable" : "Desktop channel unavailable");
  }
}
