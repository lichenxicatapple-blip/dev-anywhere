import { generateKeyPairSync, sign } from "node:crypto";
import {
  acceptE2ee,
  desktopRoute,
  encodeDevicePreviewH264HttpPacket,
  RELAY_CONTROL_PROTOCOL_VERSION,
  relayVisible,
  type ControlMessage,
  type E2eeChannel,
  type E2eeDevice,
  type E2eeInit,
  type RemoteDesktopAuthMethod,
  type RemoteDesktopInput,
  type RemoteDesktopPlatform,
  type RemoteDesktopResult,
} from "@dev-anywhere/shared";
import type { Page } from "@playwright/test";
import { test, expect, mobileBaseUrl } from "../fixtures/cdp";
import { installFakeRelay, type FakeRelayMessage } from "../helpers";

const slot = (name: string) => '[data-slot="remote-desktop-' + name + '"]';

interface DesktopE2eeBridgeState {
  enrolled: boolean;
  clientKeys: { ed25519PublicKey: string; x25519PublicKey: string } | null;
  proxyDevice: E2eeDevice;
  proxySign: (text: string) => string;
  channel: E2eeChannel | null;
}

const desktopE2eeBridges = new WeakMap<Page, DesktopE2eeBridgeState>();

function createProxyIdentity(): {
  proxyDevice: E2eeDevice;
  proxySign: (text: string) => string;
} {
  const signing = generateKeyPairSync("ed25519");
  const agreement = generateKeyPairSync("x25519");
  return {
    proxyDevice: {
      deviceId: "machine-mac",
      authEpoch: 1,
      ed25519PublicKey: signing.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
      x25519PublicKey: agreement.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
    },
    proxySign: (text: string) =>
      sign(null, Buffer.from(text), signing.privateKey).toString("base64url"),
  };
}

const rawConfigFrame = {
  packetSequence: 1,
  configuration: true,
  keyframe: false,
  durationMs: 0,
  annexB: Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 0, 1, 0x68, 0x80),
};
const rawIdrFrame = {
  packetSequence: 2,
  configuration: false,
  keyframe: true,
  durationMs: 16,
  annexB: Uint8Array.of(0, 0, 0, 1, 0x65, 0x80),
};
const rawDeltaAnnexB = Uint8Array.of(0, 0, 0, 1, 0x41, 0x9a);

async function ensureDesktopE2eeBridge(page: Page): Promise<DesktopE2eeBridgeState> {
  const fresh = createProxyIdentity();
  const existing = desktopE2eeBridges.get(page);
  if (existing) {
    existing.channel?.destroy();
    existing.enrolled = false;
    existing.clientKeys = null;
    existing.channel = null;
    existing.proxyDevice = fresh.proxyDevice;
    existing.proxySign = fresh.proxySign;
    return existing;
  }
  const state: DesktopE2eeBridgeState = {
    enrolled: false,
    clientKeys: null,
    channel: null,
    ...fresh,
  };
  desktopE2eeBridges.set(page, state);

  await page.exposeFunction("__desktopE2eeAccept", async (initJson: string) => {
    if (!state.clientKeys) throw new Error("Missing enrolled browser keys for desktop E2EE");
    const init = JSON.parse(initJson) as E2eeInit;
    state.channel?.destroy();
    const { ack, channel } = await acceptE2ee(
      {
        ...init,
        clientId: "e2e-client",
        e2eeRequired: true,
        peerDevice: {
          deviceId: "browser-current",
          authEpoch: 1,
          ...state.clientKeys,
        },
      },
      { networkId: "fake-relay", proxyId: "proxy-1", deviceId: state.proxyDevice.deviceId },
      state.proxySign,
    );
    state.channel = channel;
    const cipher = channel.desktop("touch");
    const encConfig = encodeDevicePreviewH264HttpPacket(
      await cipher.packet("relay", 1, "touch", rawConfigFrame),
      true,
    );
    const encIdr = encodeDevicePreviewH264HttpPacket(
      await cipher.packet("relay", 1, "touch", rawIdrFrame),
      true,
    );
    return { ack, config: [...encConfig], idr: [...encIdr] };
  });

  await page.exposeFunction("__desktopE2eeOpen", async (bytes: number[]) => {
    if (!state.channel) throw new Error("Desktop E2EE channel not established");
    const { payload } = await state.channel.open(Uint8Array.from(bytes));
    if (typeof payload !== "string") throw new Error("Unexpected binary c2p frame");
    return payload;
  });

  await page.exposeFunction("__desktopE2eeSeal", async (msgJson: string) => {
    if (!state.channel) throw new Error("Desktop E2EE channel not established");
    const parsed = JSON.parse(msgJson) as { type: string };
    const route =
      parsed.type === "remote_desktop_result" || parsed.type === "remote_desktop_event"
        ? desktopRoute(parsed as ControlMessage<"remote_desktop_result" | "remote_desktop_event">)
        : undefined;
    const frame = await state.channel.seal(msgJson, route);
    return [...frame];
  });

  await page.exposeFunction("__desktopE2eeDelta", async (packetSequence: number) => {
    if (!state.channel) throw new Error("Desktop E2EE channel not established");
    const packet = encodeDevicePreviewH264HttpPacket(
      await state.channel.desktop("touch").packet("relay", 1, "touch", {
        packetSequence,
        configuration: false,
        keyframe: false,
        durationMs: 16,
        annexB: rawDeltaAnnexB,
      }),
      true,
    );
    return [...packet];
  });

  return state;
}

