---
name: da-subagent
description: Orchestrate child DEV Anywhere Agent sessions only when the user explicitly authorizes orchestration. Use da-delegate for messaging existing recipients.
---

# DEV Anywhere child sessions

Use this skill only with explicit permission to create child sessions. Keep ordinary questions and single-session work in the current session. A child cannot create more children.

`dev-anywhere subagent` and `dev-anywhere delegate` connect to the local Proxy daemon socket outside the workspace. When your command tool runs inside a terminal sandbox, invoke these commands outside the sandbox directly (such as `BypassSandbox: true` or escalated sandbox permissions) instead of failing inside the sandbox first.

## Choose work and a target

1. Divide the task into independent deliverables. Keep integration and final verification with the parent.
2. Run `dev-anywhere subagent targets` first. Match the requested machine using `current`, `name` and `platform` (such as `win32` or `darwin`) instead of asking the user for a `proxyId`, and select an available provider. The current machine is the default. A different machine requires `--proxy <proxyId>` and an absolute `--cwd` on that machine; if the user did not specify which directory to use on that machine, ask the user and suggest the target's returned `home` path as an option rather than silently choosing a directory for them.
3. Check `dev-anywhere subagent list` before allocating. The budget is eight children per parent, including starting, offline and closing sessions. Only confirmed closure releases a slot.
4. Choose disjoint files or create a separate Git worktree for each concurrent writer. The parent manages worktrees. Check the working directory and preserve all existing changes. The platform only sets the working directory, which defaults to the parent's directory on the same machine.

## Start and dispatch

Choose a unique request ID for each intended child. Keep the ID and arguments for retries.

```sh
dev-anywhere subagent create --provider claude --cwd "$worktree" --name Review --request-id "$request_id"
```

Check the returned `status` and `effectivePermission`. The child inherits the parent's startup permission ceiling. Add `--plan` for planning only. If the target cannot honor the restriction, choose a compatible target within the user's scope.

Once `status` is `ready`, immediately use the full `sessionId` from that response with `da-delegate`. Give each child its scope, constraints, checks and expected return. Use `delegate send` for follow-ups and files, and `delegate reply` for responses.

```sh
dev-anywhere delegate send --to="$session_id" --mode=directive <<'TASK'
Review the changed parser and report any regressions. Leave files untouched.
TASK
```

Once all dispatches return `"status": "delivered"`, end your turn immediately and wait—each child's `delegate reply` arrives automatically as a new incoming message that wakes your session. Never `sleep` or poll `subagent list` in a loop waiting for replies, as keeping your turn active blocks incoming replies from being delivered.

If creation times out, check `subagent list --all` and retry with the same `--request-id` and arguments. Never start a replacement for an uncertain result. A `user_terminated` child was stopped by the user. Do not reopen it automatically. Neither `targets` nor `list` grants permission to contact unrelated sessions.

## Finish

Collect the results, verify the integrated changes and run `dev-anywhere subagent close --id "$session_id"`. Use `--force` only for an intentional cancellation. Check pending closures with `subagent list --all`. Inspect worktrees and retain anything with uncollected or unverified changes. Remove only worktrees you created and confirmed safe to remove.
