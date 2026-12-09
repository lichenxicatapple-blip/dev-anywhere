import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import {
  readDelegationEnvironment,
  readDelegationReceipt,
  signDelegationReceipt,
} from "../../common/delegation-identity.js";

it("reads direct credentials in existing local PTYs that stringified an unset context", () => {
  const env = {
    DEV_ANYWHERE_DELEGATE_SOCKET: "/tmp/delegation-test.sock",
    DEV_ANYWHERE_DELEGATE_SESSION: "test-session",
    DEV_ANYWHERE_DELEGATE_PROOF: randomBytes(32).toString("base64url"),
  };
  expect(readDelegationEnvironment({ ...env, DEV_ANYWHERE_DELEGATE_CONTEXT: "undefined" })).toEqual(
    env,
  );
});

it("binds the reply destination to the receiving session and rejects modified credentials", () => {
  const key = randomBytes(32);
  const data = {
    messageId: "task-a",
    sourceSessionId: "session-a",
    targetSessionId: "session-b",
  };
  const reference = signDelegationReceipt(key, data);

  expect(readDelegationReceipt(key, reference)).toEqual(data);
  const modified = `A${reference.slice(1)}`;
  expect(() => readDelegationReceipt(key, modified)).toThrow("回复 ID 无效");
});
