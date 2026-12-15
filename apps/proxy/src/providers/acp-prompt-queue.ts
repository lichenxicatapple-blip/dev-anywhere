import { SessionControlError } from "../common/session-control-error.js";
// A native compact uses session/prompt on the same queue as chat. Count jobs
// synchronously so a second control cannot slip in before the first microtask.
export class AcpPromptQueue {
  private tail = Promise.resolve();
  private queued = 0;
  private hasConversationHistory: boolean;

  constructor(
    resumeSessionId: string | undefined,
    private readonly run: (text: string, compact: boolean) => Promise<boolean>,
  ) {
    this.hasConversationHistory = Boolean(resumeSessionId);
  }

  get busy() {
    return this.queued > 0;
  }

  enqueue(text: string, compact = false): void {
    this.queued++;
    this.tail = this.tail.then(async () => {
      try {
        const completed = await this.run(text, compact);
        if (!compact && completed) this.hasConversationHistory = true;
      } finally {
        this.queued--;
      }
    });
  }

  async compact(supported: boolean, blocked: boolean): Promise<void> {
    if (!supported) throw new SessionControlError("当前会话不支持压缩上下文");
    if (this.busy || blocked) throw new SessionControlError("请在会话空闲时压缩上下文");
    if (!this.hasConversationHistory) throw new SessionControlError("当前还没有可压缩的对话历史");
    this.enqueue("/compact", true);
  }
}
