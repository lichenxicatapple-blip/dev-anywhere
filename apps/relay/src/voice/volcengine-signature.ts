import { createHash, createHmac } from "node:crypto";
const REGION = "cn-beijing";
const CONTENT_TYPE = "application/json; charset=utf-8";
const SIGNED_HEADERS = "content-type;host;x-content-sha256;x-date";

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function hmac(key: string | Buffer, text: string) {
  return createHmac("sha256", key).update(text).digest();
}

export function signedHeaders(
  { host, query, service }: { host: string; query: string; service: string },
  ak: string,
  sk: string,
  body: string,
  now: Date,
) {
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const stamp = date.slice(0, 8);
  const hash = sha256(body);
  const canonical = [
    "POST",
    "/",
    query,
    `content-type:${CONTENT_TYPE}`,
    `host:${host}`,
    `x-content-sha256:${hash}`,
    `x-date:${date}`,
    "",
    SIGNED_HEADERS,
    hash,
  ].join("\n");
  const scope = `${stamp}/${REGION}/${service}/request`;
  const toSign = ["HMAC-SHA256", date, scope, sha256(canonical)].join("\n");
  // Volcengine starts the derivation with the unprefixed secret.
  const dateKey = hmac(sk, stamp);
  const signingKey = hmac(hmac(hmac(dateKey, REGION), service), "request");
  const signature = hmac(signingKey, toSign).toString("hex");
  return {
    Host: host,
    "Content-Type": CONTENT_TYPE,
    "X-Date": date,
    "X-Content-Sha256": hash,
    Authorization: `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
  };
}
