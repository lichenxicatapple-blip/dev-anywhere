import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { selectRemoteDesktopSession, useRemoteDesktopStore } from "./remote-desktop-store";

const state = useRemoteDesktopStore.getState;
const session = (id = "a") => selectRemoteDesktopSession(state(), id);
const key = STORAGE_KEYS.desktopPreferences;
const defaults = { quality: "auto", scaleMode: "fit", touchMode: "trackpad" } as const;
const preferred = { quality: "hd", scaleMode: "actual", touchMode: "direct" } as const;

function clearPreferences() {
  localStorage.removeItem(key("a"));
  localStorage.removeItem(key("b"));
}

describe("remote desktop display state", () => {
  beforeEach(() => {
    clearPreferences();
    useRemoteDesktopStore.setState({ byProxyId: {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearPreferences();
  });
  it("remembers only the three preferences independently per machine after disconnect and reload", () => {
    state().open("a");
    state().update("a", {
      ...preferred,
      status: "streaming",
      username: "demo",
      clipboardSync: true,
      controlMode: "controlling",
      authError: "expired",
    });
    expect(JSON.parse(localStorage.getItem(key("a"))!)).toEqual(preferred);
    state().open("b");
    expect(session("b")).toMatchObject(defaults);
    state().update("b", { quality: "balanced" });
    state().disconnect("a");
    expect(session()).toBeNull();
    state().open("a");
    expect(session()).toMatchObject({ ...preferred, username: "", clipboardSync: false });
    useRemoteDesktopStore.setState({ byProxyId: {} });
    state().open("a");
    state().open("b");
    expect(session()).toMatchObject(preferred);
    expect(session("b")).toMatchObject({ ...defaults, quality: "balanced" });
  });
  it("writes only on preference changes and removes the entry on the last reset", () => {
    state().open("a");
    state().update("a", { touchMode: "direct" });
    expect(JSON.parse(localStorage.getItem(key("a"))!)).toEqual({
      ...defaults,
      touchMode: "direct",
    });
    state().update("a", { scaleMode: "actual" });
    state().update("a", { touchMode: "trackpad" });
    expect(JSON.parse(localStorage.getItem(key("a"))!)).toEqual({
      ...defaults,
      scaleMode: "actual",
    });
    state().update("a", { scaleMode: "fit" });
    expect(localStorage.getItem(key("a"))).toBeNull();
  });
  it.each(["{", "null", "[]", "true", '{"quality":1,"scaleMode":"wide","touchMode":false}'])(
    "falls back to defaults for invalid saved preferences %s",
    (raw) => {
      localStorage.setItem(key("a"), raw);
      state().open("a");
      expect(session()).toMatchObject(defaults);
    },
  );
  it("validates fields independently and never hydrates session or clipboard state", () => {
    localStorage.setItem(
      key("a"),
      JSON.stringify({
        quality: "smooth",
        scaleMode: ["actual"],
        username: "old",
        status: "streaming",
        clipboardSync: true,
      }),
    );
    state().open("a");
    expect(session()).toMatchObject({
      ...defaults,
      quality: "smooth",
      username: "",
      status: "probing",
      clipboardSync: false,
    });
  });
  it("retains in-memory preferences on return to auth when the browser refuses writes", () => {
    const setItem = vi.fn(() => {
      throw new Error("quota exceeded");
    });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem, removeItem: vi.fn() });
    state().open("a");
    state().update("a", { username: "demo", ...preferred });
    state().update("a", { status: "paused", quality: "hd" });
    state().returnToAuth("a", "expired");
    expect(setItem).toHaveBeenCalledOnce();
    expect(session()).toMatchObject({
      ...preferred,
      status: "auth",
      username: "demo",
      authError: "expired",
    });
  });
  it("waits for the probe and keeps the selected input mode across visits", () => {
    state().open("a");
    expect(session()).toMatchObject({
      status: "probing",
      username: "",
      controlMode: "view_only",
      touchMode: "trackpad",
    });
    state().update("a", { username: "test", touchMode: "direct", status: "paused" });
    state().open("a");
    expect(session()).toMatchObject({ username: "test", touchMode: "direct", status: "paused" });
  });
  it("reopens an idle record only on explicit entry", () => {
    state().open("a");
    state().update("a", { status: "idle" });
    state().returnToAuth("a");
    expect(session()).toBeNull();
    state().open("a");
    expect(session()?.status).toBe("probing");
  });
  it("retains each developer machine's entry until its own explicit disconnect", () => {
    state().open("a");
    state().update("a", { status: "streaming", username: "demo", touchMode: "direct" });
    state().returnToAuth("a", "expired");
    state().open("b");
    expect(session()).toMatchObject({
      status: "auth",
      authError: "expired",
      username: "demo",
      touchMode: "direct",
    });
    state().disconnect("a");
    state().update("a", { status: "streaming" });
    state().returnToAuth("a");
    expect(session()).toBeNull();
    expect(session("b")?.status).toBe("probing");
    state().disconnect("b");
    expect(session("b")).toBeNull();
  });
  it("preserves probe-reported setup_required across background resets while returning manual setup guide visits to auth", () => {
    state().open("a");
    state().update("a", {
      status: "setup_required",
      setupReason: "setup_required",
      platform: "darwin",
      username: "chenxi",
    });
    state().returnToAuth("a");
    expect(session("a")).toMatchObject({
      status: "setup_required",
      setupReason: "setup_required",
      platform: "darwin",
      username: "chenxi",
    });

    state().update("a", { status: "setup_required", setupReason: null });
    state().returnToAuth("a");
    expect(session("a")).toMatchObject({
      status: "auth",
      setupReason: null,
      platform: "darwin",
      username: "chenxi",
    });
  });
});
