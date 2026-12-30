import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyActiveSessionLayoutChange as apply,
  normalizeActiveSessionLayout,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
} from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { submitSessionLayoutChange as submit } from "./session-layout";

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/components/toast", () => ({ toast: { error } }));

const scope = { proxyId: "proxy", bindingId: "binding-1" };
const original = normalizeActiveSessionLayout(undefined, ["a", "b"]);
const create = {
  kind: "create_group",
  sessionId: "a",
  withSessionId: "b",
  groupId: "g",
  name: "初始",
} as const;
const rename = { kind: "rename_group", groupId: "g", name: "新名称" } as const;
const created = apply(original, create)!;
const renamed = apply(created, rename)!;
const state = useSessionStore.getState;

function pending() {
  let resolve!: (result: {
    success: boolean;
    revision: number;
    layout: ActiveSessionLayout;
    error?: string;
  }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Parameters<typeof resolve>[0]>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { resolve, reject, promise };
}

function setup() {
  const first = pending();
  const second = pending();
  const relay = {
    getPreviewScope: vi.fn(() => scope),
    updateSessionLayout: vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise),
    sendControl: vi.fn(),
  };
  const send = (change: ActiveSessionLayoutChange) => submit(relay, change);
  return { first, second, relay, send };
}

beforeEach(() => {
  error.mockClear();
  useAppStore.setState({
    selectedProxyId: scope.proxyId,
    connected: true,
    proxyOnline: true,
    proxySwitchTarget: null,
  });
  useSessionStore.setState(useSessionStore.getInitialState(), true);
  useSessionStore.setState({
    sessionListLoaded: true,
    layoutRevision: 10,
    layoutBindingId: scope.bindingId,
    sessionLayout: original,
  });
});

describe("optimistic session layout edits", () => {
  it("blocks new edits while switching but finishes an already queued chain on its own binding", async () => {
    const { first, second, relay, send } = setup();
    send(create);
    send(rename);
    useAppStore.getState().setProxySwitchTarget({ proxyId: "other", name: "other" });
    send(rename);
    expect(error).toHaveBeenCalledOnce();
    expect(state().pendingLayoutChanges).toEqual([create, rename]);
    first.resolve({ success: true, layout: created, revision: 11 });
    await first.promise;
    expect(relay.updateSessionLayout).toHaveBeenLastCalledWith(scope, rename);
    second.resolve({ success: true, layout: renamed, revision: 12 });
    await second.promise;
    expect(state()).toMatchObject({
      pendingLayoutChanges: [],
      sessionLayout: renamed,
      layoutRevision: 12,
    });
  });

  it("serializes dependent operations without letting a delayed ack undo a newer broadcast", async () => {
    const { first, second, relay, send } = setup();
    send(create);
    send(rename);
    expect(state().pendingLayoutChanges).toEqual([create, rename]);
    expect(relay.updateSessionLayout).toHaveBeenCalledTimes(1);
    first.resolve({ success: true, layout: created, revision: 11 });
    await first.promise;
    expect(state().pendingLayoutChanges).toEqual([rename]);
    expect(relay.updateSessionLayout).toHaveBeenLastCalledWith(scope, rename);
    const remote = apply(renamed, {
      kind: "move_session",
      sessionId: "a",
      destination: { kind: "pinned", side: "before" },
    })!;
    useSessionStore.setState({ layoutRevision: 13, sessionLayout: remote });
    second.resolve({ success: true, layout: renamed, revision: 12 });
    await second.promise;
    expect(state()).toMatchObject({
      pendingLayoutChanges: [],
      sessionLayout: remote,
      layoutRevision: 13,
    });
  });

  it("reconciles authoritative rejections without reissuing the rejected edit", async () => {
    const { first, relay, send } = setup();
    send(create);
    first.resolve({ success: false, layout: original, revision: 10, error: "磁盘只读" });
    await first.promise;
    expect(error).toHaveBeenCalledWith("磁盘只读");
    expect(state()).toMatchObject({ sessionLayout: original, pendingLayoutChanges: [] });
    expect(relay.updateSessionLayout).toHaveBeenCalledOnce();
  });

  it("re-queries the list on a lost result and discards dependent local edits", async () => {
    const { first, relay, send } = setup();
    send(create);
    send(rename);
    first.reject(new Error("timeout"));
    await first.promise.catch(() => undefined);
    expect(state().pendingLayoutChanges).toEqual([]);
    expect(relay.updateSessionLayout).toHaveBeenCalledOnce();
    expect(relay.sendControl).toHaveBeenCalledWith({ type: "session_list_request" });
  });

  it("discards late replies and never sends waiting changes to a replacement binding", async () => {
    const { first, relay, send } = setup();
    send(create);
    send(rename);
    relay.getPreviewScope.mockReturnValue({ ...scope, bindingId: "binding-2" });
    first.resolve({ success: true, layout: created, revision: 11 });
    await first.promise;
    expect(state()).toMatchObject({ sessionLayout: original, pendingLayoutChanges: [] });
    send(create);
    expect(relay.updateSessionLayout).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("请先连接开发机");
  });
});
