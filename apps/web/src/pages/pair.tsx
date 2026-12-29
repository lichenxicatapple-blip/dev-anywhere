import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import {
  BrowserLogin,
  DeviceAuthCard,
  DEVICE_AUTH_UNAVAILABLE,
} from "@/components/shell/device-auth-card";
import { Button } from "@/components/ui/button";
import { logoutRelayClient, reconnectRelayClient } from "@/hooks/use-relay-setup";
import { readBrowserIdentity } from "@/lib/browser-identity";
import { DeviceApiError, deviceRequest } from "@/lib/device-api";
import { sasCode, signPairGrant, verifyPairRequest, type PairRequest } from "@/lib/device-auth";
import { readDeviceResource } from "@/services/device-session";
import { useAppStore } from "@/stores/app-store";

const INVALID = "配对请求校验失败。";
const EXPIRED = "配对请求已过期。";
const DENIED = "已拒绝配对。";
const PROCESSED = "配对请求已处理。";

type PairState =
  | { kind: "loading" }
  | { kind: "ready"; request: PairRequest; code: string }
  | { kind: "status"; message: string; action?: "retry" | "login" | "return" };

const LOGIN_AGAIN: PairState = {
  kind: "status",
  message: "此浏览器的设备凭据已失效。",
  action: "login",
};

function requestError(error: unknown): PairState {
  if (error instanceof DeviceApiError) {
    if (error.code === "proxy_id_conflict") {
      return { kind: "status", message: "开发机 ID 已被占用，请更换 ID 后重新配对。" };
    }
    if (error.code === "pair_not_committed") {
      return { kind: "status", message: "开发机尚未提交配对请求。", action: "retry" };
    }
    if (error.code === "invalid_grant_signature") {
      return { kind: "status", message: "审批签名校验失败。" };
    }
    if (error.code === "pair_denied") return { kind: "status", message: DENIED };
    if (error.status === 410 || error.code === "pair_expired") {
      return { kind: "status", message: EXPIRED };
    }
    if (error.status === 409) return { kind: "status", message: PROCESSED };
    if (error.status === 404) return { kind: "status", message: "配对请求不存在。" };
    if (error.status === 401) return { kind: "status", message: "登录已过期。", action: "retry" };
    if (error.status === 403) return { kind: "status", message: "此浏览器没有审批权限。" };
    if (error.status === 400) return { kind: "status", message: INVALID };
  }
  return { kind: "status", message: "暂时无法处理配对请求。", action: "retry" };
}

export function PairPage() {
  const { pairId = "" } = useParams();
  return (
    <DeviceAuthCard>
      <PairLink key={pairId} pairId={pairId} />
    </DeviceAuthCard>
  );
}

function PairLink({ pairId }: { pairId: string }) {
  const [params, setParams] = useSearchParams();
  const [savedHash, setSavedHash] = useState("");
  const auth = useAppStore((state) => state.relayAuth);
  const issue = useAppStore((state) => state.relayConnectionIssue);
  const hashes = params.getAll("h");
  const expectedHash = hashes.length === 0 ? savedHash : hashes.length === 1 ? hashes[0] : "";

  // Keep the link secret only for the lifetime of this route, including login.
  // Never persist it in history.state, where a refresh could replay the approval.
  useLayoutEffect(() => {
    if (!params.has("h")) return;
    setSavedHash(expectedHash);
    const clean = new URLSearchParams(params);
    clean.delete("h");
    setParams(clean, { replace: true });
  }, [expectedHash, params, setParams]);

  if (!/^[\w-]{43}$/.test(expectedHash) || !pairId) return <Status message={INVALID} />;
  if (!auth) return <Status message={issue ? "暂时无法连接 Relay。" : "正在连接…"} />;
  if (auth.authMode !== "device") return <BrowserLogin auth={auth} />;
  if (!auth.canApprovePairing) return <Status message="此浏览器没有审批权限。" />;
  if (!globalThis.crypto?.subtle) return <Status message={DEVICE_AUTH_UNAVAILABLE} />;
  return (
    <PairApproval
      key={`${auth.deviceId}:${expectedHash}`}
      pairId={pairId}
      expectedHash={expectedHash}
      deviceId={auth.deviceId}
      networkId={auth.networkId}
    />
  );
}

function Status({ message }: { message: string }) {
  return (
    <p role="status" className="text-center text-sm leading-6">
      {message}
    </p>
  );
}

