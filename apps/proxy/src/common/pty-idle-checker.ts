// A single deadline per working turn. Input arms it even if the CLI never echoes a byte.
// Refresh in place on legacy PTY output so noisy redraws do not allocate a timer per chunk.
export function createIdleChecker(onIdle: () => void) {
  let timer: NodeJS.Timeout | undefined;
  return {
    get pending(): boolean {
      return timer !== undefined;
    },
    refresh(): void {
      if (timer) {
        timer.refresh();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        onIdle();
      }, 3_000);
    },
    stop(): void {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
