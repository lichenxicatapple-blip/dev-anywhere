import type { CursorAnswer, CursorPrompt } from "@dev-anywhere/shared";

type RpcId = string | number;

export interface ExtensionDecision {
  cancelled?: boolean;
  answer?: CursorAnswer;
}

export type ExtensionHandler = (request: {
  requestId: RpcId;
  sessionId: string;
  prompt: CursorPrompt;
  signal: AbortSignal;
}) => Promise<ExtensionDecision> | ExtensionDecision;

export interface Interaction {
  prompt: CursorPrompt;
  result: (decision: ExtensionDecision) => Record<string, unknown>;
}

// Server requests have their own ID namespace. Cancelling one must also withdraw
// its local approval, even when the remote end has already closed the request.
export class InteractiveRequests<Permission = never> {
  private readonly pending = new Map<
    RpcId,
    {
      controller: AbortController;
      replyCancelled?: () => void;
      permission?: Permission;
    }
  >();

  constructor(private readonly handle?: ExtensionHandler) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  get enabled(): boolean {
    return Boolean(this.handle);
  }

  permission(id: RpcId): Permission | undefined {
    return this.pending.get(id)?.permission;
  }

  begin(id: RpcId, replyCancelled?: () => void, permission?: Permission) {
    this.cancel(id);
    const controller = new AbortController();
    this.pending.set(id, { controller, replyCancelled, permission });
    return {
      signal: controller.signal,
      finish: () => !controller.signal.aborted && this.pending.delete(id),
    };
  }

  async ask(
    id: RpcId,
    sessionId: string,
    interaction: Interaction,
    respond: (result: Record<string, unknown>) => void,
  ): Promise<void> {
    const cancel = () => respond(interaction.result({ cancelled: true }));
    if (!this.handle) return cancel();
    const { signal, finish } = this.begin(id, cancel);
    let decision: ExtensionDecision;
    try {
      decision = await this.handle({
        requestId: id,
        sessionId,
        prompt: interaction.prompt,
        signal,
      });
    } catch {
      decision = { cancelled: true };
    }
    if (finish()) respond(interaction.result(decision));
  }

  cancel(id: unknown, reply = false): void {
    if (typeof id !== "string" && typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.controller.abort();
    if (reply) pending.replyCancelled?.();
  }

  cancelAll(reply = false): void {
    for (const id of this.pending.keys()) this.cancel(id, reply);
  }
}
