import { describe, it, expect, vi, afterEach } from "vitest";
import { DesktopClipboard } from "./remote-desktop-clipboard";

describe("clipboard lifetime", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("retains only the last valid value after denied writes and handles an unchanged local paste", async () => {
    const notify = vi.fn();
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const board = new DesktopClipboard(4, notify);
    expect(writeText).not.toHaveBeenCalled();
    expect(board.pasteRemote("old")).toBe(false);
    board.receive("first");
    board.receive("new");
    board.receive("invalid\0");
    board.receive("🙂".repeat(4097));
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith(true));
    expect(writeText.mock.calls).toEqual([["first"], ["new"]]);
    expect(board.pasteRemote("old")).toBe(true);
    writeText.mockResolvedValueOnce(undefined);
    const userGesture = board.copy();
    expect(writeText).toHaveBeenLastCalledWith("new");
    await userGesture;
    expect(notify).toHaveBeenLastCalledWith(false);
    board.receive("third");
    expect(board.pasteRemote("changed")).toBe(false);
    await board.copy();
    expect(writeText).toHaveBeenCalledTimes(4);
    expect(notify).toHaveBeenLastCalledWith(false);
  });
  it("does not invoke a queued write, show a prompt or retain a value after revoke", async () => {
    let finish!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const notify = vi.fn();
    const board = new DesktopClipboard(1, notify);
    board.receive("in flight");
    board.receive("queued");
    board.dispose();
    finish();
    await board.copy();
    board.receive("late");
    expect(writeText).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalledWith(true);
    expect(JSON.stringify(board)).not.toMatch(/in flight|queued|late"/);
  });
});