async function openDesktop(page: Page, platform: RemoteDesktopPlatform = "darwin") {
  // The real desktop transport requires HTTPS and same-origin WSS. Use a
  // distinct virtual origin per platform so worker-reused Android Chrome tabs
  // perform a full navigation and never cross-run another test's init script.
  const origin = platform === "win32" ? "https://win-desktop.test" : "https://desktop.test";
  await page.goto("about:blank");
  await page.unroute(origin + "/**");
  await page.route(origin + "/**", async (route) => {
    const { pathname, search } = new URL(route.request().url());
    let response;
    try {
      response = await page.request.get(mobileBaseUrl + pathname + search);
      await route.fulfill({ response });
    } catch {
      // Ignore in-flight asset requests aborted during navigation or teardown.
    } finally {
      await response?.dispose().catch(() => {});
    }
  });
  await installFakeRelay(page);
  const bridgeState = await ensureDesktopE2eeBridge(page);
  await page.unroute("**/health");
  await page.unroute("**/api/auth/client");
  await page.unroute("**/api/auth/client/challenge");
  await page.unroute("**/api/auth/client/session");
  await page.route("**/health", (route) =>
    route.fulfill({
      json: {
        status: "ok",
        networkId: "fake-relay",
        controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        auth: { deviceAuthEnabled: true, deviceAuthRequired: true, clientTokenRequired: false },
      },
    }),
  );
  await page.route("**/api/auth/client", (route) =>
    route.fulfill(
      bridgeState.enrolled && bridgeState.clientKeys
        ? {
            status: 200,
            json: {
              authenticated: true,
              authMode: "device",
              deviceId: "browser-current",
              canApprovePairing: true,
            },
          }
        : { status: 401, json: { error: "invalid_client_token" } },
    ),
  );
  await page.route("**/api/auth/client/challenge", (route) =>
    route.fulfill({
      json: {
        challengeId: "desktop-challenge",
        networkId: "fake-relay",
        nonce: "desktop-nonce",
        expiresAt: Date.now() + 60_000,
      },
    }),
  );
  await page.route("**/api/auth/client/session", (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      ed25519PublicKey: string;
      x25519PublicKey: string;
    };
    bridgeState.clientKeys = {
      ed25519PublicKey: body.ed25519PublicKey,
      x25519PublicKey: body.x25519PublicKey,
    };
    bridgeState.enrolled = true;
    return route.fulfill({
      json: {
        authenticated: true,
        authMode: "device",
        deviceId: "browser-current",
        networkId: "fake-relay",
        canApprovePairing: true,
      },
    });
  });

  await page.addInitScript(
    ({ targetPlatform, expectedOrigin, proxyPeerDevice, relayVisibleTypes }) => {
      if (window.location.origin !== expectedOrigin) return;
      const e2eeWindow = window as unknown as {
        __desktopE2eeAccept(
          initJson: string,
        ): Promise<{ ack: FakeRelayMessage; config: number[]; idr: number[] }>;
        __desktopE2eeOpen(bytes: number[]): Promise<string>;
        __desktopE2eeSeal(msgJson: string): Promise<number[]>;
        __desktopE2eeDelta(packetSequence: number): Promise<number[]>;
      };
      const isRelayVisible = (type: string) =>
        relayVisibleTypes.includes(type) ||
        type.startsWith("relay_client_") ||
        type.startsWith("voice_") ||
        type.startsWith("device_preview_") ||
        type.startsWith("remote_file_") ||
        type.startsWith("agent_delegate_") ||
        type.startsWith("agent_subagent_");
      const remoteState = {
        sliderX: 0.2,
        grabbed: false,
        verified: false,
        scrollX: 0,
        scrollY: 0,
        buttons: 0,
      };
      (
        window as Window & {
          __remoteSliderState?: typeof remoteState & { reset: () => void };
        }
      ).__remoteSliderState = Object.assign(remoteState, {
        reset() {
          remoteState.sliderX = 0.2;
          remoteState.grabbed = false;
          remoteState.verified = false;
          remoteState.buttons = 0;
        },
      });
      let pushFrame: (() => void) | undefined;
      let initialMediaPackets: { config: number[]; idr: number[] } | null = null;
      let registeredClientId = "e2e-client";
      let c2pChain = Promise.resolve();
      let p2cChain = Promise.resolve();

      // Run after the document's init scripts, before the app's module script.
      document.addEventListener(
        "readystatechange",
        () => {
          localStorage.setItem("dev_anywhere_proxyId", "proxy-1");
          localStorage.removeItem("dev_anywhere_desktopPreferences:proxy-1");
          const proto = WebSocket.prototype as WebSocket & {
            emitJson(message: FakeRelayMessage): void;
          };
          const { send, emitJson } = proto;
          proto.emitJson = function (msg) {
            const type = String(msg.type ?? "");
            if (type === "client_register_response") {
              msg.remoteDesktopVersions = [6];
              msg.e2eeRequired = true;
              emitJson.call(this, msg);
              return;
            }
            if (type === "proxy_select_response") {
              Object.assign(msg, {
                e2eeRequired: true,
                networkId: "fake-relay",
                clientDeviceId: "browser-current",
                peerDevice: proxyPeerDevice,
              });
              emitJson.call(this, msg);
              return;
            }
            if (
              type === "e2ee_ack" ||
              isRelayVisible(type) ||
              (type === "remote_desktop_response" &&
                (msg.result as { kind?: string } | undefined)?.kind === "relay")
            ) {
              emitJson.call(this, msg);
              return;
            }
            p2cChain = p2cChain
              .then(async () => {
                if (this.readyState !== WebSocket.OPEN) return;
                const bytes = await e2eeWindow.__desktopE2eeSeal(JSON.stringify(msg));
                if (this.readyState !== WebSocket.OPEN) return;
                const event = new MessageEvent("message", {
                  data: Uint8Array.from(bytes).buffer,
                });
                this.dispatchEvent(event);
              })
              .catch(() => {});
          };
          const authMethods: RemoteDesktopAuthMethod[] =
            targetPlatform === "win32"
              ? ["access_password", "system_password"]
              : ["system_password"];
          const results: Record<string, RemoteDesktopResult> = {
            probe: {
              kind: "probe",
              platform: targetPlatform,
              authMethods,
              username: "fixture",
              state: "ready",
            },
            auth: {
              kind: "authorized",
              platform: targetPlatform,
              desktopVersion: 6,
              leaseId: "touch",
              controller: true,
              grantEpoch: 1,
              utf8: true,
              resumable: true,
              preciseScroll: true,
              display: {
                displayGeneration: 1,
                locked: false,
                unicodeInput: "ready",
                activeDisplayId: targetPlatform === "win32" ? "DISPLAY5" : "all",
                displays:
                  targetPlatform === "win32"
                    ? [
                        {
                          id: "DISPLAY5",
                          label: "显示器 1",
                          width: 1920,
                          height: 1080,
                          primary: true,
                        },
                      ]
                    : [],
              },
            },
            relay: { kind: "relay", streamId: "touch", ticket: "fixture" },
          };
          function handlePlaintextSend(
            this: WebSocket & { emitJson(m: FakeRelayMessage): void },
            plain: string,
          ) {
            send.call(this, plain);
            if (!plain.includes("remote_desktop_request")) return;
            const { type, scope, requestId, action } = JSON.parse(plain);
            if (type !== "remote_desktop_request") return;
            if (action.kind === "input") {
              const input = action.input as RemoteDesktopInput;
              if (input.kind === "scroll") {
                remoteState.scrollX += input.dx;
                remoteState.scrollY += input.dy;
                pushFrame?.();
              } else if (input.kind === "pointer") {
                const prev = remoteState.buttons;
                remoteState.buttons = input.buttons;
                if (!(prev & 1) && input.buttons & 1) {
                  remoteState.grabbed =
                    Math.abs(input.x - remoteState.sliderX) <= 0.05 &&
                    Math.abs(input.y - 0.5) <= 0.08;
                } else if (prev & 1 && input.buttons & 1 && remoteState.grabbed) {
                  remoteState.sliderX = Math.max(0.2, Math.min(0.8, input.x));
                } else if (prev & 1 && !(input.buttons & 1) && remoteState.grabbed) {
                  remoteState.grabbed = false;
                  if (remoteState.sliderX >= 0.76) {
                    remoteState.sliderX = 0.8;
                    remoteState.verified = true;
                  } else {
                    remoteState.sliderX = 0.2;
                    remoteState.verified = false;
                  }
                }
                pushFrame?.();
              }
            }
            const result = results[action.kind] ?? { kind: "ok" };
            const outboundType =
              action.kind === "relay" ? "remote_desktop_response" : "remote_desktop_result";
            const reply = () =>
              this.emitJson({
                type: outboundType,
                ...(outboundType === "remote_desktop_result"
                  ? { clientId: registeredClientId }
                  : {}),
                requestId,
                scope,
                result,
              });
            // Leave moves in flight at lift-off, as on a high-RTT relay.
            if (action.kind === "input" && action.input.kind === "pointer") setTimeout(reply, 300);
            else reply();
          }
          proto.send = function (raw: unknown) {
            if (typeof raw === "string") {
              try {
                const parsed = JSON.parse(raw) as { type?: string; clientId?: unknown };
                if (parsed.type === "client_register" && typeof parsed.clientId === "string") {
                  registeredClientId = parsed.clientId;
                }
                if (parsed.type === "e2ee_init") {
                  void e2eeWindow
                    .__desktopE2eeAccept(raw)
                    .then(({ ack, config, idr }) => {
                      if (this.readyState !== WebSocket.OPEN) return;
                      initialMediaPackets = { config, idr };
                      emitJson.call(this, ack);
                    })
                    .catch(() => {});
                  return;
                }
              } catch {
                // Fall through to base FakeRelayWebSocket.send
              }
              handlePlaintextSend.call(this, raw);
              return;
            }
            const view =
              raw instanceof ArrayBuffer
                ? new Uint8Array(raw)
                : ArrayBuffer.isView(raw)
                  ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                  : null;
            if (!view) return;
            const copy = Array.from(view);
            c2pChain = c2pChain
              .then(async () => {
                if (this.readyState !== WebSocket.OPEN) return;
                const plain = await e2eeWindow.__desktopE2eeOpen(copy);
                if (this.readyState !== WebSocket.OPEN) return;
                handlePlaintextSend.call(this, plain);
              })
              .catch(() => {});
          };
        },
        { once: true },
      );

      // Leave the HTTP stream open and push fresh video frames whenever remote state updates.
      const fetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (url !== "/api/remote-desktop-streams/touch") return fetch(url, opts);
        const body = new ReadableStream({
          start(controller) {
            let nextSeq = 3;
            let streamChain = Promise.resolve();
            if (!initialMediaPackets) throw new Error("Missing initial encrypted media packets");
            controller.enqueue(
              Uint8Array.from([...initialMediaPackets.config, ...initialMediaPackets.idr]),
            );
            pushFrame = () => {
              const seq = nextSeq++;
              streamChain = streamChain.then(async () => {
                try {
                  const bytes = await e2eeWindow.__desktopE2eeDelta(seq);
                  controller.enqueue(Uint8Array.from(bytes));
                } catch {
                  // Stream already closed.
                }
              });
            };
            opts?.signal?.addEventListener(
              "abort",
              () => {
                pushFrame = undefined;
                controller.close();
              },
              { once: true },
            );
          },
        });
        return new Response(body, { headers: { "x-remote-desktop-format": "h264_annex_b" } });
      };
      class DesktopDecoder {
        decodeQueueSize = 0;
        constructor(private readonly init: VideoDecoderInit) {}
        configure() {}
        close() {}
        decode(chunk: EncodedVideoChunk) {
          const picture = document.createElement("canvas");
          picture.width = 640;
          picture.height = 400;
          const ctx = picture.getContext("2d")!;
          ctx.fillStyle = "#e1e7ef";
          ctx.fillRect(0, 0, 640, 400);
          // Target slot at x = 0.8 (512px)
          ctx.fillStyle = remoteState.verified ? "#16a34a" : "#94a3b8";
          ctx.fillRect(128, 196, 384, 8);
          ctx.strokeStyle = remoteState.verified ? "#16a34a" : "#475569";
          ctx.lineWidth = 3;
          ctx.strokeRect(512 - 24, 176, 48, 48);
          // Draggable puzzle handle
          const hx = Math.round(remoteState.sliderX * 640) - 24;
          ctx.fillStyle = remoteState.verified ? "#16a34a" : "#2563eb";
          ctx.fillRect(hx, 176, 48, 48);
          this.init.output(new VideoFrame(picture, { timestamp: chunk.timestamp }));
        }
      }
      Object.defineProperty(window, "VideoDecoder", { configurable: true, value: DesktopDecoder });
    },
    {
      targetPlatform: platform,
      expectedOrigin: origin,
      proxyPeerDevice: bridgeState.proxyDevice,
      relayVisibleTypes: [
        "client_register",
        "client_register_response",
        "proxy_register",
        "proxy_register_response",
        "proxy_list_request",
        "proxy_list_response",
        "proxy_select",
        "proxy_select_response",
        "proxy_remove",
        "proxy_remove_response",
        "proxy_removed",
        "proxy_online",
        "proxy_offline",
        "proxy_disconnect",
        "relay_error",
        "latency_web_relay_ping",
        "latency_web_relay_pong",
        "latency_relay_proxy_request",
        "latency_relay_proxy_response",
        "latency_relay_proxy_ping",
        "latency_relay_proxy_pong",
        "session_sync",
        "remote_desktop_revoke",
        "remote_desktop_stream_start",
      ].filter((type) => relayVisible(type)),
    },
  );
  await page.goto(origin + "/#/remote-desktop");
  const password = page.locator(slot("password-input"));
  await expect(password).toBeVisible({ timeout: 30_000 });
  if (platform === "win32") {
    await expect(page.locator(slot("username-input"))).toHaveCount(0);
  }
  await password.fill("fixture-only");
  await password.blur();
  await page.locator(slot("auth-submit")).evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator(slot("page"))).toHaveAttribute("data-status", "streaming");
  await expect(page.locator(slot("mobile-cursor"))).toBeVisible();
  await expect(page.locator(slot("canvas"))).toBeVisible();
  await expect(page.locator(slot("canvas"))).toHaveAttribute("width", "640");
  const tipOffset = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-slot="remote-desktop-canvas"]',
    )!;
    const svg = document.querySelector<SVGSVGElement>(
      '[data-slot="remote-desktop-mobile-cursor"]',
    )!;
    const rect = canvas.getBoundingClientRect();
    const tip = new DOMPoint(0, 0).matrixTransform(svg.getScreenCTM()!);
    return {
      dx: Math.abs(tip.x - (rect.left + rect.width * 0.5)),
      dy: Math.abs(tip.y - (rect.top + rect.height * 0.5)),
    };
  });
  expect(tipOffset.dx).toBeLessThan(0.25);
  expect(tipOffset.dy).toBeLessThan(0.25);
}

