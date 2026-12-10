export const LAN_DOWNLOAD_RECORD_BYTES = 256 * 1024;
export const LAN_DOWNLOAD_TAG_BYTES = 16;

export function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))) {
    return false;
  }
  const [first, second, third, fourth] = parts.map(Number);
  if (Math.max(first, second, third, fourth) > 255) return false;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254)
  );
}

export function lanDownloadCiphertextLength(size: number): number {
  return size + Math.ceil(size / LAN_DOWNLOAD_RECORD_BYTES) * LAN_DOWNLOAD_TAG_BYTES;
}

export function lanDownloadNonce(record: number): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(record));
  return nonce;
}
