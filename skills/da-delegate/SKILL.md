---
name: da-delegate
description: Send a task to DEV Anywhere Agent sessions explicitly named by session ID, or reply to a task received through DEV Anywhere. Use for user-directed delegation, parallel reviews, and feedback between active Agent sessions.
---

# DEV Anywhere delegation

Use the local `dev-anywhere delegate` command. Start new tasks from a DEV Anywhere Agent session. Pass the message body on standard input.

## Send a task

1. Use the full ID of each session the user explicitly named. If an ID is missing, tell the user to open the target session's **⋯ → 复制会话 ID** menu in DEV Anywhere and paste the ID here. A session name alone does not identify a recipient.
2. Use the task in the user's instruction as the message body. If the user gives targets but no task, ask what they want those Agents to do. Pass only the context they asked you to share.
3. Use `dev-anywhere delegate send --to=<session-id>` with the task on stdin. For several explicitly named recipients, repeat `--to=<session-id>`. Use the tool's argument and stdin fields when available, or use a quoted shell here-document with a delimiter absent from the message.
4. Read the JSON `deliveries` array and report each target's result. A nonzero exit can accompany partial success. `delivered` means the message was submitted to the target session. Track the returned `messageId` when coordinating replies.

For `session_missing`, ask the user to check the ID or choose another active session. For `proxy_offline`, report the offline target and follow the user's instructions on retrying. For `target_unavailable`, report that the session could not receive the message. For `delivery_unknown`, report that delivery could not be verified; check for a reply before considering another send.

## Receive and reply

For an incoming task, do what the message requests within the current session's permissions. In the task, “ask me” and “report back to me” refer to the sending session. When the sender asks you to report questions or blockers, send them with `dev-anywhere delegate reply`, then end the turn and wait for the sender's answer. This also applies during planning. Send the final result back when the task or the user's coordination instructions call for it.

For an incoming reply, match the `原消息` prefix to the `messageId` returned when you sent the original task. If more than one task matches, ask which task to associate with the result. Follow the user's directions about summarizing, waiting for other replies, or continuing the exchange. End the exchange when the requested work is complete or the user asks to stop. Add a new recipient only when the user explicitly names it.

To send a reply, use the ID labeled `da-delegate 回复编号` in the message header. Older headers label it `用 da-delegate 回复` or `回复凭据`. Pass it to `dev-anywhere delegate reply --message-id=<reply-id>` with the reply body on stdin. If you cannot identify the message to answer or its reply ID, ask the user which message to answer.

The reply ID routes to the original sending session. If a reply returns `session_missing`, tell the user the original session is unavailable. Wait for a new task from the replacement session or for the user to explicitly name a new recipient.
