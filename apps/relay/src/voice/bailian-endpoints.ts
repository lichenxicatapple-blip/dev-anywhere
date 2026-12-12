export type BailianRegion = "cn" | "intl";

const BAILIAN_HOSTS: Record<BailianRegion, string> = {
  cn: "wss://dashscope.aliyuncs.com",
  intl: "wss://dashscope-intl.aliyuncs.com",
};

export function bailianRealtimeUrl(region: BailianRegion, model?: string): string {
  const url = `${BAILIAN_HOSTS[region]}/api-ws/v1/realtime`;
  return model ? `${url}?model=${encodeURIComponent(model)}` : url;
}

export function bailianTtsBaseUrl(region: BailianRegion, beijingBaseUrl?: string): string {
  if (region === "intl") return "https://dashscope-intl.aliyuncs.com/api/v1";
  if (!beijingBaseUrl) return "https://dashscope.aliyuncs.com/api/v1";
  const url = new URL(beijingBaseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("DASHSCOPE_TTS_BASE_URL 必须是 HTTPS 服务地址");
  }
  return url.href.replace(/\/+$/, "");
}
