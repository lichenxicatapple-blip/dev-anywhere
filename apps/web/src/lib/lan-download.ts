import {
  type DirectFileFrame,
  isPrivateLanIpv4,
  LAN_DOWNLOAD_RECORD_BYTES,
  LAN_DOWNLOAD_TAG_BYTES,
  lanDownloadCiphertextLength,
  lanDownloadNonce,
} from "@dev-anywhere/shared";

type LanDownloadSource = NonNullable<Extract<DirectFileFrame, { type: "lan-download" }>["source"]>;

interface LanDownload {
  body: ReadableStream<Uint8Array>;
  key: CryptoKey;
}

export async function getLanDownloadPermission(): Promise<PermissionStatus | undefined> {
  if (location.protocol !== "https:" || !globalThis.crypto?.subtle) return;
  try {
    const permission = await navigator.permissions.query({
      name: "local-network" as PermissionName,
    });
    if (permission.state !== "denied") return permission;
  } catch {
    // Browsers without this permission use the existing DataChannel.
  }
}

export async function openLanDownload(
  source: LanDownloadSource,
  connection: RTCPeerConnection,
  size: number,
  permission: PermissionStatus,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<LanDownload | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Chrome asks for permission when fetch starts. Only time the connection after consent.
  const onPermissionChange = () => {
    clearTimeout(timer);
    if (permission.state === "denied") controller.abort();
    if (permission.state === "granted") timer = setTimeout(() => controller.abort(), timeoutMs);
  };
  try {
    const url = new URL(source.url);
    if (
      url.protocol !== "http:" ||
      !isPrivateLanIpv4(url.hostname) ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/files\/[A-Za-z0-9_-]{24}$/.test(url.pathname)
    ) {
      return;
    }
    const offeredByPeer = connection.remoteDescription?.sdp.split("\n").some((line) => {
      if (!line.startsWith("a=candidate:")) return false;
      const fields = line.split(/\s+/);
      return fields[4] === url.hostname && fields[7] === "host";
    });
    if (!offeredByPeer) return;
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(atob(source.key), (character) => character.charCodeAt(0)),
      "AES-GCM",
      false,
      ["decrypt"],
    );
    permission.addEventListener("change", onPermissionChange);
    onPermissionChange();
    if (controller.signal.aborted) return;
    signal.throwIfAborted();
    const request: RequestInit & { targetAddressSpace: "local" } = {
      targetAddressSpace: "local",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.any([signal, controller.signal]),
    };
    const response = await fetch(url, request);
    if (
      response.ok &&
      response.body &&
      Number(response.headers.get("Content-Length")) === lanDownloadCiphertextLength(size)
    ) {
      return { body: response.body, key };
    }
    await response.body?.cancel().catch(() => {});
  } catch {
    signal.throwIfAborted();
  } finally {
    permission.removeEventListener("change", onPermissionChange);
    clearTimeout(timer);
  }
}

export async function receiveLanDownload(
  download: LanDownload,
  size: number,
  write: (chunk: Uint8Array) => Promise<void>,
  onActivity?: (received: number, written: number) => void,
): Promise<void> {
  const reader = download.body.getReader();
  const buffer = new Uint8Array(LAN_DOWNLOAD_RECORD_BYTES + LAN_DOWNLOAD_TAG_BYTES);
  let received = 0;
  let ciphertextBytes = 0;
  const expected = lanDownloadCiphertextLength(size);
  let filled = 0;
  let record = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      ciphertextBytes += value.byteLength;
      if (ciphertextBytes > expected) throw new Error("接收到的文件超出声明大小");
      if (value.byteLength) onActivity?.(ciphertextBytes, received);
      for (let offset = 0; offset < value.byteLength; ) {
        const plaintextLength = Math.min(size - received, LAN_DOWNLOAD_RECORD_BYTES);
        if (plaintextLength <= 0) throw new Error("接收到的文件超出声明大小");
        const recordLength = plaintextLength + LAN_DOWNLOAD_TAG_BYTES;
        const count = Math.min(recordLength - filled, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + count), filled);
        filled += count;
        offset += count;
        if (filled !== recordLength) continue;
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: lanDownloadNonce(record++) },
          download.key,
          buffer.subarray(0, recordLength),
        );
        await write(new Uint8Array(plaintext));
        received += plaintext.byteLength;
        onActivity?.(ciphertextBytes, received);
        filled = 0;
      }
    }
    if (received !== size || filled !== 0) throw new Error("接收到的文件大小不一致");
  } finally {
    reader.releaseLock();
  }
}
