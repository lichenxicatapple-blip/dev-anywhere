import { beforeEach, describe, it, expect } from "vitest";
import { selectRemoteDesktopSession, useRemoteDesktopStore } from "./remote-desktop-store";
const state = useRemoteDesktopStore.getState;
const session = (id = "a") => selectRemoteDesktopSession(state(), id);
describe("remote desktop display state", () => {
  beforeEach(() => {
    useRemoteDesktopStore.setState({ byProxyId: {} });
  });
  it("waits for the probe and never fabricates a user or live metrics", () => {
    state().open("a");
    expect(session()).toMatchObject({
      status: "connecting",
      username: "",
      fps: 0,
      bitrateKbps: 0,
      controlMode: "view_only",
      touchMode: "trackpad",
    });
    state().update("a", { username: "test", touchMode: "direct", status: "paused" });
    state().open("a");
    expect(session()).toMatchObject({ username: "test", touchMode: "direct", status: "paused" });
  });
  it("drops the old binding, ignores late updates, and removes the sidebar entry on disconnect", () => {
    state().open("a");
    state().open("b");
    state().update("a", { status: "streaming" });
    state().disconnect("a");
    expect(session()).toBeNull();
    expect(session("b")?.status).toBe("connecting");
    state().disconnect("b");
    expect(session("b")).toBeNull();
  });
});
