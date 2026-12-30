import type { ActiveSessionLayoutChange, PreviewScope } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import { proxyContext, type ProxyContext } from "./proxy-context";
import { useAppStore } from "@/stores/app-store";
import type { RelayClient } from "./relay-client";
import { samePreviewScope } from "./preview-scope";

type LayoutRelay = Pick<RelayClient, "getPreviewScope" | "updateSessionLayout" | "sendControl">;

// The sidebar and the full-page list share one queue. Serialize dependent
// edits (e.g. create then rename) while showing all of them immediately.
export function submitSessionLayoutChange(
  relay: LayoutRelay | null,
  change: ActiveSessionLayoutChange,
) {
  const scope = relay?.getPreviewScope();
  const ctx = relay && proxyContext(relay);
  if (
    !relay ||
    !scope ||
    !ctx ||
    !ctx.isForeground() ||
    useAppStore.getState().proxySwitchTarget ||
    !current(relay, scope, ctx) ||
    !ctx.session.getState().sessionListLoaded
  ) {
    toast.error("请先连接开发机");
    return;
  }
  const state = ctx.session.getState();
  const pendingLayoutChanges = [...state.pendingLayoutChanges, change];
  ctx.session.setState({ pendingLayoutChanges });
  if (pendingLayoutChanges.length === 1) void flush(relay, scope, ctx);
}

function current(relay: LayoutRelay, scope: PreviewScope, ctx: ProxyContext) {
  const active = relay.getPreviewScope();
  const { selectedProxyId, connected, proxyOnline } = ctx.connection.getState();
  const { layoutBindingId } = ctx.session.getState();
  return (
    !!active &&
    samePreviewScope(active, scope) &&
    selectedProxyId === scope.proxyId &&
    connected &&
    proxyOnline &&
    (!layoutBindingId || layoutBindingId === scope.bindingId)
  );
}

async function flush(relay: LayoutRelay, scope: PreviewScope, ctx: ProxyContext) {
  for (;;) {
    const change = ctx.session.getState().pendingLayoutChanges[0];
    if (!change) return;
    try {
      const result = await relay.updateSessionLayout(scope, change);
      const state = ctx.session.getState();
      if (state.pendingLayoutChanges[0] !== change) return;
      if (!current(relay, scope, ctx)) {
        ctx.session.setState({ pendingLayoutChanges: [] });
        return;
      }
      ctx.session.setState({
        ...(result.revision >= state.layoutRevision && {
          sessionLayout: result.layout,
          layoutRevision: result.revision,
        }),
        pendingLayoutChanges: state.pendingLayoutChanges.slice(1),
      });
      if (!result.success && ctx.isForeground()) toast.error(result.error ?? "无法保存会话布局");
    } catch (error) {
      if (ctx.session.getState().pendingLayoutChanges[0] !== change) return;
      // A timeout may have crossed the commit point. Query the authority
      // instead of replaying a stale chain of edits on a different base.
      ctx.session.setState({ pendingLayoutChanges: [] });
      if (current(relay, scope, ctx)) {
        if (ctx.isForeground())
          toast.error(error instanceof Error ? error.message : "无法保存会话布局");
        relay.sendControl({ type: "session_list_request" });
      }
      return;
    }
  }
}
