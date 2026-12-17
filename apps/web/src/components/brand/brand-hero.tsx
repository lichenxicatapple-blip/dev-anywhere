// 桌面主 panel 的品牌欢迎区: Typewriter + 上下文副标题 (+ 可选 action)
// 横贯所有非 chat 空态, 让 funnel 过程中 brand 常驻, 只切 subtitle
import type { ReactNode } from "react";
import { SidebarToggle } from "@/components/shell/sidebar-toggle";
import { Typewriter } from "./typewriter";
import { BRAND_TEXTS } from "./constants";

interface Props {
  subtitle: string | null;
  action?: ReactNode;
}

export function BrandHero({ subtitle, action }: Props) {
  return (
    <div className="relative flex h-full w-full flex-col items-center justify-center gap-6 px-6 text-center">
      <SidebarToggle placement="corner" />
      <Typewriter texts={BRAND_TEXTS} className="text-2xl md:text-3xl font-bold" />
      {subtitle ? <p className="max-w-md text-sm text-muted-foreground">{subtitle}</p> : null}
      {action && <div>{action}</div>}
    </div>
  );
}
