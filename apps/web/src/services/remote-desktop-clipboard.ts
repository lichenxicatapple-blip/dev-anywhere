import { validDesktopText } from "@dev-anywhere/shared";

// One object per explicit opt-in. Never read the system clipboard. Only a paste
// event or a successfully completed write establishes a known local value.
export class DesktopClipboard {
  private local?: string;
  private latest?: string;
  private dirty = false;
  private writing = false;
  private disposed = false;
  private revision = 0;

  constructor(
    readonly id: number,
    private readonly notify: (pending: boolean) => void,
  ) {}

  receive(text: string) {
    if (this.disposed || !validDesktopText(text)) return;
    this.latest = text;
    this.dirty = true;
    this.revision++;
    this.notify(false);
    void this.copy();
  }

  async copy() {
    if (this.disposed || this.writing || !this.latest) return;
    const text = this.latest,
      revision = this.revision;
    this.writing = true;
    try {
      await navigator.clipboard.writeText(text);
      if (this.disposed) return;
      if (revision !== this.revision) {
        // A newer remote copy is still waiting for a browser write. A native
        // paste, on the other hand, has already supplied a newer local value.
        if (this.latest) this.local = text;
        return;
      }
      this.local = text;
      this.dirty = false;
      this.latest = undefined;
      this.notify(false);
    } catch {
      if (!this.disposed && revision === this.revision) this.notify(true);
    } finally {
      this.writing = false;
      if (revision !== this.revision && !this.disposed && this.latest) void this.copy();
    }
  }

  // If Safari declined a write, pasting the unchanged old local text would
  // overwrite a newer remote copy. Use Command-V on the host in that case.
  pasteRemote(text: string) {
    if (this.dirty && this.local === text) return true;
    this.dismiss();
    this.local = text;
    this.dirty = false;
    return false;
  }

  dismiss() {
    this.revision++;
    this.latest = undefined;
    this.notify(false);
  }
  dispose() {
    this.disposed = true;
    this.local = undefined;
    this.dirty = false;
    this.dismiss();
  }
}
