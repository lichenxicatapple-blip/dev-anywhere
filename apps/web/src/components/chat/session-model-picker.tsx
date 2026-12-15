import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Check, ChevronLeft, Search } from "lucide-react";
import type { SessionControlsState } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useMediaQuery } from "@/hooks/use-media-query";
import { supportedEffort, type SessionModel } from "@/lib/session-model";
import { ReasoningEffortSlider } from "./reasoning-effort-slider";

interface PickerProps {
  controls: SessionControlsState;
  anchorRef?: RefObject<HTMLButtonElement | null>;
  open: boolean;
  keyboardOpen?: boolean;
  disabled: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (modelId: string, reasoningEffort?: string) => Promise<void>;
}

interface ListProps {
  models: SessionModel[];
  selectedId?: string;
  disabled: boolean;
  onBack?: () => void;
  onSelect: (model: SessionModel) => void;
}

function ModelList({ models, selectedId, disabled, onBack, onSelect }: ListProps) {
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const filter = query.trim().toLowerCase();
  const visible = filter
    ? models.filter(
        (model) =>
          model.label.toLowerCase().includes(filter) || model.id.toLowerCase().includes(filter),
      )
    : models;
  const searchable = models.length >= 10;

  useLayoutEffect(() => {
    list.current
      ?.querySelector<HTMLElement>('[aria-pressed="true"]')
      ?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const row = element.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || filter) {
      element.scrollTop = 0;
      return;
    }
    // Popper resolves the available height after mount. Measure the unscaled scrollport.
    const revealSelection = () => {
      const top = row.offsetTop;
      const height = element.clientHeight;
      if (top < element.scrollTop || top + row.offsetHeight > element.scrollTop + height) {
        element.scrollTop = top - (height - row.offsetHeight) / 2;
      }
    };
    revealSelection();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealSelection);
    observer.observe(element);
    return () => observer.disconnect();
  }, [filter, selectedId]);

  return (
    <div data-slot="session-model-list" className="flex min-h-0 flex-col">
      {(onBack || searchable) && (
        <div className="mb-1 flex shrink-0 items-center gap-1 px-1">
          {onBack && (
            <button
              type="button"
              className="flex min-h-11 shrink-0 items-center gap-0.5 rounded-xl px-2 text-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onBack}
            >
              <ChevronLeft className="size-4" aria-hidden />
              返回
            </button>
          )}
          {searchable && (
            <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-xl bg-muted px-3 focus-within:ring-2 focus-within:ring-ring md:h-9">
              <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <input
                type="search"
                aria-label="搜索模型"
                placeholder="搜索模型…"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          )}
        </div>
      )}
      <div
        ref={list}
        className="dev-render-scroll relative min-h-0 overflow-y-auto overscroll-contain"
      >
        {visible.map((model) => {
          const checked = model.id === selectedId;
          return (
            <button
              type="button"
              data-slot="session-model-option"
              key={model.id}
              aria-label={model.label}
              aria-pressed={checked}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-60"
              disabled={disabled}
              onClick={() => onSelect(model)}
            >
              <span className="min-w-0 leading-5 [overflow-wrap:anywhere]">
                <span className="font-medium">{model.label}</span>
                {model.description && (
                  <span className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground">
                    {model.description}
                  </span>
                )}
              </span>
              {checked && <Check aria-hidden className="size-4 shrink-0 text-primary" />}
            </button>
          );
        })}
        {!visible.length && (
          <p className="p-4 text-center text-sm text-muted-foreground">没有匹配的模型</p>
        )}
      </div>
    </div>
  );
}