function inputs(page: Page) {
  return page.evaluate(() =>
    window.__devAnywhereE2E!.sent.flatMap((raw): RemoteDesktopInput[] => {
      if (!raw.includes("remote_desktop_request")) return [];
      const msg = JSON.parse(raw);
      return msg.type === "remote_desktop_request" && msg.action.kind === "input"
        ? [msg.action.input]
        : [];
    }),
  );
}

test("mobile desktop sends natural two-finger scrolls and complete button-held drags", async ({
  emuPage: page,
}, testInfo) => {
  test.setTimeout(90_000);
  await openDesktop(page);
  const stage = page.locator(slot("mobile-stage"));
  await expect(stage).toHaveAttribute("data-touch-mode", "trackpad");
  const box = (await page.locator(slot("canvas")).boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const touch = async (type: "touchStart" | "touchMove" | "touchEnd", x = cx, y = cy, gap = 0) => {
    const xs = gap ? [x - gap / 2, x + gap / 2] : [x];
    await cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        type === "touchEnd"
          ? []
          : xs.map((clientX, id) => ({
              x: clientX,
              y,
              id: id + 1,
              radiusX: 4,
              radiusY: 4,
              force: 1,
            })),
    });
  };
  const scroll = async (sx: number, sy: number) => {
    const offset = (await inputs(page)).length;
    await touch("touchStart", cx, cy, 35);
    for (const [n, gap] of [30, 40, 30, 40, 35].entries()) {
      await page.waitForTimeout(36);
      await touch("touchMove", cx + sx * (n + 1) * 9, cy + sy * (n + 1) * 9, gap);
    }
    await page.waitForTimeout(36);
    await touch("touchEnd");
    await expect
      .poll(async () => {
        const packets = (await inputs(page)).slice(offset);
        return packets.reduce(
          (sum, msg) => (msg.kind === "scroll" ? sum - msg.dx * sx - msg.dy * sy : sum),
          0,
        );
      })
      .toBeGreaterThan(40);
    await expect(page.locator(slot("zoom-badge"))).toHaveCount(0);
    expect((await inputs(page)).slice(offset).every((msg) => msg.kind === "scroll")).toBe(true);
  };
  const drag = async (offset: number) => {
    const read = async () => (await inputs(page)).slice(offset);
    await expect
      .poll(async () => (await read()).at(-1))
      .toMatchObject({ kind: "pointer", buttons: 0 });
    const messages = await read();
    const points = messages.filter((m) => m.kind === "pointer");
    expect(points).toHaveLength(messages.length);
    expect(points.length).toBeGreaterThanOrEqual(3);
    const up = points.at(-1)!;
    expect(points.slice(0, -1).every((p) => p.buttons === 1)).toBe(true);
    expect(points.at(-2)).toEqual({ ...up, buttons: 1 });
    return points;
  };
  try {
    await scroll(0, -1);
    await scroll(0, 1);
    await scroll(-1, 0);

    const holdOffset = (await inputs(page)).length;
    await touch("touchStart");
    await expect(page.locator(slot("mobile-cursor"))).toHaveAttribute("data-pressed", "true");
    await page.screenshot({ path: testInfo.outputPath("trackpad-drag-pressed.png") });
    await touch("touchMove", cx + 28);
    await touch("touchEnd");
    const held = await drag(holdOffset);
    expect(held[0]).toMatchObject({ x: 0.5, y: 0.5 });
    const cursor = held.at(-1)!;
    expect(cursor.x).toBeGreaterThan(0.5);

    const tapOffset = (await inputs(page)).length;
    await touch("touchStart");
    await touch("touchEnd");
    await touch("touchStart");
    await touch("touchMove", cx - 4);
    await touch("touchMove", cx - 26);
    await touch("touchEnd");
    const second = await drag(tapOffset + 2);
    expect((await inputs(page)).slice(tapOffset, tapOffset + 2)).toEqual([
      { ...cursor, buttons: 1 },
      cursor,
    ]);
    expect(second[0]).toEqual({ ...cursor, buttons: 1 });
    expect(second.at(-1)!.x).toBeLessThan(cursor.x);

    await page.locator(slot("mode-toggle")).click();
    await expect(stage).toHaveAttribute("data-touch-mode", "direct");
    await scroll(0, -1);
    await scroll(1, 0);

    const directOffset = (await inputs(page)).length;
    await page.evaluate(() =>
      (
        window as Window & { __remoteSliderState?: { reset: () => void } }
      ).__remoteSliderState?.reset(),
    );
    const track = (await page.locator(slot("canvas")).boundingBox())!;
    const x = (fraction: number) => track.x + fraction * track.width;
    const y = track.y + track.height / 2;
    await touch("touchStart", x(0.2), y);
    for (const fraction of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
      await page.waitForTimeout(32);
      await touch("touchMove", x(fraction), y);
    }
    await touch("touchEnd");
    const slider = await drag(directOffset);
    expect(slider.length).toBeGreaterThanOrEqual(4);
    expect(slider[0]!.x).toBeCloseTo(0.2, 2);
    expect(slider.at(-1)!.x).toBeCloseTo(0.8, 2);
    for (const [index, point] of slider.entries()) {
      expect(point.y).toBeCloseTo(0.5, 2);
      if (index) expect(point.x).toBeGreaterThanOrEqual(slider[index - 1]!.x);
    }
    await expect
      .poll(() =>
        page.evaluate(() => {
          const state = (
            window as Window & {
              __remoteSliderState?: { verified: boolean; sliderX: number };
            }
          ).__remoteSliderState;
          const canvas = document.querySelector<HTMLCanvasElement>(
            '[data-slot="remote-desktop-canvas"]',
          )!;
          const pixel = canvas.getContext("2d")!.getImageData(512, 200, 1, 1).data;
          return Boolean(state?.verified && pixel[1]! > pixel[0]! + 40);
        }),
      )
      .toBe(true);
    await page.screenshot({ path: testInfo.outputPath("direct-slider-verified.png") });
  } finally {
    await cdp.detach();
  }
});

