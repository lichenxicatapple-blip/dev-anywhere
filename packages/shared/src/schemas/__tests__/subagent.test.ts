import { it, describe, expect } from "vitest";
import {
  RelayControlSchema,
  RELAY_CONTROL_PROTOCOL_VERSION,
  isClientToProxyRelayControlType,
  isProxyToClientRelayControlType,
} from "../relay-control.js";
import { SessionInfoSchema, SessionListPayloadSchema } from "../session.js";
import { SUBAGENT_VERSIONS, SubagentActionSchema } from "../subagent.js";

const relation = {
  relationId: "i",
  requestId: "r",
  parentSessionId: "p",
  parentInstanceId: "pi",
  sessionId: "c",
};
const child = { relation, revision: 1, status: "ready", state: "idle" };
const operation = {
  kind: "create",
  relation,
  parent: { name: "Parent", mode: "json", revision: 1 },
  provider: "kimi",
  cwd: "/test",
  permission: "default",
};
const result = { kind: "snapshot", child, syncSeq: 3 };

describe("subagent controls", () => {
  it("negotiates on registration without changing the outer protocol", () => {
    const registration = {
      type: "proxy_register",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      proxyId: "a",
      proxyVersion: "0.21.0",
    };
    expect(RELAY_CONTROL_PROTOCOL_VERSION).toBe(6);
    expect(SUBAGENT_VERSIONS).toEqual([1]);
    for (const versions of [undefined, [1], [2, 1]])
      expect(
        RelayControlSchema.parse({ ...registration, subagentVersions: versions }),
      ).toMatchObject(registration);
    expect(RelayControlSchema.safeParse({ ...registration, subagentVersions: [0] }).success).toBe(
      false,
    );
  });
  it("keeps relationship commands private to the two Proxy sockets", () => {
    const rpcId = "rpc";
    for (const msg of [
      { type: "agent_subagent_peers", peers: [] },
      { type: "agent_subagent_request", rpcId, targetProxyId: "B", operation },
      { type: "agent_subagent_command", rpcId, sourceProxyId: "A", operation },
      { type: "agent_subagent_result", rpcId, result },
      { type: "agent_subagent_response", rpcId, result },
      { type: "agent_subagent_child_update", peerProxyId: "A", child },
    ]) {
      const frame = { ...msg, connectionId: "c" };
      const { type } = RelayControlSchema.parse(frame);
      expect(isClientToProxyRelayControlType(type)).toBe(false);
      expect(isProxyToClientRelayControlType(type)).toBe(false);
      expect(RelayControlSchema.safeParse(msg).success).toBe(false);
      expect(RelayControlSchema.safeParse({ ...frame, proof: "x" }).success).toBe(false);
    }
    const close = { type: "subagent_close", relationId: "i", parentSessionId: "p" };
    expect(RelayControlSchema.safeParse(close).success).toBe(false);
    expect(
      isClientToProxyRelayControlType(
        RelayControlSchema.parse({ ...close, bindingId: "binding" }).type,
      ),
    ).toBe(true);
    expect(
      RelayControlSchema.safeParse({ ...close, bindingId: "binding", targetProxyId: "other" })
        .success,
    ).toBe(false);
  });
  it("does not let callers specify permission, message, file or writer flags", () => {
    const create = { kind: "create", plan: false, provider: "codex" };
    expect(SubagentActionSchema.parse(create)).toEqual(create);
    for (const extra of [
      { text: "x" },
      { files: [] },
      { permission: "bypassPermissions" },
      { mode: "pty" },
      { resume: "id" },
      { cwd: "/x\0" },
    ])
      expect(SubagentActionSchema.safeParse({ ...create, ...extra }).success).toBe(false);
  });
  it("keeps children out of PTY metadata and remote summaries out of the writer list", () => {
    const session = {
      sessionId: "c",
      kind: "agent",
      provider: "grok",
      cwd: "/test",
      state: "idle",
      lastActive: 1,
      parentSessionId: "p",
      parentProxyId: "a",
    };
    expect(SessionInfoSchema.parse({ ...session, mode: "json" })).toMatchObject(session);
    expect(
      SessionInfoSchema.parse({ ...session, mode: "pty", ptyOwner: "local-terminal" }),
    ).not.toHaveProperty("parentSessionId");
    const remote = {
      relationId: "i",
      parentSessionId: "p",
      sessionId: "c",
      provider: "kimi",
      state: "idle",
      proxyId: "B",
      proxyName: "Work",
      closing: false,
      proxyOnline: true,
    };
    const payload = { sessions: [], remoteSubagents: [remote], subagentRevision: 1 };
    expect(SessionListPayloadSchema.parse(payload)).toEqual(payload);
    expect(
      SessionListPayloadSchema.safeParse({
        ...payload,
        remoteSubagents: [{ ...remote, cwd: "/private" }],
      }).success,
    ).toBe(false);
  });
});
