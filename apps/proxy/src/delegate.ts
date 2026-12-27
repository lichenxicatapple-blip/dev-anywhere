import { resolve } from "node:path";
import { Command, Option } from "commander";
import {
  DelegationTextSchema,
  DelegationModeSchema,
  type DelegationMode,
} from "@dev-anywhere/shared";
import { delegationAttachmentPath } from "./common/delegation-attachment.js";
import { readDelegationEnvironment } from "./common/delegation-identity.js";
import { SERVICE_CONTROL_PATH } from "./common/paths.js";
import { requestDelegation, type DelegationInput } from "./common/service-control.js";

type Options = { file: string[]; message?: string; mode: DelegationMode; profile?: string };

export function createDelegateCommand() {
  const delegate = new Command("delegate").description(
    "Exchange messages and files with Agent sessions",
  );
  const command = (action: string) =>
    delegate
      .command(action)
      .option(
        "--file <path>",
        "Attach a local file (repeat for multiple files)",
        (path: string, files: string[]) => [...files, path],
        [],
      )
      .option("-m, --message <text>", "Message text (alternative to stdin)")
      .addOption(
        new Option("--mode <mode>", "Communication mode")
          .choices(DelegationModeSchema.options)
          .default("collaborative"),
      );
  command("send")
    .description("Send stdin and/or files to the specified sessions")
    .requiredOption("--to <id...>", "Target session IDs")
    .action(async (options: Options & { to: string[] }) => {
      await runDelegate(
        { kind: "targets", ids: options.to.map((id) => id.trim()).filter(Boolean) },
        options,
      );
    });
  command("reply")
    .description("Reply to the original sender with stdin and/or files")
    .requiredOption("--message-id <reference>", "Reply ID from the received message")
    .option("--profile <name>", "Use an isolated local proxy profile")
    .action(async ({ messageId }: { messageId: string }, command: Command) => {
      await runDelegate(
        { kind: "reply", reference: messageId.trim() },
        command.optsWithGlobals<Options>(),
      );
    });
  return delegate;
}

async function runDelegate(
  destination: DelegationInput["destination"],
  options: Options,
): Promise<void> {
  try {
    let context: ReturnType<typeof readDelegationEnvironment> | undefined;
    try {
      context = readDelegationEnvironment(process.env);
    } catch {
      // Replies can use the local profile's socket without a session context.
    }
    if (destination.kind === "targets" && !context)
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");

    const files = options.file.map((raw) => {
      if (!raw) throw new Error("请提供附件路径");
      return delegationAttachmentPath(resolve(process.cwd(), raw));
    });
    let body = options.message ?? "";
    if (options.message === undefined && !process.stdin.isTTY) {
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) {
        body += chunk;
        if (body.length > 32 * 1024) throw new Error("消息正文超过 32,768 个字符");
      }
    }
    if (body.length > 32 * 1024) throw new Error("消息正文超过 32,768 个字符");
    const text = DelegationTextSchema.safeParse(body);
    if (!text.success || (!text.data && !files.length))
      throw new Error("请通过标准输入传入有效的纯文本消息正文，或用 --file 指定附件");

    const content = { files, mode: options.mode, text: text.data };
    let socket = SERVICE_CONTROL_PATH;
    let input: DelegationInput;
    if (destination.kind === "reply") {
      if (!options.profile && context) socket = context.DEV_ANYWHERE_DELEGATE_SOCKET;
      input = { ...content, destination };
    } else {
      socket = context!.DEV_ANYWHERE_DELEGATE_SOCKET;
      input = {
        ...content,
        destination,
        sessionId: context!.DEV_ANYWHERE_DELEGATE_SESSION,
        proof: context!.DEV_ANYWHERE_DELEGATE_PROOF,
      };
    }
    const deliveries = await requestDelegation(socket, input);
    if (!deliveries) throw new Error("本机 DEV Anywhere Proxy 未连接");
    console.log(JSON.stringify({ deliveries }));
    if (deliveries.some(({ status }) => status !== "delivered")) process.exitCode = 1;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      console.error(
        "无法连接本机 DEV Anywhere 服务 Socket（当前命令可能处于终端沙箱内，请在沙箱外执行）",
      );
    } else {
      console.error(error instanceof Error ? error.message : "协作消息发送失败");
    }
    process.exitCode = 1;
  }
}
