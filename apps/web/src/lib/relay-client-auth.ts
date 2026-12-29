import {
  compareRelayControlProtocol,
  type RelayProtocolIssue,
} from "@/lib/relay-protocol-admission";
import {
  forgetBrowserIdentity,
  getOrCreateBrowserIdentity,
  readBrowserIdentity,
  registerBrowserIdentity,
  type BrowserIdentity,
} from "./browser-identity";
import { describeCurrentClientDevice, formatClientDeviceLabel } from "./client-device";
import { deviceJson, deviceRequest, DeviceApiError } from "./device-api";
import {
  signClientChallenge,
  type BrowserAuth,
  type ClientAuthResponse,
  type ClientChallenge,
  type ClientSessionRequest,
  type DeviceSession,
  type RelayHealthResponse,
} from "./device-auth";

export async function checkRelayClientPreflight(
  relayUrl: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<BrowserAuth | RelayProtocolIssue> {
  const health = await deviceJson<RelayHealthResponse>(relayUrl, "/health", { signal });
  if (health.controlProtocolVersion === undefined) return "service_outdated";
  if (
    typeof health.controlProtocolVersion !== "number" ||
    !Number.isSafeInteger(health.controlProtocolVersion) ||
    health.controlProtocolVersion <= 0
  ) {
    return "protocol_mismatch";
  }
  const protocolIssue = compareRelayControlProtocol(health.controlProtocolVersion);
  if (protocolIssue) return protocolIssue;

  const tokenRequired = health.auth?.clientTokenRequired === true;
  const openDevelopment =
    !tokenRequired && health.auth?.deviceAuthRequired === false
      ? { openDevelopment: true as const }
      : {};
  const unsupported: BrowserAuth = {
    authMode: "unsupported",
    required: tokenRequired || health.auth?.deviceAuthRequired === true,
  };

  try {
    const response = await deviceRequest(relayUrl, "/api/auth/client", { signal });
    // An open development Relay returns 204 until this browser enrolls.
    const client = response.status === 204 ? null : ((await response.json()) as ClientAuthResponse);
    if (client?.authenticated && client.authMode === "device" && client.deviceId) {
      return {
        authMode: "device",
        deviceId: client.deviceId,
        networkId: health.networkId,
        canApprovePairing: client.canApprovePairing === true,
        ...openDevelopment,
      };
    }
  } catch (error) {
    if (!(error instanceof DeviceApiError && error.status === 401)) throw error;
  }

  if (!globalThis.crypto?.subtle) return unsupported;
  let identity: BrowserIdentity | null;
  try {
    identity =
      tokenRequired && !token
        ? await readBrowserIdentity(signal)
        : await getOrCreateBrowserIdentity(signal);
  } catch {
    if (signal?.aborted) throw signal.reason;
    return unsupported;
  }
  if (!identity || (tokenRequired && !token && !identity.deviceId)) {
    return { authMode: "login", issue: "missing_client_token" };
  }

  const challenge = await deviceJson<ClientChallenge>(relayUrl, "/api/auth/client/challenge", {
    body: {},
    signal,
  });
  if (
    !challenge.networkId ||
    !challenge.nonce ||
    !challenge.challengeId ||
    (health.networkId && challenge.networkId !== health.networkId)
  ) {
    throw new Error("Invalid Relay challenge");
  }

  let signature: string;
  try {
    signature = await signClientChallenge(challenge, identity, identity.ed25519PrivateKey);
  } catch {
    return unsupported;
  }
  const device = describeCurrentClientDevice();
  let session: DeviceSession;
  try {
    session = await deviceJson<DeviceSession>(relayUrl, "/api/auth/client/session", {
      signal,
      body: {
        challengeId: challenge.challengeId,
        ed25519PublicKey: identity.ed25519PublicKey,
        x25519PublicKey: identity.x25519PublicKey,
        signature,
        deviceName: formatClientDeviceLabel(device),
        platform: device.osName,
        ...(tokenRequired && token ? { legacyClientToken: token } : {}),
      } satisfies ClientSessionRequest,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (!(error instanceof DeviceApiError)) throw error;
    if (error.status === 403 && error.code === "device_revoked") {
      await forgetBrowserIdentity({ ed25519PublicKey: identity.ed25519PublicKey });
      return { authMode: "login", revoked: true, issue: "missing_client_token" };
    }
    if (error.status === 401) {
      return { authMode: "login", issue: token ? "invalid_client_token" : "missing_client_token" };
    }
    throw error;
  }
  if (
    session.authMode !== "device" ||
    !session.deviceId ||
    session.networkId !== challenge.networkId
  ) {
    throw new Error("Invalid Relay device session");
  }
  if (signal?.aborted) throw signal.reason;
  await registerBrowserIdentity(identity, session.deviceId, session.networkId, signal);
  return {
    authMode: "device",
    deviceId: session.deviceId,
    networkId: session.networkId,
    canApprovePairing: true,
    ...openDevelopment,
  };
}