function PairApproval({
  pairId,
  expectedHash,
  deviceId,
  networkId,
}: {
  pairId: string;
  expectedHash: string;
  deviceId: string;
  networkId?: string;
}) {
  const relayUrl = useAppStore((state) => state.relayUrl);
  const path = `/api/pair/requests/${encodeURIComponent(pairId)}`;
  const [state, setState] = useState<PairState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    async function load(): Promise<PairState> {
      const request = await readDeviceResource<PairRequest>(path, signal);
      if (!(await verifyPairRequest(request, pairId, expectedHash, networkId))) {
        return { kind: "status", message: INVALID };
      }
      if (request.status === "denied") return { kind: "status", message: DENIED };
      if (request.status === "expired") return { kind: "status", message: EXPIRED };
      if (request.status !== "pending_approval") return { kind: "status", message: PROCESSED };
      if (request.expiresAt <= Date.now()) return { kind: "status", message: EXPIRED };
      const identity = await readBrowserIdentity(signal).catch(() => undefined);
      if (identity === undefined) return { kind: "status", message: DEVICE_AUTH_UNAVAILABLE };
      if (identity?.deviceId !== deviceId || identity.networkId !== request.networkId) {
        return LOGIN_AGAIN;
      }
      return { kind: "ready", request, code: await sasCode(expectedHash) };
    }
    void load()
      .catch(requestError)
      .then((next) => {
        if (!signal.aborted) setState(next);
      });
    return () => controller.abort();
  }, [relayUrl, path, pairId, expectedHash, networkId, deviceId, attempt]);

  useEffect(() => {
    if (state.kind !== "ready" || submitting) return;
    const expiry = setTimeout(
      () => setState({ kind: "status", message: EXPIRED }),
      Math.max(0, state.request.expiresAt - Date.now()),
    );
    return () => clearTimeout(expiry);
  }, [state, submitting]);

  async function decide(action: "approve" | "deny") {
    const signal = active.current?.signal;
    if (submitting || state.kind !== "ready" || !signal || signal.aborted) return;
    const { request } = state;
    setSubmitting(true);
    try {
      let body = {};
      if (action === "approve") {
        // Another tab may have logged out or enrolled a different key since the GET.
        const identity = await readBrowserIdentity(signal);
        if (identity?.deviceId !== deviceId || identity.networkId !== request.networkId) {
          setState(LOGIN_AGAIN);
          return;
        }
        body = await signPairGrant(request, deviceId, identity.ed25519PrivateKey);
      }
      if (request.expiresAt <= Date.now()) {
        setState({ kind: "status", message: EXPIRED });
        return;
      }
      await deviceRequest(relayUrl, `${path}/${action}`, { body, signal });
      setState({
        kind: "status",
        message: action === "approve" ? "已批准配对。" : DENIED,
        action: "return",
      });
    } catch (error) {
      if (!signal.aborted) setState(requestError(error));
    } finally {
      setSubmitting(false);
    }
  }

  async function retry(reset: boolean) {
    setState({ kind: "loading" });
    try {
      if (reset) await logoutRelayClient();
      else await reconnectRelayClient();
      setAttempt((value) => value + 1);
    } catch (error) {
      setState(requestError(error));
    }
  }

  if (state.kind === "loading") return <Status message="正在校验配对请求…" />;
  if (state.kind === "status") {
    return (
      <div className="space-y-3 text-center">
        <Status message={state.message} />
        {state.action === "return" ? (
          <Button variant="link" asChild>
            <Link to="/sessions" replace>
              返回会话
            </Link>
          </Button>
        ) : state.action ? (
          <Button variant="outline" onClick={() => void retry(state.action === "login")}>
            {state.action === "login" ? "重新登录" : "重试"}
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="text-center">
      <h1 className="text-lg font-semibold [overflow-wrap:anywhere]">
        <bdi>{state.request.deviceName}</bdi>
      </h1>
      <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
        <bdi>{state.request.osName}</bdi>
      </p>
      <div className="my-8">
        <p className="text-sm text-muted-foreground">核对码</p>
        <p dir="ltr" className="mt-2 font-mono text-4xl font-semibold tracking-wider">
          {state.code}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Button
          className="h-11"
          variant="outline"
          disabled={submitting}
          onClick={() => void decide("deny")}
        >
          拒绝
        </Button>
        <Button className="h-11" disabled={submitting} onClick={() => void decide("approve")}>
          批准
        </Button>
      </div>
    </div>
  );
}
