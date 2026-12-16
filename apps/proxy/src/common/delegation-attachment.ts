import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

const invalidPath = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Resolve only local IPC inputs. No path received from Relay is ever opened. */
export function delegationAttachmentPath(absolute: string): string {
  if (!isAbsolute(absolute)) throw new Error("委派文件需要绝对路径");
  if (invalidPath.test(absolute)) throw new Error("附件路径不能包含换行或控制字符");
  const path = realpathSync(absolute);
  if (invalidPath.test(path)) throw new Error("附件路径不能包含换行或控制字符");
  if (!statSync(path).isFile()) throw new Error(`附件必须是普通文件 ${path}`);
  return path;
}
