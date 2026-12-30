import {
  createStore,
  useStore,
  type StateCreator,
  type StoreApi,
  type StoreMutatorIdentifier,
} from "zustand";

// A scope belongs to a slot, not a proxyId. Reopening an evicted machine gets a
// fresh scope even if an old request or a React cleanup still holds its actions.
export class ProxyStoreScope {
  private readonly cleanups = new Set<() => void>();

  isForeground() {
    return projection.current === this;
  }

  activate(project?: () => void) {
    const previous = projection.current;
    if (previous === this) return;
    // App subscribers (e.g. Voice Pilot) must see the new buckets immediately.
    // Session subscribers in turn must observe the new app selection.
    projection.current = this;
    project?.();
    for (const notify of listeners) notify(this, previous);
  }

  onDispose(cleanup: () => void) {
    this.cleanups.add(cleanup);
  }

  dispose() {
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.clear();
  }
}

const projection = { current: new ProxyStoreScope() };
const listeners = new Set<(next: ProxyStoreScope, previous: ProxyStoreScope) => void>();

// React and existing imperative callers see one foreground store. Dispatchers,
// async requests and warm PTYs retain the owning vanilla store directly. A
// background write never temporarily swaps a global or notifies UI subscribers.
export function createProxyStore<T>() {
  return (initializer: StateCreator<T, [], [StoreMutatorIdentifier, unknown][]>) => {
    const buckets = new WeakMap<ProxyStoreScope, StoreApi<T>>();
    function forScope(scope = projection.current): StoreApi<T> {
      const existing = buckets.get(scope);
      if (existing) return existing;
      const store = createStore<T>()(initializer);
      buckets.set(scope, store);
      const { devtools } = store as StoreApi<T> & { devtools?: { cleanup(): void } };
      scope.onDispose(() => {
        store.setState(store.getInitialState(), true);
        devtools?.cleanup();
      });
      return store;
    }

    const api: StoreApi<T> = {
      getState: () => forScope().getState(),
      getInitialState: () => forScope().getInitialState(),
      setState: (partial, replace?: boolean) => {
        if (replace) forScope().setState(partial as T, true);
        else forScope().setState(partial);
      },
      subscribe(listener) {
        let unsubscribe = forScope().subscribe(listener);
        const notify = (next: ProxyStoreScope, previous: ProxyStoreScope) => {
          unsubscribe();
          unsubscribe = forScope(next).subscribe(listener);
          listener(forScope(next).getState(), forScope(previous).getState());
        };
        listeners.add(notify);
        return () => {
          listeners.delete(notify);
          unsubscribe();
        };
      },
    };

    function useForeground<U>(selector: (state: T) => U) {
      return useStore(api, selector);
    }
    return Object.assign(useForeground, api, { forScope });
  };
}