function ModelPanel({ controls, open, disabled, onSave, onOpenChange, keyboardOpen }: PickerProps) {
  const [browse, setBrowse] = useState(false);
  const [pending, setPending] = useState(false);
  const [choice, setChoice] = useState<{
    source: SessionControlsState;
    currentModelId: string;
    currentReasoningEffort?: string;
  }>();
  const selection = choice && (pending || choice.source === controls) ? choice : controls;
  const selected = controls.models.find((model) => model.id === selection.currentModelId);
  const level = selected && supportedEffort(selected, selection.currentReasoningEffort);
  const canAdjust = (selected?.reasoningEfforts?.length ?? 0) > 1;
  const locked = disabled || pending;

  async function select(model: SessionModel, effort?: string) {
    if (!open || locked) return;
    const multiple = (model.reasoningEfforts?.length ?? 0) > 1;
    if (multiple) setBrowse(false);
    else onOpenChange(false);
    if (model.id === selected?.id && effort === level?.value) return;

    if (multiple) {
      setChoice({ source: controls, currentModelId: model.id, currentReasoningEffort: effort });
      setPending(true);
    }
    try {
      await onSave(model.id, effort);
    } catch (error) {
      setChoice(choice);
      setBrowse(browse);
      toast.error(error instanceof Error ? error.message : "切换模型失败");
    } finally {
      setPending(false);
    }
  }

  if (!browse && canAdjust && selected?.reasoningEfforts && level) {
    return (
      <ReasoningEffortSlider
        key={selected.id}
        modelLabel={selected.label}
        options={selected.reasoningEfforts}
        value={level.value}
        showFocus={Boolean(keyboardOpen)}
        disabled={locked}
        onChange={(value) => void select(selected, value)}
        onBrowse={() => setBrowse(true)}
      />
    );
  }
  return (
    <ModelList
      models={controls.models}
      selectedId={selected?.id}
      disabled={locked}
      onBack={canAdjust ? () => setBrowse(false) : undefined}
      onSelect={(model) => void select(model, supportedEffort(model, level?.value)?.value)}
    />
  );
}

export function SessionModelPicker(props: PickerProps) {
  const desktop = useMediaQuery("(min-width: 768px)");
  const { open, onOpenChange, anchorRef } = props;
  // Keep Radix's exiting content intact, even if a new open interrupts its animation.
  const [previousOpen, setPreviousOpen] = useState(open);
  const [openEpoch, setOpenEpoch] = useState(0);
  const [keyboard, setKeyboard] = useState(Boolean(props.keyboardOpen));
  if (previousOpen !== open) {
    setPreviousOpen(open);
    if (open) {
      setOpenEpoch(openEpoch + 1);
      setKeyboard(Boolean(props.keyboardOpen));
    }
  }
  const [snapshot, setSnapshot] = useState(props.controls);
  if (open && snapshot !== props.controls) setSnapshot(props.controls);
  const panel = (
    <ModelPanel key={openEpoch} {...props} controls={snapshot} keyboardOpen={keyboard} />
  );
  const common = {
    "aria-describedby": undefined,
    "data-slot": "session-model-picker",
    inert: !open,
    onKeyDownCapture: () => setKeyboard(true),
    onPointerDownCapture: () => setKeyboard(false),
    onOpenAutoFocus(event: Event) {
      event.preventDefault();
      const surface = event.currentTarget as HTMLElement;
      if (!surface.contains(document.activeElement)) surface.focus({ preventScroll: true });
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        (event.currentTarget as HTMLElement).contains(active)
      )
        anchorRef?.current?.focus({ preventScroll: true });
    },
  };
  if (desktop) {
    return (
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLButtonElement>} />
        <PopoverContent
          {...common}
          aria-label="选择模型"
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          className="flex max-h-[min(27rem,var(--radix-popover-content-available-height,75dvh))] w-[19rem] flex-col rounded-2xl border-border p-2 shadow-lg"
        >
          {panel}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        {...common}
        side="bottom"
        showCloseButton={false}
        className="max-h-[min(78dvh,32rem)] gap-2 rounded-t-2xl px-3 pt-2 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))]"
      >
        <span
          aria-hidden
          className="mx-auto h-1 w-10 shrink-0 rounded-full bg-muted-foreground/30"
        />
        <SheetTitle className="sr-only">选择模型</SheetTitle>
        {panel}
      </SheetContent>
    </Sheet>
  );
}
