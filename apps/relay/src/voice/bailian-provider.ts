import { createStreamingTtsClient } from "./bailian-streaming-tts.js";
import {
  createBailianAsrClient,
  type BailianAsrClient,
  type BailianAsrConfig,
} from "./bailian-asr.js";
import {
  createBailianTtsClient,
  type BailianTtsClient,
  type BailianTtsConfig,
} from "./bailian-tts.js";
import {
  createBailianVoiceCapabilitiesProvider,
  type VoiceCapabilitiesProvider,
} from "./capabilities.js";
import { createBailianVoiceConfigTester, type VoiceConfigTester } from "./config-test.js";
import type { StoredVoiceConfig } from "./config-store.js";
import type { VoiceProviderAdapter } from "./provider.js";

interface BailianVoiceProviderOptions {
  dataDir?: string;
  ttsBaseUrl?: string;
  asrClientFactory?: (config: BailianAsrConfig) => BailianAsrClient;
  ttsClientFactory?: (config: BailianTtsConfig) => BailianTtsClient;
  capabilitiesProvider?: VoiceCapabilitiesProvider;
  configTester?: VoiceConfigTester;
}

function requireApiKey(config: StoredVoiceConfig): string {
  if (!config.apiKey) throw new Error("Voice provider is not configured");
  return config.apiKey;
}

export function createBailianVoiceProvider(
  options: BailianVoiceProviderOptions = {},
): VoiceProviderAdapter {
  const asrClientFactory = options.asrClientFactory ?? createBailianAsrClient;
  const ttsClientFactory =
    options.ttsClientFactory ??
    ((config: BailianTtsConfig) => createBailianTtsClient(config, { baseUrl: options.ttsBaseUrl }));
  const capabilitiesProvider =
    options.capabilitiesProvider ??
    createBailianVoiceCapabilitiesProvider({
      baseUrl: options.ttsBaseUrl,
      dataDir: options.dataDir,
    });
  const configTester =
    options.configTester ??
    createBailianVoiceConfigTester({
      asrClientFactory,
      ttsClientFactory,
    });

  return {
    id: "aliyun-bailian",
    createAsrClient(config, clientOptions) {
      return asrClientFactory({
        apiKey: requireApiKey(config),
        region: config.region,
        model: config.asrModel,
        sampleRate: clientOptions.sampleRate,
        language: clientOptions.language,
      });
    },
    createTtsClient(config, clientOptions) {
      const create =
        options.ttsClientFactory ??
        ((params: BailianTtsConfig) =>
          createStreamingTtsClient(params, { baseUrl: options.ttsBaseUrl }));
      return create({
        apiKey: requireApiKey(config),
        region: config.region,
        model: config.ttsModel,
        voice: config.ttsVoice,
        sampleRate: clientOptions.sampleRate,
      });
    },
    readCapabilities(config) {
      return capabilitiesProvider.read(config);
    },
    testConfig(config) {
      return configTester.test(config);
    },
  };
}
