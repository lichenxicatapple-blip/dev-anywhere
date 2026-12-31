import type { ProviderId, PtySemanticState } from "@dev-anywhere/shared";
import type { IpcMessage } from "../ipc/ipc-protocol.js";
import {
  appendPtySemanticTextTail,
  type extractOscSignals,
  extractTextSignals,
} from "./osc-extractor.js";
import { shouldReleaseTextApprovalOnInput } from "./pty-approval-state.js";
import { createIdleChecker } from "./pty-idle-checker.js";
import { Osc7501Tracker, type PtyProgramStatusOptions } from "./pty-program-status.js";
import {
  decidePtySemanticTransition,
  isPtyInterruptInput,
  shouldStartPtyTurnOnInput,
} from "./pty-semantic-machine.js";

export type PtySemanticMeta = Pick<
  Extract<IpcMessage, { type: "pty_semantic_event" }>,
  "title" | "tool" | "source"
>;

/** Shared by hosted and local PTYs. Once activated, OSC 7501 owns output-side transitions. */
export class PtySemanticTracker {
  private readonly osc7501 = new Osc7501Tracker();
  private state: PtySemanticState = "turn_complete";
  private meta?: PtySemanticMeta;
  private textTail = "";
  private textApprovalWaitActive = false;
  approvalWaiting = false;
  private readonly idleChecker = createIdleChecker(() => {
    if (this.state === "approval_wait" || this.approvalWaiting) return;
    if (this.osc7501.isActive && this.osc7501.semanticState !== "turn_complete") return;
    this.transition("turn_complete", { source: "idle_timeout" });
  });

  constructor(
    private readonly provider: ProviderId,
    private readonly emit: (state: PtySemanticState, meta?: PtySemanticMeta) => void,
    private readonly emitTitle: (title: string) => void,
  ) {}

  programStatus(onQueryResponse: (data: string) => void): PtyProgramStatusOptions {
    return {
      tracker: this.osc7501,
      onQueryResponse,
      getCurrentState: () => (this.meta?.source === "idle_timeout" ? null : this.state),
      // xterm parses writes asynchronously. Apply the result here even if no more bytes arrive.
      onStatus: ({ state, meta }) =>
        this.transition(state, state === "turn_complete" ? { source: "authoritative" } : meta),
    };
  }

  onInput(data: string): void {
    if (
      shouldStartPtyTurnOnInput(this.state, data) ||
      (!this.osc7501.isActive &&
        this.textApprovalWaitActive &&
        shouldReleaseTextApprovalOnInput(data))
    ) {
      this.transition("working");
    } else if (
      !this.osc7501.isActive &&
      this.state !== "approval_wait" &&
      isPtyInterruptInput(data)
    ) {
      // A hook can start a turn without Enter or veto an earlier timeout.
      // Retry after the interrupt without announcing a new working turn.
      this.idleChecker.refresh();
    }
  }

  onOutput(data: string, oscSignal: ReturnType<typeof extractOscSignals>): void {
    if (oscSignal?.title) this.emitTitle(oscSignal.title);
    if (this.osc7501.isActive) return;
    if (this.state === "working" || this.idleChecker.pending) this.idleChecker.refresh();
    this.textTail = appendPtySemanticTextTail(this.textTail, data);
    const textSignal = oscSignal ? null : extractTextSignals(this.textTail, this.provider);
    if (textSignal?.state === "approval_wait") {
      this.textApprovalWaitActive = true;
      this.textTail = "";
    }
    if (textSignal?.title) this.emitTitle(textSignal.title);
    const decision = decidePtySemanticTransition({
      currentState: this.state,
      signal: oscSignal ?? textSignal,
      sessionStateIsWaitingApproval: this.approvalWaiting,
      allowTitleOnlyApprovalRelease: !this.textApprovalWaitActive && !this.approvalWaiting,
    });
    if (!decision.emit) return;
    this.transition(
      decision.nextState,
      oscSignal?.state === "turn_complete"
        ? { ...decision.meta, source: "authoritative" }
        : decision.meta,
    );
  }

  replay(includeIdle = true): void {
    if (includeIdle || this.state !== "turn_complete") this.emit(this.state, this.meta);
  }

  stop(): void {
    this.idleChecker.stop();
  }

  private transition(state: PtySemanticState, meta?: PtySemanticMeta): void {
    this.state = state;
    this.meta = meta;
    if (state !== "approval_wait" || this.osc7501.isActive) this.textApprovalWaitActive = false;
    if (state === "working" && this.osc7501.semanticState === "turn_complete") {
      this.idleChecker.refresh();
    } else {
      this.idleChecker.stop();
    }
    this.emit(state, meta);
  }
}
