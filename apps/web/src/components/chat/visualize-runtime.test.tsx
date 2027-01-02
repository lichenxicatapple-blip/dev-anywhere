import { runInNewContext } from "node:vm";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VisualizeFrame } from "@/components/chat/visualize-frame";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Parse an inert srcdoc and execute only the local bridge. This does not make
// jsdom a security sandbox or emulate the browser's CSP implementation.
function boot(html: string, initial = "null") {
  const { container } = render(
    <VisualizeFrame
      title="test"
      html={html}
      state={initial}
      onFollowUp={vi.fn()}
      onState={vi.fn()}
    />,
  );
  const frame = container.querySelector("iframe")!;
  const win = frame.contentWindow! as Window &
    typeof globalThis & {
      openai: {
        widgetState: unknown;
        setWidgetState(value: unknown): Promise<void>;
        sendFollowUpMessage(value: unknown): Promise<{ sent: boolean }>;
      };
    };
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const [config, script] = doc.querySelectorAll("script");
  const { channel } = JSON.parse(config.textContent!);
  const sent = vi.spyOn(window, "postMessage").mockImplementation(() => {});
  const port = { onmessage: undefined as ((e: { data: object }) => void) | undefined };
  const execute = (node: HTMLScriptElement) => {
    Object.defineProperty(doc, "currentScript", { value: node, configurable: true });
    runInNewContext(
      node.textContent!,
      {
        document: doc,
        window: win,
        parent: window,
        CustomEvent: win.CustomEvent,
        TextEncoder,
        MessageChannel: class {
          port1 = port;
          port2 = {};
        },
        requestAnimationFrame: (callback: () => void) => callback(),
      },
      { timeout: 1000 },
    );
  };
  execute(script);
  const receive = (data: object) => port.onmessage!({ data: { channel, ...data } });
  return { doc, win, sent, receive, channel };
}

it("initializes native tabs, icons, tooltips and restores state through the frame API", async () => {
  const { doc, win, receive, sent, channel } = boot(`<div role="tablist" class="nav nav-pills">
    <button role="tab" aria-controls="panel1" class="nav-link active">A</button>
    <button role="tab" aria-controls="panel2" data-tooltip="second" class="nav-link"><i data-lucide="search"></i>B</button>
    </div><div role="tabpanel" id="panel1"></div><div role="tabpanel" id="panel2" hidden></div>`);
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  expect(doc.querySelector("style")?.textContent).toContain("--viz-series-2:");
  const button = doc.querySelectorAll("button")[1];
  expect(button.querySelector("svg path")).toBeTruthy();
  button.click();
  expect(button.getAttribute("aria-selected")).toBe("true");
  expect(doc.getElementById("panel1")?.hidden).toBe(true);
  expect(doc.getElementById("panel2")?.hidden).toBe(false);
  button.dispatchEvent(new win.Event("focusin", { bubbles: true }));
  expect(doc.querySelector(".tooltip")?.textContent).toBe("second");
  button.dispatchEvent(new win.Event("focusout", { bubbles: true }));
  expect(doc.querySelector(".tooltip")).toBeNull();
  receive({ type: "theme", theme: "dark" });
  expect(doc.documentElement.dataset.theme).toBe("dark");
  const changed = vi.fn();
  win.addEventListener("openai:set_globals", changed);
  receive({ type: "state", json: '{"modelContent":"C"}' });
  expect(changed).toHaveBeenCalledOnce();
  expect(win.openai.widgetState).toEqual({ modelContent: "C" });
  await win.openai.setWidgetState({ modelContent: "S" });
  expect(sent).toHaveBeenCalledWith(
    { type: "state", channel, json: '{"modelContent":"S","privateContent":null}' },
    "*",
  );
  await expect(win.openai.setWidgetState({ modelContent: "a".repeat(16384) })).rejects.toThrow(
    "16 KiB",
  );
  const response = win.openai.sendFollowUpMessage({ prompt: "next" });
  expect(sent).toHaveBeenCalledWith(
    { type: "followup", channel, prompt: "next", title: "", id: 1 },
    "*",
  );
  receive({ type: "result", id: 1, sent: false });
  expect(await response).toEqual({ sent: false });
});

it("emits initialLayout after DOMContentLoaded even when body height is 0", () => {
  const { doc, win, sent, channel } = boot("<div>hello</div>");
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  expect(sent).toHaveBeenCalledWith({ type: "initialLayout", channel, height: 0 }, "*");
});
