import { beforeEach, describe, it, expect } from "vitest";
import { selectRemoteDesktopSession, useRemoteDesktopStore } from "./remote-desktop-store";
const state = useRemoteDesktopStore.getState;
const session = (id = "a") => selectRemoteDesktopSession(state(), id);
describe("remote desktop display state", () => {
  beforeEach(() => {
    useRemoteDesktopStore.setState({ byProxyId: {} });
  });
  it("waits for the probe and keeps the selected input mode across visits", () => {
    state().open("a");
    expect(session()).toMatchObject({
      status: "connecting",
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
    expect(session()?.status).toBe("connecting");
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
    expect(session("b")?.status).toBe("connecting");
    state().disconnect("b");
    expect(session("b")).toBeNull();
  });
});
