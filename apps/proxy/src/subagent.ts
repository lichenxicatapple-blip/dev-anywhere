import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { Command } from "commander";
import { IdSchema, SubagentActionSchema, type SubagentAction } from "@dev-anywhere/shared";
import { readDelegationEnvironment } from "./common/delegation-identity.js";
import { buildProxyProfilePaths } from "./common/paths.js";
import { requestSubagent, type SubagentReply } from "./common/service-control.js";

function print(result: SubagentReply) {
  console.log(JSON.stringify(result));
  if (result.error) process.exitCode = 1;
}

export function createSubagentCommand() {
  const fallbackId = randomUUID();
  const invalid = (requestId: string) =>
    print({ error: "子会话参数无效", code: "invalid_arguments", requestId, retryable: false });
  const root = new Command("subagent")
    .description("Manage child Agent sessions owned by this session")
    .configureOutput({ writeErr: () => invalid(fallbackId) })
    .option("--profile <name>", "Use an isolated local proxy profile");
  const sub = (kind: SubagentAction["kind"]) =>
    root
      .command(kind)
      .allowExcessArguments(false)
      .action(async (options, command: Command) => {
        const requestId = IdSchema.safeParse(options.requestId ?? fallbackId);
        if (!requestId.success) return invalid(fallbackId);
        const { profile } = command.optsWithGlobals<{ profile?: string }>();
        const { id, proxy, provider, cwd, name, plan, all, force } = options;
        const action = SubagentActionSchema.safeParse(
          kind === "create"
            ? { kind, proxyId: proxy, provider, cwd, name, plan }
            : kind === "targets"
              ? { kind, proxyId: proxy }
              : kind === "list"
                ? { kind, all }
                : { kind, sessionId: id, force },
        );
        if (!action.success) return invalid(requestId.data);
        let context;
        try {
          context = readDelegationEnvironment(process.env);
        } catch {
          return print({
            requestId: requestId.data,
            error: "请在已绑定的主控会话内执行",
            code: "invalid_identity",
            retryable: false,
          });
        }
        try {
          const socket = profile
            ? buildProxyProfilePaths(homedir(), profile).serviceControlPath
            : context.DEV_ANYWHERE_DELEGATE_SOCKET;
          const reply = await requestSubagent(socket, {
            requestId: requestId.data,
            action: action.data,
            sessionId: context.DEV_ANYWHERE_DELEGATE_SESSION,
            proof: context.DEV_ANYWHERE_DELEGATE_PROOF,
          });
          if (reply) return print(reply);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EPERM" || code === "EACCES") {
            return print({
              requestId: requestId.data,
              error:
                "无法连接本机 DEV Anywhere 服务 Socket（当前命令可能处于终端沙箱内，请在沙箱外执行）",
              code: "ipc_connect_denied",
              retryable: true,
            });
          }
          /* A lost reply never authorizes a second creation with a different id. */
        }
        print({
          requestId: requestId.data,
          error: "未收到服务确认，请使用同一请求 ID 查询或重试",
          code: "service_unavailable",
          retryable: true,
        });
      });
  sub("targets")
    .description("List reachable development machines and providers")
    .option("--proxy <proxyId>");
  sub("create")
    .description("Start a fresh JSON agent")
    .option("--provider <provider>")
    .option("--proxy <proxyId>")
    .option("--cwd <absPath>")
    .option("--name <name>")
    .option("--plan", "Restrict to planning", false)
    .option("--request-id <id>");
  sub("list")
    .description("List this session's children")
    .option("--all", "Include closed children", false);
  sub("close")
    .description("Close an owned child")
    .option("--id <sessionId>")
    .option("--force", "Also close a busy child", false);
  return root;
}