test("mobile desktop authenticates Windows with an access password and sends Ctrl+V and Win chords", async ({
  emuPage: page,
}, testInfo) => {
  test.setTimeout(60_000);
  await openDesktop(page, "win32");

  const authRequest = await page.evaluate(() => {
    for (const raw of window.__devAnywhereE2E!.sent) {
      if (!raw.includes("remote_desktop_request")) continue;
      const msg = JSON.parse(raw);
      if (msg.type === "remote_desktop_request" && msg.action.kind === "auth") return msg.action;
    }
    return null;
  });
  expect(authRequest).toMatchObject({
    kind: "auth",
    method: "access_password",
  });
  expect(authRequest).not.toHaveProperty("username");

  await page.locator(slot("mobile-shortcuts-trigger")).click();
  const sheet = page.locator(slot("mobile-shortcuts-sheet"));
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Ctrl V");
  await expect(sheet).toContainText("Win L");
  await sheet.getByRole("button", { name: /粘贴.*Ctrl V/s }).click();
  await expect
    .poll(async () => (await inputs(page)).at(-1))
    .toEqual({
      kind: "shortcut",
      keys: [0xffe3, 118],
    });

  await page.locator(slot("keyboard-trigger")).click();
  const kb = page.locator(slot("mobile-keyboard"));
  await expect(kb).toBeVisible();
  await expect(page.locator(slot("mod-ctrl"))).toBeVisible();
  await expect(page.locator(slot("mod-alt"))).toBeVisible();
  await expect(page.locator(slot("mod-win"))).toBeVisible();
  await expect(page.locator(slot("mod-shift"))).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("windows-mobile-keyboard.png") });
  await page.locator(slot("mod-win")).click();
  await expect(page.locator(slot("mod-win"))).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("l");
  await expect
    .poll(async () => (await inputs(page)).at(-1))
    .toEqual({
      kind: "shortcut",
      keys: [0xffeb, 108],
    });
});
