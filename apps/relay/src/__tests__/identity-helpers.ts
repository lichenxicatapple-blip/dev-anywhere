import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  clientSessionText,
  pairClaimText,
  pairGrantText,
  pairRequestText,
  proxyTicketText,
} from "@dev-anywhere/shared";

export function keys() {
  const signing = generateKeyPairSync("ed25519");
  const encryption = generateKeyPairSync("x25519");
  return {
    ed25519PublicKey: signing.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
    x25519PublicKey: encryption.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
    sign: (text: string) => sign(null, Buffer.from(text), signing.privateKey).toString("base64url"),
  };
}

export function post(
  origin: string,
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
) {
  return fetch(origin + "/api" + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", origin, ...headers },
    body: JSON.stringify(body),
  });
}

export async function read<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const code =
      typeof body?.error === "string" && /^[a-z_]{1,64}$/u.test(body.error)
        ? body.error
        : "unexpected_response";
    throw new Error(`${response.url} ${response.status} ${code}`);
  }
  return (await response.json()) as T;
}

interface Challenge {
  challengeId: string;
  networkId: string;
  nonce: string;
  expiresAt: number;
}

export async function browser(origin: string, token?: string, key = keys(), secure = false) {
  const challenge = await read<Challenge>(await post(origin, "/auth/client/challenge"));
  const response = await post(
    origin,
    "/auth/client/session",
    {
      challengeId: challenge.challengeId,
      ed25519PublicKey: key.ed25519PublicKey,
      x25519PublicKey: key.x25519PublicKey,
      signature: key.sign(clientSessionText({ ...key, ...challenge })),
      deviceName: "Browser",
      platform: "TestKit",
      legacyClientToken: token,
    },
    secure ? { origin: origin.replace("http:", "https:"), "x-forwarded-proto": "https" } : {},
  );
  const body = await read<{ deviceId: string; authEpoch: number; networkId: string }>(response);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  return { ...body, cookie, key };
}

export async function beginPair(origin: string, proxyId: string, key = keys()) {
  const input = {
    ed25519PublicKey: key.ed25519PublicKey,
    x25519PublicKey: key.x25519PublicKey,
    requestedProxyId: proxyId,
    deviceName: "工作站",
    osName: "Linux",
  };
  const init = await read<{
    pairId: string;
    networkId: string;
    serverNonce: string;
    expiresAt: number;
    pollToken: string;
  }>(await post(origin, "/pair/init", input));
  const path = "/pair/requests/" + init.pairId;
  const headers = { authorization: "Bearer " + init.pollToken };
  const text = pairRequestText({ ...input, ...init });
  const requestHash = createHash("sha256").update(text).digest("base64url");
  const commit = { requestHash, deviceSignature: key.sign(text) };
  const claim = (time = Date.now()) =>
    post(
      origin,
      path + "/claim",
      {
        claimTimestamp: time,
        claimSignature: key.sign(pairClaimText(init.pairId, time)),
      },
      headers,
    );
  const grant = (approver: Awaited<ReturnType<typeof browser>>, approvedAt = Date.now()) => ({
    approvedAt,
    grantSignature: approver.key.sign(
      pairGrantText({
        ...init,
        ...input,
        requestHash,
        approverDeviceId: approver.deviceId,
        approvedAt,
      }),
    ),
  });
  return { key, init, input, path, headers, commit, grant, claim };
}

export async function pairProxy(
  origin: string,
  approver: Awaited<ReturnType<typeof browser>>,
  proxyId: string,
  key = keys(),
) {
  const pair = await beginPair(origin, proxyId, key);
  await read(await post(origin, pair.path + "/commit", pair.commit, pair.headers));
  await read(
    await post(origin, pair.path + "/approve", pair.grant(approver), { cookie: approver.cookie }),
  );
  const device = await read<{ deviceId: string; proxyId: string; authEpoch: number }>(
    await pair.claim(),
  );
  return {
    ...device,
    key,
    pair,
    ticket: (connectionId?: string) => ticket(origin, device.deviceId, key, connectionId),
  };
}

export async function ticket(
  origin: string,
  deviceId: string,
  key: ReturnType<typeof keys>,
  streamConnectionId?: string,
) {
  const challenge = await read<Challenge>(
    await post(origin, "/auth/proxy/challenge", { deviceId, streamConnectionId }),
  );
  const { ticket } = await read<{ ticket: string }>(
    await post(origin, "/auth/proxy/ticket", {
      deviceId,
      challengeId: challenge.challengeId,
      signature: key.sign(proxyTicketText({ ...challenge, deviceId })),
    }),
  );
  return ticket;
}
