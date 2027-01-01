import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  uploadClipboardImage,
  uploadFile,
  sendEnvelope,
  sendControl,
  toastError,
  toastWarning,
  toastLoading,
  toastDismiss,
} = vi.hoisted(() => ({
  uploadClipboardImage: vi.fn(),
  uploadFile: vi.fn(),
  sendEnvelope: vi.fn(),
  sendControl: vi.fn(() => true),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastLoading: vi.fn(() => "loading-id"),
  toastDismiss: vi.fn(),
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    uploadClipboardImage,
    uploadFile,
    sendEnvelope,
    sendControl,
  },
  wsManagerRef: null,
}));

vi.mock("@/components/toast", () => ({
  toast: { error: toastError, warning: toastWarning, loading: toastLoading, dismiss: toastDismiss },
}));

import { useCommandStore } from "@/stores/command-store";
import { useAppStore } from "@/stores/app-store";
import { InputBar } from "./input-bar";
import { EMPTY_SLICE, useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function dispatchImagePaste(target: HTMLElement, file: File): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [file],
    },
  });
  fireEvent(target, event);
  return event;
}

describe("InputBar clipboard image paste", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    uploadClipboardImage.mockReset();
    uploadClipboardImage.mockResolvedValue({
      success: true,
      path: ".dev-anywhere/clipboard/s1/shot.png",
    });
    sendEnvelope.mockReset();
    toastError.mockReset();
    toastLoading.mockReset();
    toastLoading.mockReturnValue("loading-id");
    toastDismiss.mockReset();
    uploadFile.mockReset();
    uploadFile.mockResolvedValue({
      sessionId: "s1",
      success: true,
      path: ".dev-anywhere/uploads/s1/notes.txt",
    });
    useChatStore.setState({
      bySessionId: {
        s1: { ...EMPTY_SLICE, inputDraft: "inspect " },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
  });

  it("shows pasted images as previews while preserving the agent file token on send", async () => {
    const { getByLabelText, getByRole, queryByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

    const event = dispatchImagePaste(textarea, file);

    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(uploadClipboardImage).toHaveBeenCalledWith(
        "s1",
        file,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    await waitFor(() => {
      expect(getByRole("img", { name: "shot.png" })).toBeTruthy();
    });
    expect(textarea.value).toBe("inspect ");
    expect(textarea.value).not.toContain(".dev-anywhere");

    fireEvent.click(getByLabelText("发送"));

    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: expect.objectContaining({
          text: "inspect @.dev-anywhere/clipboard/s1/shot.png",
        }),
      }),
    );
    expect(queryByLabelText("已上传附件")).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("marks the JSON textarea as plain command input instead of predictive text", () => {
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;

    expect(textarea.getAttribute("autocomplete")).toBe("off");
    expect(textarea.getAttribute("autocorrect")).toBe("off");
    expect(textarea.getAttribute("autocapitalize")).toBe("none");
    expect(textarea.getAttribute("spellcheck")).toBe("false");
  });

  // 上传 loading toast 在传输期间给用户存在反馈, 成功后立即消失避免持续打扰。
  it("shows a loading toast during paste upload and dismisses it on success", async () => {
    const upload = deferred<{ success: boolean; path: string }>();
    uploadClipboardImage.mockReturnValueOnce(upload.promise);
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

    dispatchImagePaste(textarea, file);
    await waitFor(() => expect(toastLoading).toHaveBeenCalledTimes(1));
    expect(toastDismiss).not.toHaveBeenCalled();

    upload.resolve({ success: true, path: ".dev-anywhere/clipboard/s1/shot.png" });
    await waitFor(() => expect(toastDismiss).toHaveBeenCalledWith("loading-id"));
    expect(toastError).not.toHaveBeenCalled();
  });

  it("replaces the loading toast with an error message when upload fails", async () => {
    uploadClipboardImage.mockRejectedValueOnce(new Error("network broken"));
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

    dispatchImagePaste(textarea, file);

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("已上传 0/1 个文件", {
        id: "loading-id",
        description: "shot.png：network broken",
      }),
    );
    expect(toastDismiss).not.toHaveBeenCalled();
  });

  it("keeps the latest visible draft intact after slow image uploads", async () => {
    const upload = deferred<{ success: boolean; path: string }>();
    uploadClipboardImage.mockReturnValueOnce(upload.promise);
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

    dispatchImagePaste(textarea, file);
    fireEvent.change(textarea, { target: { value: "inspect this screenshot " } });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    upload.resolve({ success: true, path: ".dev-anywhere/clipboard/s1/shot.png" });

    await waitFor(() => {
      expect(useChatStore.getState().bySessionId.s1?.draftAttachments).toEqual([
        expect.objectContaining({
          kind: "image",
          path: ".dev-anywhere/clipboard/s1/shot.png",
        }),
      ]);
    });
    expect(textarea.value).toBe("inspect this screenshot ");
  });

  it("keeps slow image uploads scoped to the original session after switching sessions", async () => {
    const upload = deferred<{ success: boolean; path: string }>();
    uploadClipboardImage.mockReturnValueOnce(upload.promise);
    useChatStore.setState({
      bySessionId: {
        s1: { ...EMPTY_SLICE, inputDraft: "inspect " },
        s2: { ...EMPTY_SLICE, inputDraft: "new session " },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
        {
          sessionId: "s2",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
    const { getByLabelText, rerender } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

    dispatchImagePaste(textarea, file);
    rerender(<InputBar sessionId="s2" />);
    const switchedTextarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    expect(switchedTextarea.value).toBe("new session ");
    upload.resolve({ success: true, path: ".dev-anywhere/clipboard/s1/shot.png" });

    await waitFor(() => {
      expect(useChatStore.getState().bySessionId.s1?.draftAttachments).toEqual([
        expect.objectContaining({
          path: ".dev-anywhere/clipboard/s1/shot.png",
        }),
      ]);
    });
    expect(useChatStore.getState().bySessionId.s1?.inputDraft).toBe("inspect ");
    expect(useChatStore.getState().bySessionId.s2?.inputDraft).toBe("new session ");
    expect(switchedTextarea.value).toBe("new session ");
  });
});

describe("InputBar attach file picker", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    sendEnvelope.mockReset();
    uploadFile.mockReset();
    uploadFile.mockResolvedValue({
      sessionId: "s1",
      success: true,
      path: ".dev-anywhere/uploads/s1/notes.txt",
    });
    toastError.mockReset();
    toastLoading.mockReset();
    toastLoading.mockReturnValue("loading-id");
    toastDismiss.mockReset();
    useChatStore.setState({
      bySessionId: { s1: { ...EMPTY_SLICE, inputDraft: "see " } },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
  });

  it("uploads picked files into a removable file card and sends the original path token", async () => {
    const { container, getByLabelText, getByText, queryByLabelText } = render(
      <InputBar sessionId="s1" />,
    );
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    const input = container.querySelector(
      'input[data-slot="input-attach-file-input"]',
    ) as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file] });
    fireEvent.change(input);

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
    expect(uploadFile).toHaveBeenCalledWith(
      "s1",
      file,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await waitFor(() => expect(getByText("notes.txt")).toBeTruthy());
    expect(useChatStore.getState().bySessionId.s1?.inputDraft).toBe("see ");
    expect(textarea.value).toBe("see ");
    expect(toastDismiss).toHaveBeenCalledWith("loading-id");
    expect(toastError).not.toHaveBeenCalled();

    fireEvent.click(getByLabelText("发送"));
    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          text: "see @.dev-anywhere/uploads/s1/notes.txt",
        }),
      }),
    );
    expect(queryByLabelText("已上传附件")).toBeNull();
  });

  it.each(["idle", "working"] as const)(
    "waits for the complete batch before sending or queueing while %s",
    async (state) => {
      useSessionStore.setState({
        sessions: [{ ...useSessionStore.getState().sessions[0]!, state }],
      });
      const slow = deferred<{ success: boolean; path: string }>();
      uploadFile
        .mockResolvedValueOnce({ success: true, path: "/uploads/first.txt" })
        .mockReturnValueOnce(slow.promise);
      const { container, getByLabelText, getByText } = render(<InputBar sessionId="s1" />);
      const input = container.querySelector('input[data-slot="input-attach-file-input"]')!;
      const files = [new File(["one"], "first.txt"), new File(["two"], "second.txt")];
      fireEvent.change(input, { target: { files } });

      await waitFor(() => expect(getByText("first.txt")).toBeTruthy());
      if (state === "idle") {
        expect(getByLabelText("发送")).toBeDisabled();
      } else {
        expect(getByLabelText("停止响应")).toBeEnabled();
      }
      fireEvent.change(getByLabelText("输入聊天消息"), { target: { value: "both files" } });
      fireEvent.submit(container.querySelector("form")!);
      expect(sendEnvelope).not.toHaveBeenCalled();
      expect(useChatStore.getState().bySessionId.s1?.messages).toHaveLength(0);

      slow.resolve({ success: true, path: "/uploads/second.txt" });
      const submitLabel = state === "idle" ? "发送" : "排队发送";
      await waitFor(() => expect(getByLabelText(submitLabel)).toBeEnabled());
      fireEvent.click(getByLabelText(submitLabel));
      const expectedText = "both files @/uploads/first.txt @/uploads/second.txt";
      if (state === "idle") {
        expect(sendEnvelope).toHaveBeenCalledWith(
          expect.objectContaining({ payload: expect.objectContaining({ text: expectedText }) }),
        );
      } else {
        expect(sendEnvelope).not.toHaveBeenCalled();
        expect(useChatStore.getState().bySessionId.s1?.messages).toEqual([
          expect.objectContaining({ text: expectedText, deliveryStatus: "queued" }),
        ]);
      }
    },
  );

  it("keeps successful dropped attachments in order when a middle file fails", async () => {
    uploadFile
      .mockResolvedValueOnce({ success: true, path: "/uploads/first.txt" })
      .mockRejectedValueOnce(new Error("磁盘满"))
      .mockResolvedValueOnce({ success: true, path: "/uploads/last.txt" });
    const { container, getByLabelText } = render(<InputBar sessionId="s1" />);
    const files = ["first.txt", "broken.txt", "last.txt"].map((name) => new File([name], name));
    fireEvent.drop(container.querySelector("form")!, { dataTransfer: { files } });

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(getByLabelText("发送")).toBeEnabled());
    expect(
      useChatStore.getState().bySessionId.s1?.draftAttachments.map((a) => a.file.name),
    ).toEqual(["first.txt", "last.txt"]);
    expect(toastError).toHaveBeenCalledWith("已上传 2/3 个文件", {
      id: "loading-id",
      description: "broken.txt：磁盘满",
    });
    fireEvent.click(getByLabelText("发送"));
    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ text: "see @/uploads/first.txt @/uploads/last.txt" }),
      }),
    );
  });

  it("keeps both overlapping uploads pending across an input bar remount", async () => {
    const first = deferred<{ success: boolean; path: string }>();
    const second = deferred<{ success: boolean; path: string }>();
    uploadFile.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const initial = render(<InputBar sessionId="s1" />);
    const input = initial.container.querySelector('input[data-slot="input-attach-file-input"]')!;
    fireEvent.change(input, { target: { files: [new File(["a"], "a.txt")] } });
    fireEvent.change(input, { target: { files: [new File(["b"], "b.txt")] } });
    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
    initial.unmount();
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    expect(getByLabelText("发送")).toBeDisabled();

    first.resolve({ success: true, path: "/uploads/a.txt" });
    await waitFor(() =>
      expect(useChatStore.getState().bySessionId.s1?.pendingAttachmentUploads).toBe(1),
    );
    expect(getByLabelText("发送")).toBeDisabled();
    second.resolve({ success: true, path: "/uploads/b.txt" });
    await waitFor(() => expect(getByLabelText("发送")).toBeEnabled());
    expect(useChatStore.getState().bySessionId.s1?.pendingAttachmentUploads).toBe(0);
  });

  it("removes uploaded files without adding their path to the outgoing message", async () => {
    const { container, getByLabelText, getByText } = render(<InputBar sessionId="s1" />);
    const input = container.querySelector(
      'input[data-slot="input-attach-file-input"]',
    ) as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file] });
    fireEvent.change(input);

    await waitFor(() => expect(getByText("notes.txt")).toBeTruthy());
    fireEvent.click(getByLabelText("移除附件 notes.txt"));
    fireEvent.click(getByLabelText("发送"));

    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ text: "see" }),
      }),
    );
    expect(useChatStore.getState().bySessionId.s1?.draftAttachments).toEqual([]);
  });

  it("shows error toast when upload fails", async () => {
    uploadFile.mockResolvedValueOnce({ sessionId: "s1", success: false, error: "磁盘满" });
    const { container } = render(<InputBar sessionId="s1" />);
    const input = container.querySelector(
      'input[data-slot="input-attach-file-input"]',
    ) as HTMLInputElement;
    const file = new File([new Uint8Array([1])], "x.bin", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { value: [file] });
    fireEvent.change(input);

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(useChatStore.getState().bySessionId.s1?.inputDraft).toBe("see ");
  });

  // Finder 等来源 cmd+C 复制文件 → 输入框 cmd+V, 走 file_upload 链路显示文件卡片。
  it("uploads non-image pasted files into the attachment preview", async () => {
    const { getByLabelText } = render(<InputBar sessionId="s1" />);
    const textarea = getByLabelText("输入聊天消息") as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    const file = new File([new Uint8Array([0x41, 0x42, 0x43])], "log.txt", {
      type: "text/plain",
    });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        files: [file],
      },
    });
    fireEvent(textarea, event);

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
    expect(uploadFile).toHaveBeenCalledWith(
      "s1",
      file,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await waitFor(() =>
      expect(useChatStore.getState().bySessionId.s1?.draftAttachments).toEqual([
        expect.objectContaining({
          kind: "file",
          path: ".dev-anywhere/uploads/s1/notes.txt",
        }),
      ]),
    );
    expect(textarea.value).toBe("see ");
  });
});

