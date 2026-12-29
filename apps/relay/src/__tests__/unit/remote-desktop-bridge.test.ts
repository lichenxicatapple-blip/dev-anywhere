import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { RelayRegistry } from "#src/registry.js";
import { RemoteDesktopBridge } from "#src/remote-desktop-bridge.js";
import {
  RelayControlSchema,
  desktopRoute,
  type ControlMessage,
  type DesktopRoute,
  type PreviewScope,
  type RelayControlMessage,
  type RemoteDesktopAction,
} from "@dev-anywhere/shared";

function socket() {
  const messages: (RelayControlMessage | (DesktopRoute & { scope: PreviewScope }))[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    // Stand in for the sealed frame with the routing header alone. The integration
    // suite exercises real binary ciphertext over WebSocket and HTTP.
    send: (s: string | Buffer) =>
      messages.push(
        typeof s === "string" ? RelayControlSchema.parse(JSON.parse(s)) : JSON.parse(s.toString()),
      ),
    terminate: vi.fn(),
  } as unknown as WebSocket;
  return { ws, messages };
}

const display = {
  displayGeneration: 1,
  locked: false,
  unicodeInput: "ready" as const,
  displays: [],
  activeDisplayId: "all",
};
function fixture(versions = [6], clientVersions: number[] | null = [6]) {
  const registry = new RelayRegistry();
  const bridge = new RemoteDesktopBridge(registry);
  const proxy = socket();
  registry.registerProxy("p", proxy.ws, "0.19.5");
  bridge.register("p", proxy.ws, "connection", versions);
  function fromProxy(msg: ControlMessage<"remote_desktop_result" | "remote_desktop_event">) {
    const route = desktopRoute(msg);
    const frame = Buffer.from(JSON.stringify({ ...route, scope: msg.scope }));
    if (route.type === "event") bridge.fromProxy(proxy.ws, { ...route, scope: msg.scope }, frame);
    else if (route.type === "result" && msg.type === "remote_desktop_result")
      bridge.fromProxy(proxy.ws, { ...route, scope: msg.scope, clientId: msg.clientId }, frame);
    else throw Error("missing desktop reply");
  }
  const client = (id: string) => {
    const { ws, messages } = socket();
    const bindingId = registry.bindClientById(id, "p", ws);
    if (!bindingId) throw new Error("missing test binding");
    const scope = { proxyId: "p", bindingId };
    function request(action: RemoteDesktopAction, requestId: string) {
      const route = desktopRoute({
        type: "remote_desktop_request",
        requestId,
        scope,
        action,
        remoteDesktopVersions: clientVersions ?? undefined,
      });
      if (route.type !== "request") throw new Error("missing request");
      const metadata = { ...route, scope };
      bridge.fromClient(id, ws, metadata, true, Buffer.from(JSON.stringify(metadata)));
    }
    const login = (preciseScroll = false) => {
      request(
        {
          kind: "auth",
          method: "system_password",
          username: "demo",
          password: "only-here",
          quality: "auto",
        },
        "auth",
      );
      const sent = proxy.messages.at(-1);
      if (sent?.type !== "request") throw Error("missing command");
      return () =>
        fromProxy({
          type: "remote_desktop_result",
          requestId: sent.requestId,
          scope,
          clientId: id,
          result: {
            kind: "authorized",
            platform: "darwin",
            leaseId: "lease" + id,
            controller: true,
            grantEpoch: 1,
            utf8: false,
            resumable: true,
            desktopVersion: 6,
            ...(preciseScroll ? { preciseScroll: true as const } : {}),
            display,
          },
        });
    };
    const confirm = (index = -1) => {
      const last = proxy.messages.at(index);
      if (last?.type !== "request") throw new Error("missing command");
      fromProxy({
        type: "remote_desktop_result",
        requestId: last.requestId,
        clientId: id,
        scope,
        result: { kind: "ok" },
      });
    };
    return { ws, messages, request, login, confirm, scope };
  };
  return { registry, bridge, proxy, client, fromProxy };
}
describe("desktop binding cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([
    [[1, 2, 3, 4], [6]],
    [[6], [1, 2, 3, 4]],
    [[6], null],
    [[], [6]],
    [[5], [5]],
    [[6], [5]],
    [[5], [6]],
  ] as [number[], number[] | null][])(
    "refuses unsupported registrations before forwarding (%j / %j)",
    (proxy, web) => {
      const f = fixture(proxy, web);
      const client = f.client("a");
      client.request({ kind: "probe" }, "probe");
      client.request(
        {
          kind: "auth",
          method: "system_password",
          username: "dev",
          password: "fixture",
          quality: "auto",
        },
        "auth",
      );
      expect(client.messages).toMatchObject([
        { result: { code: "unsupported" } },
        { result: { code: "unsupported" } },
      ]);
      expect(f.proxy.messages).toHaveLength(0);
      f.bridge.dispose();
    },
  );
  it("negotiates desktop 6 with no access to credentials or display details", () => {
    const f = fixture([1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6]);
    const a = f.client("a");
    a.login()();
    expect(f.proxy.messages[0]).toMatchObject({ action: { kind: "auth" } });
    expect(JSON.stringify(f.proxy.messages[0])).not.toContain("only-here");
    expect(a.messages[0]).toMatchObject({
      result: { kind: "authorized", display: { displayGeneration: 1, locked: false } },
    });
    expect(JSON.stringify(a.messages[0])).not.toContain("displays");
    f.bridge.dispose();
  });
  it("routes only the current display and rejects stale, hidden and locked selection", () => {
    const f = fixture();
    const a = f.client("a");
    a.login()();
    const leaseId = "leasea";
    const update = (displayGeneration: number) =>
      f.fromProxy({
        type: "remote_desktop_event",
        scope: a.scope,
        leaseId,
        event: { kind: "displays", displayGeneration, activeDisplayId: "all", displays: [] },
      });
    const before = a.messages.length;
    update(2);
    update(1);
    expect(a.messages).toHaveLength(before + 1);
    const action = {
      kind: "select_display",
      leaseId,
      displayId: "all",
      displayGeneration: 1,
      grantEpoch: 1,
    } as const;
    a.request({ ...action, grantEpoch: 2 }, "old");
    a.request({ ...action, displayGeneration: 2 }, "future");
    expect(f.proxy.messages).toHaveLength(1);
    a.request(action, "select");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      action: { kind: "select_display", leaseId, displayGeneration: 1, grantEpoch: 1 },
    });
    expect(f.proxy.messages.at(-1)).not.toHaveProperty("action.displayId");
    a.confirm();
    a.request({ kind: "background", leaseId, revision: 1 }, "bg");
    a.confirm();
    a.request(action, "hidden");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
    const b = f.client("b");
    b.login()();
    f.fromProxy({
      type: "remote_desktop_event",
      scope: b.scope,
      leaseId: "leaseb",
      event: {
        kind: "display",
        displayGeneration: 2,
        locked: true,
        unicodeInput: "unavailable",
      },
    });
    b.request({ ...action, leaseId: "leaseb", displayGeneration: 2 }, "locked");
    expect(b.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
    f.bridge.dispose();
  });
  it("retires offers only for the current held revision", () => {
    const f = fixture();
    const a = f.client("a");
    a.login()();
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "authorized" } });
    const leaseId = "leasea";
    a.request({ kind: "quality", leaseId, quality: "balanced" }, "q");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      action: { kind: "quality", leaseId },
    });
    a.confirm();
    a.request({ kind: "background", leaseId, revision: 2 }, "b");
    a.confirm();
    const held = (revision: number) =>
      f.fromProxy({
        type: "remote_desktop_event",
        scope: a.scope,
        leaseId,
        event: { kind: "held", revision },
      });
    held(1);
    a.request({ kind: "relay", leaseId, displayGeneration: 1 }, "r");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    a.request(
      {
        kind: "input",
        leaseId,
        displayGeneration: 1,
        inputSeq: 1,
        grantEpoch: 1,
        input: { kind: "release" },
      },
      "i",
    );
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
    held(2);
    a.request({ kind: "relay", leaseId, displayGeneration: 1 }, "r2");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    a.request({ kind: "foreground", leaseId, revision: 1 }, "f");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    f.bridge.dispose();
  });
  it("routes clipboard changes only to the current controller for this display and opt-in", () => {
    const f = fixture(),
      a = f.client("a"),
      b = f.client("b");
    a.login()();
    const scope = { bindingId: f.registry.getClientBinding("a")!.bindingId, proxyId: "p" };
    const emit = (syncId: number) =>
      f.fromProxy({
        type: "remote_desktop_event",
        scope,
        leaseId: "leasea",
        event: {
          kind: "clipboard_text",
          text: "fixture",
          displayGeneration: 1,
          syncId,
          grantEpoch: 1,
        },
      });
    emit(1);
    a.request(
      {
        kind: "clipboard_sync",
        leaseId: "leasea",
        displayGeneration: 1,
        grantEpoch: 1,
        enabled: true,
        syncId: 2,
      },
      "sync",
    );
    emit(2);
    a.confirm();
    emit(1);
    emit(2);
    f.fromProxy({
      type: "remote_desktop_event",
      scope,
      leaseId: "leasea",
      event: { kind: "display", locked: true, displayGeneration: 2, unicodeInput: "unavailable" },
    });
    emit(2);
    expect(
      a.messages.filter((m) => m.type === "event" && m.event.kind === "clipboard_text"),
    ).toHaveLength(1);
    expect(b.messages).toHaveLength(0);
    f.bridge.dispose();
  });
  it("requires confirmed clipboard opt-in, and ignores pending activation after a disable or display change", () => {
    const f = fixture();
    const a = f.client("a");
    a.login()();
    const ids = { leaseId: "leasea", displayGeneration: 1, grantEpoch: 1 };
    const sync = { kind: "clipboard_sync", ...ids, enabled: true, syncId: 1 } as const;
    const paste = {
      kind: "input",
      ...ids,
      inputSeq: 1,
      input: { kind: "text", clipboard: true, text: "sample", syncId: 1 },
    } as const;
    a.request(sync, "enable");
    a.request(paste, "before");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
    a.confirm();
    a.request(paste, "accepted");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      action: { kind: "input", clipboardSyncId: 1, ...ids },
    });
    expect(f.proxy.messages.at(-1)).not.toHaveProperty("action.input");
    a.request({ ...sync, syncId: 2 }, "pending");
    a.request({ ...sync, syncId: 3, enabled: false }, "off");
    a.confirm(-2);
    expect(a.messages.at(-1)).toMatchObject({ requestId: "pending", result: { code: "expired" } });
    a.request({ ...sync, syncId: 4 }, "on");
    a.confirm();
    a.request(paste, "wrong-id");
    expect(a.messages.at(-1)).toMatchObject({
      requestId: "wrong-id",
      result: { code: "forbidden" },
    });
    a.request({ ...sync, syncId: 5 }, "pending-lock");
    f.fromProxy({
      type: "remote_desktop_event",
      leaseId: ids.leaseId,
      scope: a.scope,
      event: { kind: "display", displayGeneration: 2, locked: true, unicodeInput: "unavailable" },
    });
    a.confirm();
    expect(a.messages.at(-1)).toMatchObject({
      requestId: "pending-lock",
      result: { code: "expired" },
    });
    f.bridge.dispose();
  });

  it("allows only a current, unlocked controller to request access and scopes state updates", () => {
    const f = fixture();
    const a = f.client("a");
    a.login()();
    const req = {
      kind: "request_unicode_access",
      leaseId: "leasea",
      displayGeneration: 1,
      grantEpoch: 1,
    } as const;
    a.request(req, "permission");
    expect(f.proxy.messages).toHaveLength(2);
    const emit = (displayGeneration: number) =>
      f.fromProxy({
        type: "remote_desktop_event",
        scope: a.scope,
        leaseId: "leasea",
        event: { kind: "unicode_input", displayGeneration, unicodeInput: "ready" },
      });
    const before = a.messages.length;
    emit(2);
    emit(1);
    expect(a.messages.length - before).toBe(1);
    a.request({ ...req, grantEpoch: 2 }, "bad");
    a.request({ kind: "background", leaseId: req.leaseId, immediate: true, revision: 1 }, "pause");
    a.request(req, "paused");
    expect(a.messages.at(-1)).toMatchObject({
      requestId: "paused",
      result: { code: "forbidden" },
    });
    const count = a.messages.length;
    emit(1);
    expect(a.messages).toHaveLength(count);
    expect(f.proxy.messages).toHaveLength(3);
    f.bridge.dispose();
  });

  it("rejects a replayed opt-in and seals a timed-out clipboard grant", () => {
    const f = fixture(),
      a = f.client("a");
    a.login()();
    const sync = {
      kind: "clipboard_sync",
      leaseId: "leasea",
      displayGeneration: 1,
      grantEpoch: 1,
      enabled: true,
      syncId: 1,
    } as const;
    a.request(sync, "first");
    vi.advanceTimersByTime(6000);
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "timeout" } });
    a.request(sync, "replayed");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
    const last = a.messages.length;
    f.fromProxy({
      type: "remote_desktop_event",
      scope: { bindingId: f.registry.getClientBinding("a")!.bindingId, proxyId: "p" },
      leaseId: "leasea",
      event: {
        kind: "clipboard_text",
        displayGeneration: 1,
        grantEpoch: 1,
        syncId: 1,
        text: "ignored",
      },
    });
    expect(a.messages).toHaveLength(last);
    f.bridge.dispose();
  });
  it("does not let a delayed pause detach a resumed display or let a stale grant resume a paused one", () => {
    const f = fixture();
    const a = f.client("a");
    a.login()();
    const leaseId = "leasea";
    let revision = 0;
    const begin = (kind: "background" | "foreground" | "claim") => {
      a.request(
        kind === "claim"
          ? { kind, leaseId }
          : {
              kind,
              leaseId,
              revision: ++revision,
              ...(kind === "background" ? { immediate: true as const } : {}),
            },
        kind,
      );
      const call = f.proxy.messages.at(-1);
      if (call?.type !== "request") throw Error("no command");
      return () =>
        f.fromProxy({
          type: "remote_desktop_result",
          requestId: call.requestId,
          scope: call.scope,
          clientId: "a",
          result:
            kind === "background"
              ? { kind: "ok" }
              : {
                  kind: "authorized",
                  platform: "darwin",
                  controller: true,
                  grantEpoch: 3,
                  leaseId,
                  utf8: true,
                  resumable: true,
                  desktopVersion: 6,
                  display: { ...display, displayGeneration: 2 },
                },
        });
    };
    const old = begin("background");
    begin("foreground")();
    old();
    a.request({ kind: "relay", leaseId, displayGeneration: 1 }, "stale");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    a.request({ kind: "relay", leaseId, displayGeneration: 2 }, "new");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    const claim = begin("claim");
    begin("background")();
    claim();
    a.request({ kind: "relay", leaseId, displayGeneration: 2 }, "paused");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    f.bridge.dispose();
  });
  it("revokes only this unfinished authentication and rejects late success", () => {
    const f = fixture(),
      a = f.client("a"),
      b = f.client("b");
    const late = a.login();
    b.request({ kind: "cancel_auth" }, "other");
    expect(f.proxy.messages).toHaveLength(1);
    a.request({ kind: "cancel_auth" }, "cancel");
    expect(f.proxy.messages.at(-1)).toMatchObject({ type: "remote_desktop_revoke", clientId: "a" });
    late();
    expect(a.messages).toMatchObject([
      { requestId: "auth", result: { kind: "error", code: "disconnected" } },
      { requestId: "cancel", result: { kind: "ok" } },
    ]);
    a.request({ kind: "relay", leaseId: "leasea", displayGeneration: 1 }, "attempt");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    f.bridge.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires an unacknowledged proof once, including when a new binding arrives late", async () => {
    const f = fixture(),
      a = f.client("a");
    const late = a.login();
    await vi.advanceTimersByTimeAsync(20001);
    expect(f.proxy.messages.at(-1)).toMatchObject({ type: "remote_desktop_revoke", clientId: "a" });
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "timeout" } });
    const rebound = f.client("a");
    late();
    expect(rebound.messages).toHaveLength(0);
    expect(f.proxy.messages.filter((m) => m.type === "remote_desktop_revoke")).toHaveLength(1);
    f.bridge.dispose();
  });
  it("cancels an issued media offer on rebind and does not forward obsolete events", () => {
    const f = fixture(),
      a = f.client("a");
    a.login()();
    a.request({ kind: "relay", leaseId: "leasea", displayGeneration: 1 }, "offer");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    const old = f.registry.getClientBinding("a")!.bindingId;
    const again = f.client("a");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      type: "remote_desktop_revoke",
      scope: { bindingId: old },
    });
    f.fromProxy({
      type: "remote_desktop_event",
      scope: { proxyId: "p", bindingId: old },
      leaseId: "leasea",
      event: { kind: "closed", code: "locked" },
    });
    expect(again.messages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    f.bridge.dispose();
  });
  it.each([false, true])(
    "checks input generation without seeing scroll type or native capability (%s)",
    (precise) => {
      const f = fixture();
      const c = f.client("a");
      c.login(precise)();
      expect(c.messages.at(-1)).toMatchObject({ result: { kind: "authorized" } });
      const action = {
        kind: "input",
        leaseId: "leasea",
        grantEpoch: 1,
        inputSeq: 1,
        displayGeneration: 1,
        input: { kind: "scroll", x: 0, y: 1, buttons: 2, dx: -1, dy: 480 },
      } as const;
      c.request(action, "scroll");
      const shell = { kind: "input", leaseId: "leasea", grantEpoch: 1, displayGeneration: 1 };
      expect(f.proxy.messages.at(-1)).toMatchObject({ action: shell });
      expect(f.proxy.messages.at(-1)).not.toHaveProperty("action.input");
      c.confirm();
      c.request({ ...action, displayGeneration: 2 }, "stale");
      expect(c.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
      const fallback = {
        ...action,
        inputSeq: 2,
        input: { kind: "pointer", x: 0, y: 1, buttons: 0, wheel: -24, wheelX: 2 },
      } as const;
      c.request(fallback, "ticks");
      expect(f.proxy.messages.at(-1)).toMatchObject({
        action: shell,
      });
      f.bridge.dispose();
    },
  );
  it.each([{ preciseScroll: true as const }, { platform: "win32" as const }])(
    "keeps native capabilities encrypted while renewing a lease %j",
    (change) => {
      const f = fixture();
      const c = f.client("a");
      c.login()();
      c.request({ kind: "claim", leaseId: "leasea" }, "claim");
      const call = f.proxy.messages.at(-1);
      if (call?.type !== "request") throw Error("no command");
      f.fromProxy({
        type: "remote_desktop_result",
        requestId: call.requestId,
        clientId: "a",
        scope: c.scope,
        result: {
          kind: "authorized",
          platform: "darwin",
          leaseId: "leasea",
          grantEpoch: 2,
          controller: true,
          utf8: true,
          resumable: true,
          desktopVersion: 6,
          display,
          ...change,
        },
      });
      expect(c.messages.at(-1)).toMatchObject({ result: { kind: "authorized", grantEpoch: 2 } });
      expect(c.messages.at(-1)).not.toHaveProperty("result.platform");
      expect(c.messages.at(-1)).not.toHaveProperty("result.preciseScroll");
      f.bridge.dispose();
    },
  );
});
