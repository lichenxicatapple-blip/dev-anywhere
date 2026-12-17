import { existsSync, readFileSync } from "node:fs";
import {
  ActiveSessionLayoutSchema,
  applyActiveSessionLayoutChange,
  normalizeActiveSessionLayout,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
} from "@dev-anywhere/shared";
import { atomicWriteFileSync } from "../common/atomic-write.js";
import { serviceLogger } from "../common/logger.js";

// Keep the order of live PTYs awaiting their authenticated IPC handover on
// disk. Only currently attached sessions are advertised or editable.
export class SessionLayout {
  private layout: ActiveSessionLayout = normalizeActiveSessionLayout(undefined, []);
  private attached: string[] = [];
  private revision = Date.now();
  private loadFailed = false;

  constructor(private readonly path?: string) {
    if (!path || !existsSync(path)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      const direct = ActiveSessionLayoutSchema.safeParse(parsed);
      if (direct.success) {
        this.layout = direct.data;
        return;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        "pinnedOrder" in parsed
      ) {
        const withoutPinnedOrder = { ...(parsed as Record<string, unknown>) };
        delete withoutPinnedOrder.pinnedOrder;
        const recovered = ActiveSessionLayoutSchema.safeParse(withoutPinnedOrder);
        if (recovered.success) {
          this.layout = recovered.data;
          serviceLogger.warn(
            { error: direct.error.message },
            "Recovered session layout after discarding invalid pinnedOrder",
          );
          return;
        }
      }
      this.loadFailed = true;
      serviceLogger.warn(
        { error: direct.error.message },
        "Could not load session layout; preserving disk file until explicit update",
      );
    } catch (error) {
      this.loadFailed = true;
      serviceLogger.warn(
        { error: String(error) },
        "Could not load session layout; preserving disk file until explicit update",
      );
    }
  }

  snapshot() {
    return {
      revision: this.revision,
      layout: normalizeActiveSessionLayout(this.layout, this.attached),
    };
  }

  reconcile(attached: string[], reconnecting: string[]) {
    this.attached = attached;
    const next = normalizeActiveSessionLayout(this.layout, [...attached, ...reconnecting]);
    this.advance();
    if (JSON.stringify(next) === JSON.stringify(this.layout)) return;
    this.layout = next;
    if (this.loadFailed) return;
    // Failed housekeeping must never break session creation or termination.
    try {
      this.write(next);
    } catch (error) {
      serviceLogger.warn({ error: String(error) }, "Could not save active session membership");
    }
  }

  update(change: ActiveSessionLayoutChange): boolean {
    if (!applyActiveSessionLayoutChange(this.snapshot().layout, change)) return false;
    const next = applyActiveSessionLayoutChange(this.layout, change);
    if (!next) return false;
    this.write(next);
    this.loadFailed = false;
    this.layout = next;
    this.advance();
    return true;
  }

  private advance() {
    // Also order distinct edits in the same millisecond for clients that
    // receive a session_list broadcast before a previous acknowledgement.
    this.revision = Math.max(Date.now(), this.revision + 1);
  }

  private write(layout: ActiveSessionLayout) {
    if (this.path)
      atomicWriteFileSync(this.path, JSON.stringify(layout, null, 2), {
        ensureDir: true,
        mode: 0o600,
      });
  }
}
