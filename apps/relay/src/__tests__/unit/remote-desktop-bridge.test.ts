import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { RelayRegistry } from "#src/registry.js";
import { RemoteDesktopBridge } from "#src/remote-desktop-bridge.js";
import {
  RelayControlSchema,
  type RelayControlMessage,
  type RemoteDesktopAction,
} from "@dev-anywhere/shared";

function socket() {
  const messages: RelayControlMessage[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send: (s: string) => messages.push(RelayControlSchema.parse(JSON.parse(s))),
    terminate: vi.fn(),
  } as unknown as WebSocket;
  return { ws, messages };
}

function fixture(versions = [1], clientVersions?: number[]) {
  const registry = new RelayRegistry();
  const bridge = new RemoteDesktopBridge(registry, "test-token");
  const proxy = socket();
  registry.registerProxy("p", proxy.ws, "0.19.5");
  bridge.register("p", proxy.ws, "connection", versions);
  const client = (id: string) => {
    const { ws, messages } = socket();
    const bindingId = registry.bindClientById(id, "p", ws);
    if (!bindingId) throw new Error("missing test binding");
    const scope = { proxyId: "p", bindingId };
    function request(action: RemoteDesktopAction, requestId: string) {
      bridge.fromClient(
        id,
        ws,
        {
          type: "remote_desktop_request",
          requestId,
          scope,
          action,
          remoteDesktopVersions: clientVersions,
        },
        true,
      );
    }
    const login = (v2: boolean | 3 | 4 | 5 = false, preciseScroll = false) => {
      request({ kind: "auth", username: "demo", password: "only-here", quality: "auto" }, "auth");
      const sent = proxy.messages.at(-1);
      if (sent?.type !== "remote_desktop_command") throw Error("missing command");
      return () =>
        bridge.fromProxy(proxy.ws, {
          type: "remote_desktop_result",
          requestId: sent.requestId,
          scope,
          clientId: id,
          result: {
            kind: "authorized",
            leaseId: "lease" + id,
            controller: true,
            grantEpoch: 1,
            utf8: false,
            resumable: !!v2,
            ...(typeof v2 === "number" ? { desktopVersion: v2 } : {}),
            ...(preciseScroll ? { preciseScroll: true as const } : {}),
            ...(v2
              ? { display: { displayGeneration: 1, locked: false, unicodeInput: "ready" as const } }
              : {}),
          },
        });
    };
    const confirm = (index = -1) => {
      const last = proxy.messages.at(index);
      if (last?.type !== "remote_desktop_command") throw new Error("missing command");
      bridge.fromProxy(proxy.ws, {
        type: "remote_desktop_result",
        requestId: last.requestId,
        clientId: id,
        scope,
        result: { kind: "ok" },
      });
    };
    return { ws, messages, request, login, confirm, scope };
  };
  return { registry, bridge, proxy, client };
}
describe("desktop binding cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([
    [[1, 2], undefined, false],
    [[1, 2], [1, 2, 3], true],
    [[1, 2, 3], [1, 2], true],
    [[1], [1, 2], false],
    [[1, 2], [1, 2], true],
  ] as [number[], number[] | undefined, boolean][])(
    "selects desktop versions per binding (%j / %j)",
    (versions, web, v2) => {
      const f = fixture(versions, web),
        a = f.client("a");
      a.login(v2)();
      const first = f.proxy.messages[0]!;
      if (v2) expect(first).toMatchObject({ desktopVersion: 2 });
      else expect(first).not.toHaveProperty("desktopVersion");
      a.request(
        {
          kind: "clipboard_sync",
          leaseId: "leasea",
          displayGeneration: 1,
          grantEpoch: 1,
          enabled: true,
          syncId: 1,
        },
        "sync",
      );
      expect(f.proxy.messages).toHaveLength(v2 ? 2 : 1);
      f.bridge.dispose();
    },
  );
  it.each([[1], [2]])("blocks v3-only commands to a v%s proxy", (max) => {
    const f = fixture(max === 1 ? [1] : [1, 2], [1, 2, 3]);
    const a = f.client("a");
    a.login(max === 2)();
    a.request(
      {
        kind: "select_display",
        leaseId: "leasea",
        displayId: "all",
        grantEpoch: 1,
        displayGeneration: 1,
      },
      "display",
    );
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "protocol" } });
    a.request({ kind: "quality", leaseId: "leasea", quality: "balanced" }, "q");
    a.request({ kind: "background", leaseId: "leasea", revision: 1 }, "bg");
    expect(f.proxy.messages).toHaveLength(1);
    expect(a.messages.slice(-2)).toMatchObject([
      { result: { code: "protocol" } },
      { result: { code: "protocol" } },
    ]);
    f.bridge.dispose();
  });
  it("routes displays only to the matching v3 binding and rejects stale, hidden and locked selection", () => {
    for (const version of [2, 3]) {
      const f = fixture([1, 2, 3], [version]);
      const a = f.client("a");
      a.login(version === 3 ? 3 : true)();
      const leaseId = "leasea";
      const update = (displayGeneration: number) =>
        f.bridge.fromProxy(f.proxy.ws, {
          type: "remote_desktop_event",
          scope: a.scope,
          leaseId,
          event: { kind: "displays", displayGeneration, activeDisplayId: "all", displays: [] },
        });
      const before = a.messages.length;
      update(2);
      update(1);
      expect(a.messages).toHaveLength(before + (version === 3 ? 1 : 0));
      if (version === 3) {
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
        expect(f.proxy.messages.at(-1)).toMatchObject({ action, desktopVersion: 3 });
        a.confirm();
        a.request({ kind: "background", leaseId, revision: 1 }, "bg");
        a.confirm();
        a.request(action, "hidden");
        expect(a.messages.at(-1)).toMatchObject({ result: { code: "forbidden" } });
        const b = f.client("b");
        b.login(3)();
        f.bridge.fromProxy(f.proxy.ws, {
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
      }
      f.bridge.dispose();
    }
  });
  it("requires an explicit v3 grant and retires offers only for the current held revision", () => {
    const f = fixture([1, 2, 3], [1, 2, 3]);
    const bad = f.client("old");
    bad.login(true)();
    expect(bad.messages.at(-1)).toMatchObject({ result: { code: "protocol" } });
    const a = f.client("a");
    a.login(3)();
    expect(a.messages.at(-1)).toMatchObject({ result: { desktopVersion: 3 } });
    const leaseId = "leasea";
    a.request({ kind: "quality", leaseId, quality: "balanced" }, "q");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      desktopVersion: 3,
      action: { quality: "balanced" },
    });
    a.confirm();
    a.request({ kind: "background", leaseId, revision: 2 }, "b");
    a.confirm();
    const held = (revision: number) =>
      f.bridge.fromProxy(f.proxy.ws, {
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
    const f = fixture([1, 2], [1, 2]),
      a = f.client("a"),
      b = f.client("b");
    a.login(true)();
    const scope = { bindingId: f.registry.getClientBinding("a")!.bindingId, proxyId: "p" };
    const emit = (syncId: number) =>
      f.bridge.fromProxy(f.proxy.ws, {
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
    f.bridge.fromProxy(f.proxy.ws, {
      type: "remote_desktop_event",
      scope,
      leaseId: "leasea",
      event: { kind: "display", locked: true, displayGeneration: 2, unicodeInput: "unavailable" },
    });
    emit(2);
    expect(
      a.messages.filter(
        (m) => m.type === "remote_desktop_event" && m.event.kind === "clipboard_text",
      ),
    ).toHaveLength(1);
    expect(b.messages).toHaveLength(0);
    f.bridge.dispose();
  });
  it("requires confirmed clipboard opt-in, and ignores pending activation after a disable or display change", () => {
    const f = fixture([1, 2], [1, 2]);
    const a = f.client("a");
    a.login(true)();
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
    expect(f.proxy.messages.at(-1)).toMatchObject({ action: paste });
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
    f.bridge.fromProxy(f.proxy.ws, {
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

  it("allows only a current, unlocked v2 controller to request access and scopes state updates", () => {
    for (const v2 of [false, true]) {
      const f = fixture([1, 2], v2 ? [1, 2] : [1]);
      const a = f.client("a");
      a.login(v2)();
      const req = {
        kind: "request_unicode_access",
        leaseId: "leasea",
        displayGeneration: 1,
        grantEpoch: 1,
      } as const;
      a.request(req, "permission");
      expect(f.proxy.messages).toHaveLength(v2 ? 2 : 1);
      const emit = (displayGeneration: number) =>
        f.bridge.fromProxy(f.proxy.ws, {
          type: "remote_desktop_event",
          scope: a.scope,
          leaseId: "leasea",
          event: { kind: "unicode_input", displayGeneration, unicodeInput: "ready" },
        });
      const before = a.messages.length;
      emit(2);
      emit(1);
      expect(a.messages.length - before).toBe(v2 ? 1 : 0);
      a.request({ ...req, grantEpoch: 2 }, "bad");
      if (v2) {
        a.request({ kind: "pause", leaseId: req.leaseId }, "pause");
        a.request(req, "paused");
        expect(a.messages.at(-1)).toMatchObject({
          requestId: "paused",
          result: { code: "forbidden" },
        });
        const count = a.messages.length;
        emit(1);
        expect(a.messages).toHaveLength(count);
      }
      expect(f.proxy.messages).toHaveLength(v2 ? 3 : 1);
      f.bridge.dispose();
    }
  });

  it("rejects a replayed opt-in and seals a timed-out clipboard grant", () => {
    const f = fixture([1, 2], [1, 2]),
      a = f.client("a");
    a.login(true)();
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
    f.bridge.fromProxy(f.proxy.ws, {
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
    const f = fixture([1, 2], [1, 2]);
    const a = f.client("a");
    a.login(true)();
    const leaseId = "leasea";
    const begin = (kind: "pause" | "resume" | "claim") => {
      a.request({ kind, leaseId }, kind);
      const call = f.proxy.messages.at(-1);
      if (call?.type !== "remote_desktop_command") throw Error("no command");
      return () =>
        f.bridge.fromProxy(f.proxy.ws, {
          type: "remote_desktop_result",
          requestId: call.requestId,
          scope: call.scope,
          clientId: "a",
          result:
            kind === "pause"
              ? { kind: "ok" }
              : {
                  kind: "authorized",
                  controller: true,
                  grantEpoch: 3,
                  leaseId,
                  utf8: true,
                  resumable: true,
                  display: { displayGeneration: 2, locked: false, unicodeInput: "ready" as const },
                },
        });
    };
    const old = begin("pause");
    begin("resume")();
    old();
    a.request({ kind: "relay", leaseId, displayGeneration: 1 }, "stale");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    a.request({ kind: "relay", leaseId, displayGeneration: 2 }, "new");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    const claim = begin("claim");
    begin("pause")();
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
    a.request({ kind: "relay", leaseId: "leasea" }, "attempt");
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
    a.request({ kind: "relay", leaseId: "leasea" }, "offer");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    const old = f.registry.getClientBinding("a")!.bindingId;
    const again = f.client("a");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      type: "remote_desktop_revoke",
      scope: { bindingId: old },
    });
    f.bridge.fromProxy(f.proxy.ws, {
      type: "remote_desktop_event",
      scope: { proxyId: "p", bindingId: old },
      leaseId: "leasea",
      event: { kind: "closed", code: "locked" },
    });
    expect(again.messages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    f.bridge.dispose();
  });
  it.each([
    [1, 5, false],
    [5, 2, false],
    [3, 5, false],
    [5, 4, false],
    [4, 5, false],
    [5, 5, false],
    [5, 5, true],
  ] as const)(
    "checks the v%s proxy and v%s browser intersection and native scroll grant (%s)",
    (proxy, web, precise) => {
      const versions = [1, 2, 3, 4, 5];
      const f = fixture(versions.slice(0, proxy), versions.slice(0, web));
      const c = f.client("a");
      const version = Math.min(proxy, web);
      c.login(version === 1 ? false : version === 2 ? true : (version as 3 | 4 | 5), precise)();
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
      if (precise) {
        expect(f.proxy.messages.at(-1)).toMatchObject({ desktopVersion: 5, action });
        c.confirm();
        c.request({ ...action, displayGeneration: 2 }, "stale");
        expect(c.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
      } else {
        expect(f.proxy.messages).toHaveLength(1);
        expect(c.messages.at(-1)).toMatchObject({ result: { code: "protocol" } });
      }
      if (version >= 4) {
        const fallback = {
          ...action,
          inputSeq: 2,
          input: { kind: "pointer", x: 0, y: 1, buttons: 0, wheel: -24 },
        } as const;
        c.request(fallback, "ticks");
        expect(f.proxy.messages.at(-1)).toMatchObject({
          desktopVersion: version,
          action: fallback,
        });
      }
      f.bridge.dispose();
    },
  );
  it("does not forward an unexpected native grant to a v4 client", () => {
    const f = fixture([4, 5], [4]);
    const c = f.client("a");
    c.login(5, true)();
    expect(c.messages.at(-1)).toMatchObject({ result: { code: "protocol" } });
    expect(f.proxy.messages.at(-1)).toMatchObject({ type: "remote_desktop_revoke" });
    f.bridge.dispose();
  });
  it("gates multi-step and horizontal wheel inputs to v4 while keeping v3/v4 displays and held routing", () => {
    const f3 = fixture([1, 2, 3], [1, 2, 3, 4]);
    const c3 = f3.client("a");
    c3.login(3)();
    const base = {
      kind: "input" as const,
      leaseId: "leasea",
      displayGeneration: 1,
      grantEpoch: 1,
    };
    c3.request(
      { ...base, inputSeq: 1, input: { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 4 } },
      "w3-multi",
    );
    c3.request(
      { ...base, inputSeq: 2, input: { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheelX: -2 } },
      "w3-x",
    );
    expect(c3.messages.slice(-2)).toMatchObject([
      { result: { code: "protocol" } },
      { result: { code: "protocol" } },
    ]);
    f3.bridge.dispose();

    const f4 = fixture([1, 2, 3, 4], [1, 2, 3, 4]);
    const c4 = f4.client("b");
    c4.login(4)();
    expect(c4.messages.at(-1)).toMatchObject({ result: { desktopVersion: 4 } });
    const bBase = {
      kind: "input" as const,
      leaseId: "leaseb",
      displayGeneration: 1,
      grantEpoch: 1,
    };
    c4.request(
      {
        ...bBase,
        inputSeq: 1,
        input: { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 6, wheelX: -3 },
      },
      "w4",
    );
    expect(f4.proxy.messages.at(-1)).toMatchObject({
      desktopVersion: 4,
      action: { input: { wheel: 6, wheelX: -3 } },
    });
    c4.confirm();
    const before = c4.messages.length;
    f4.bridge.fromProxy(f4.proxy.ws, {
      type: "remote_desktop_event",
      scope: c4.scope,
      leaseId: "leaseb",
      event: { kind: "displays", displayGeneration: 1, activeDisplayId: "all", displays: [] },
    });
    expect(c4.messages).toHaveLength(before + 1);
    c4.request({ kind: "background", leaseId: "leaseb", revision: 1 }, "bg");
    c4.confirm();
    f4.bridge.fromProxy(f4.proxy.ws, {
      type: "remote_desktop_event",
      scope: c4.scope,
      leaseId: "leaseb",
      event: { kind: "held", revision: 1 },
    });
    expect(c4.messages.at(-1)).toMatchObject({ event: { kind: "held", revision: 1 } });
    f4.bridge.dispose();
  });
});
