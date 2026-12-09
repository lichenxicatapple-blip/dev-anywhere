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

  expect(readDelegationReceipt(key, reference)).toEqual(data);
  const modified = `A${reference.slice(1)}`;
  expect(() => readDelegationReceipt(key, modified)).toThrow("回复 ID 无效");
});
