---
name: da-delegate
description: Send tasks and files to DEV Anywhere Agent sessions explicitly named by session ID, or reply to a task received through DEV Anywhere. Use for user-directed delegation, parallel reviews, and feedback between Agent sessions.
---

# DEV Anywhere delegation

Use the local `dev-anywhere delegate` command. Start new tasks from a DEV Anywhere Agent session. Respect the user's scope and the receiving session's permissions in both modes.

`dev-anywhere delegate` connects to the local Proxy daemon socket outside the workspace. Run `dev-anywhere delegate` as a standalone command (do not chain other commands with `&&` or `;`), and when your command tool runs inside a terminal sandbox, invoke it outside the sandbox directly (such as `BypassSandbox: true` or escalated sandbox permissions) instead of failing inside the sandbox first.

## Choose a communication mode

`send` and `reply` both default to `--mode=collaborative`. Read the mode in each incoming header.

- **协作模式** (`collaborative`) treats the sender and recipient as peers. Independently check the code, data and assumptions. Raise concrete counterexamples, risks and better alternatives. If you disagree about a decision that affects the work, use `reply` to align with the sender before implementing it.
- **命令模式** (`--mode=directive`) executes an agreed instruction. Work directly within the specified scope, verify the result and report it. Ask the sender for clarification only when a hard blocker prevents progress.

## Send a task

1. Use the full ID of each session the user explicitly named, or the `sessionId` of a child session this session created with `dev-anywhere subagent create`. If an ID is missing, ask the user to copy it from the target session's **⋯ → 复制会话 ID** menu. A session name alone does not identify a recipient.
2. Share only the requested task, context and files. If the user names recipients without specifying a task or files, ask what to send.
3. Run `dev-anywhere delegate send --to=<session-id>`. Repeat `--to=<session-id>` for several explicitly named recipients. Pass plain text with `-m <text>` / `--message <text>`, the tool's stdin field, or a quoted shell here-document (`<<'TASK'`) with a delimiter absent from the message.
4. Check the JSON `deliveries` array for each target. A nonzero exit can accompany partial success. Track the returned `messageId` for matching replies.
5. Once `send` returns `delivered` and you expect a reply, end your turn immediately—incoming replies arrive automatically as new messages to your session. Never `sleep` or poll in a loop waiting for a reply, which keeps your turn busy and blocks delivery.

## Attach files

For both `send` and `reply`, always use `--file=<path>` for binaries, images, audio, videos, patches and large logs. Repeat it for multiple files. Never encode file contents as base64 or hex in the message body. Paths are resolved from the command's working directory and must point to regular files. Text is optional with attachments. Otherwise supply a nonempty message. The body limit is 32,768 characters.

```sh
dev-anywhere delegate send --to="$session_id" --file=changes.patch --file="test log.txt" <<'TASK'
Review the patch and check the failing test.
TASK
```

The recipient sees one local path per line immediately below the header. Read the files at those paths. Sessions on the same Proxy share the original paths, so keep the originals available. Across Proxies the attachment paths refer to copies saved on the recipient's machine.

## Receive and reply

In a delegated task, “ask me” and “report back to me” refer to the sending session. When the sender requests questions or blockers, use `dev-anywhere delegate reply` and wait for the answer before continuing the blocked work. Send the result back when requested.

Use the ID labeled `da-delegate 回复编号` in the header. Older headers label it `用 da-delegate 回复` or `回复凭据`. If the message or reply ID is ambiguous, ask which one to answer. Replies use the original recipient's local Proxy profile and can still be sent after that recipient session ends, without a session environment.

```sh
dev-anywhere delegate reply --message-id="$reply_id" --mode=directive --file=results.log <<'RESULT'
The requested checks passed. The log is attached.
RESULT
```

Match the `原消息` prefix in an incoming reply to the `messageId` returned for the original task. If more than one task matches, ask which task to associate with the result. Follow the user's directions on summarizing, waiting for other replies or continuing the exchange. Stop when the work is complete or the user asks to stop. Add recipients only when the user explicitly names them.

## Interpret delivery results

- `delivered` means the message was submitted to the target session. The recipient may still be working.
- `session_missing` means the session is unavailable. For a new task, check the ID with the user. For a reply, report that the original sender is unavailable and wait for a replacement task or an explicitly named recipient.
- `proxy_offline` means the target Proxy is offline. Report it and follow the user's instructions on retrying.
- `target_unavailable` means the session could not accept the message. Check the recipient's availability.
- `transfer_failed` means the transfer failed before submission. Check file availability and connectivity. Retry only the affected targets when appropriate.
- `delivery_unknown` means submission may already have happened. Report the uncertainty and check for a reply or confirm receipt before considering a retry. Never resend automatically.