describe("InputBar slash commands", () => {
  const previousMode = useAppStore.getState().inputModePreference;
  afterEach(() => {
    cleanup();
    useAppStore.setState({ inputModePreference: previousMode });
    useCommandStore.getState().clear();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    sendEnvelope.mockReset();
    toastLoading.mockReset();
    toastLoading.mockReturnValue("loading-id");
    useAppStore.setState({ inputModePreference: "hardware" });
    useCommandStore.getState().setActiveSession("s1");
    useChatStore.setState({
      bySessionId: {
        s1: { ...EMPTY_SLICE, inputDraft: "/compact" },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
  });

  it("does not activate the picker or consume Escape when only another session has skills", () => {
    useCommandStore
      .getState()
      .setSessionCommands("s2", [{ name: "/other", description: "", source: "kimi" }]);
    const { getByLabelText, container } = render(<InputBar sessionId="s1" />);
    const input = getByLabelText("输入聊天消息");
    fireEvent.change(input, { target: { value: "/etc/hosts" } });
    expect(container.querySelector('[data-slot="slash-command-picker"]')).toBeNull();
    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);
    expect(input).toHaveValue("/etc/hosts");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ text: "/etc/hosts" }) }),
    );
  });

  it("submits unmatched slash input and keeps Enter for a matching skill", () => {
    useCommandStore
      .getState()
      .setSessionCommands("s1", [{ name: "/review", description: "", source: "codex-skill" }]);
    const { getByLabelText, container } = render(<InputBar sessionId="s1" />);
    const input = getByLabelText("输入聊天消息");
    fireEvent.change(input, { target: { value: "/rev" } });
    expect(container.querySelector('[data-slot="slash-command-picker"]')).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/review ");
    expect(sendEnvelope).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/no-match" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ text: "/no-match" }) }),
    );
  });

  it("sends /compact as a visible ordinary prompt without changing compact state", () => {
    const { getByLabelText } = render(<InputBar sessionId="s1" />);

    fireEvent.click(getByLabelText("发送"));

    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: expect.objectContaining({ text: "/compact" }),
      }),
    );
    expect(useChatStore.getState().bySessionId.s1?.messages).toEqual([
      expect.objectContaining({ role: "user", text: "/compact" }),
    ]);
    expect(useSessionStore.getState().sessions.find((s) => s.sessionId === "s1")?.state).toBe(
      "working",
    );
    expect(toastLoading).not.toHaveBeenCalled();
  });
});

