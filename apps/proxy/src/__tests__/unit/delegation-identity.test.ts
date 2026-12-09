import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { readDelegationReceipt, signDelegationReceipt } from "../../common/delegation-identity.js";

it("binds the reply destination to the receiving session and rejects modified credentials", () => {
  const key = randomBytes(32);
  const data = {
    messageId: "task-a",
    sourceSessionId: "session-a",
    targetSessionId: "session-b",
  };
  const reference = signDelegationReceipt(key, data);

  expect(readDelegationReceipt(key, reference, "session-b")).toEqual(data);
  expect(() => readDelegationReceipt(key, reference, "session-c")).toThrow("不属于当前会话");
  const modified = `A${reference.slice(1)}`;
  expect(() => readDelegationReceipt(key, modified, "session-b")).toThrow("回复 ID 无效");
});
