import { signedHeaders } from "./volcengine-signature.js";
import {
  createBundledDoubaoVoiceCapabilities,
  isValidDoubaoSpeaker,
  type VoiceCapabilities,
} from "@dev-anywhere/shared";
import { z } from "zod";
import type { StoredVoiceConfig } from "./config-store.js";

const HOST = "open.volcengineapi.com";
const QUERY = "Action=ListMegaTTSTrainStatus&Version=2023-11-07";
const TrainStatusResponse = z.object({
  ResponseMetadata: z.object({ Error: z.unknown().optional() }).optional(),
  Result: z.object({
    Statuses: z.array(
      z
        .object({
          SpeakerID: z.string().refine(isValidDoubaoSpeaker),
          State: z.enum(["Active", "Success"]),
          Alias: z.string().nullish().catch(undefined),
        })
        .optional()
        .catch(undefined),
    ),
  }),
});

export async function readVoiceCapabilities(
  {
    appId,
    openApiAccessKeyId: ak,
    openApiSecretKey: sk,
  }: Pick<StoredVoiceConfig, "appId" | "openApiAccessKeyId" | "openApiSecretKey">,
  {
    fetchImpl = fetch,
    now = new Date(),
    signal,
  }: { fetchImpl?: typeof fetch; now?: Date; signal?: AbortSignal } = {},
): Promise<VoiceCapabilities> {
  const capabilities = createBundledDoubaoVoiceCapabilities(now.getTime());
  if (!appId || !ak || !sk) return capabilities;
  try {
    const body = JSON.stringify({ AppID: appId });
    const timeout = AbortSignal.timeout(8000);
    const response = await fetchImpl(`https://${HOST}/?${QUERY}`, {
      method: "POST",
      headers: signedHeaders(
        { host: HOST, query: QUERY, service: "speech_saas_prod" },
        ak,
        sk,
        body,
        now,
      ),
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error("OpenAPI request failed");
    const json = TrainStatusResponse.parse(await response.json());
    if (json.ResponseMetadata?.Error) throw new Error("OpenAPI error");
    const seen = new Set(capabilities.voices.map(({ value }) => value));
    for (const status of json.Result.Statuses) {
      if (!status || seen.has(status.SpeakerID)) continue;
      const id = status.SpeakerID;
      seen.add(id);
      const alias = status.Alias?.trim();
      capabilities.voices.push({ value: id, label: alias || id, source: "custom" });
    }
  } catch {
    // Do not surface upstream error bodies, headers or signing credentials.
    capabilities.customVoicesUnavailable = true;
  }
  return capabilities;
}
