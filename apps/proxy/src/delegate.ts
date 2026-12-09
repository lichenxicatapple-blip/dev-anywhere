import { DelegationTextSchema } from "@dev-anywhere/shared";
import { readDelegationEnvironment } from "./common/delegation-identity.js";
import { requestDelegation, type DelegationInput } from "./common/service-control.js";

export async function runDelegate(destination: DelegationInput["destination"]): Promise<void> {
  try {
    let context: ReturnType<typeof readDelegationEnvironment>;
    try {
      context = readDelegationEnvironment(process.env);
    } catch {
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");
    }
    const {
      DEV_ANYWHERE_DELEGATE_SOCKET: socket,
      DEV_ANYWHERE_DELEGATE_SESSION: sessionId,
      DEV_ANYWHERE_DELEGATE_PROOF: proof,
    } = context;
    if (process.stdin.isTTY) throw new Error("请通过标准输入传入消息正文");
    process.stdin.setEncoding("utf8");
    let body = "";
    for await (const chunk of process.stdin) {
      body += chunk;
      if (body.length > 32 * 1024) throw new Error("消息正文超过 32,768 个字符");
    }
    const text = DelegationTextSchema.safeParse(body);
    if (!text.success) throw new Error("请提供有效的纯文本消息正文");

    const deliveries = await requestDelegation(socket, {
      sessionId,
      proof,
      text: text.data,
      destination,
    });
    if (!deliveries) throw new Error("本机 DEV Anywhere Proxy 未连接");
    console.log(JSON.stringify({ deliveries }));
    if (deliveries.some(({ status }) => status !== "delivered")) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "协作消息发送失败");
    process.exitCode = 1;
  }
}