describe("InputBar queued JSON send", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    sendEnvelope.mockReset();
    useChatStore.setState({
      bySessionId: {
        s1: { ...EMPTY_SLICE, inputDraft: "next instruction" },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "working",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
  });

  it("queues ordinary input locally while the JSON agent is working", () => {
    const { getByLabelText } = render(<InputBar sessionId="s1" />);

    fireEvent.click(getByLabelText("排队发送"));

    expect(sendEnvelope).not.toHaveBeenCalled();
    expect((getByLabelText("输入聊天消息") as HTMLTextAreaElement).value).toBe("");
    expect(useChatStore.getState().bySessionId.s1.messages).toEqual([
      expect.objectContaining({
        role: "user",
        text: "next instruction",
        deliveryStatus: "queued",
      }),
    ]);
    expect(useSessionStore.getState().sessions.find((s) => s.sessionId === "s1")?.state).toBe(
      "working",
    );
  });

  it("pairs stop with queue inside the floating composer while working with a draft", () => {
    sendControl.mockClear();
    const { getByLabelText } = render(<InputBar sessionId="s1" />);

    const stopBtn = getByLabelText("停止响应");
    const queueBtn = getByLabelText("排队发送");
    expect(stopBtn.closest('[data-slot="input-card"]')).not.toBeNull();
    expect(queueBtn.closest('[data-slot="input-card"]')).not.toBeNull();

    fireEvent.click(stopBtn);
    expect(sendControl).toHaveBeenCalledWith({ type: "session_worker_abort", sessionId: "s1" });
    expect(sendControl).toHaveBeenCalledTimes(1);
    fireEvent.click(stopBtn);
    expect(sendControl).toHaveBeenCalledTimes(1);
  });
});
