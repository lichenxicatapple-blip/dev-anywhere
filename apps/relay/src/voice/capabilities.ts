import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createBundledBailianVoiceCapabilities,
  isQwenPlusCustomVoice,
  QWEN_TTS_PLUS,
  type VoiceCapabilities,
  type VoiceOption,
} from "@dev-anywhere/shared";
import { bailianTtsBaseUrl } from "./bailian-endpoints.js";
import type { StoredVoiceConfig } from "./config-store.js";

export interface VoiceCapabilitiesProvider {
  read: (config: StoredVoiceConfig) => Promise<VoiceCapabilities>;
}

interface BailianVoiceCapabilitiesProviderOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  baseUrl?: string;
  dataDir?: string;
  now?: () => number;
}

interface CustomVoice {
  voice_id?: string;
  target_model?: string;
  status?: string;
  voice_prompt?: string;
}

const PAGE_SIZE = 100;
const MAX_VOICES = 1000;

// The alias belongs to the local VoiceCloner installation. Bailian only knows the ID.
function readBeijingAliases(dataDir?: string): Map<string, string> {
  const aliases = new Map<string, string>();
  if (!dataDir) return aliases;
  const file = join(dataDir, "voice-aliases.json");
  if (!existsSync(file)) return aliases;
  try {
    const entries = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [name, id] of Object.entries(entries)) {
      if (name.trim() && typeof id === "string" && isQwenPlusCustomVoice(id)) {
        aliases.set(id, name.trim());
      }
    }
  } catch {
    // Invalid local aliases must not block the account catalog.
    return aliases;
  }
  return aliases;
}

function customVoiceOption(
  voice: CustomVoice,
  aliases: Map<string, string>,
): VoiceOption | undefined {
  const id = voice?.voice_id;
  if (typeof id !== "string" || voice.status !== "OK" || !isQwenPlusCustomVoice(id)) return;
  if (voice.target_model && voice.target_model !== QWEN_TTS_PLUS) return;
  const name = aliases.get(id) ?? id.slice(QWEN_TTS_PLUS.length + 1);
  return {
    value: id,
    label: [name, "自定义", voice.voice_prompt].filter(Boolean).join(" · "),
    model: QWEN_TTS_PLUS,
    source: "custom",
  };
}

export function createBailianVoiceCapabilitiesProvider(
  options: BailianVoiceCapabilitiesProviderOptions = {},
): VoiceCapabilitiesProvider {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;

  return {
    async read(config) {
      const bundled = createBundledBailianVoiceCapabilities(now());
      const custom = new Map<string, VoiceOption>();
      const aliases = readBeijingAliases(config.region === "cn" ? options.dataDir : undefined);
      if (!config.apiKey) {
        for (const [value, name] of aliases) {
          bundled.ttsVoices.push({
            value,
            label: `${name} · 自定义 · 待验证`,
            model: QWEN_TTS_PLUS,
            source: "custom",
          });
        }
        return bundled;
      }
      try {
        const base = bailianTtsBaseUrl(config.region, options.baseUrl);
        const signal = AbortSignal.timeout(8000);
        for (let page = 0; page * PAGE_SIZE < MAX_VOICES; page++) {
          const response = await fetchImpl(`${base}/services/audio/tts/customization`, {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "voice-enrollment",
              input: { action: "list_voice", page_size: PAGE_SIZE, page_index: page },
            }),
          });
          if (!response.ok) throw new Error("音色列表请求失败");
          const payload = (await response.json()) as { output?: { voice_list?: CustomVoice[] } };
          const list = payload.output?.voice_list;
          if (!Array.isArray(list)) throw new Error("音色列表格式无效");
          for (const voice of list) {
            const option = customVoiceOption(voice, aliases);
            if (option) custom.set(option.value, option);
          }
          if (list.length < PAGE_SIZE) break;
        }
      } catch {
        bundled.customVoicesUnavailable = true;
      }

      bundled.ttsVoices.push(...custom.values());
      return bundled;
    },
  };
}
