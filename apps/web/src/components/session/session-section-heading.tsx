const sections = {
  active: { label: "活跃会话", tint: "bg-[#7089a6]/12" },
  terminal: { label: "终端", tint: "bg-[#548c80]/12" },
  preview: { label: "预览", tint: "bg-[#9983aa]/12" },
} as const;

export function SessionSectionHeading({
  section,
  count,
  id,
}: {
  section: keyof typeof sections;
  count: number;
  id?: string;
}) {
  const { label, tint } = sections[section];
  return (
    <h3
      id={id}
      data-slot={`${section}-section-header`}
      className={`mt-2 flex items-baseline gap-1.5 px-4 py-1.5 text-sm font-semibold text-foreground ${tint}`}
    >
      {label}
      {count > 0 && <span className="font-normal tabular-nums text-foreground/70">· {count}</span>}
    </h3>
  );
}
