import type { VoiceCapabilities } from "@dev-anywhere/shared";
import type { StoredVoiceConfig } from "./config-store.js";
import { readVoiceCapabilities } from "./capabilities.js";
import { createDoubaoVoiceConfigTester, type VoiceConfigTester } from "./config-test.js";
import type { VoiceSocketFactory } from "./volcengine-socket.js";
import { ArkCleaner } from "./ark-cleaner.js";

export interface VoiceProvider {
  socketFactory?: VoiceSocketFactory;
  createCleaner(config: StoredVoiceConfig): ArkCleaner;
  readCapabilities: (config: StoredVoiceConfig, signal?: AbortSignal) => Promise<VoiceCapabilities>;
  testConfig: VoiceConfigTester["test"];
}

export function createDoubaoVoiceProvider(
  options: {
    socketFactory?: VoiceSocketFactory;
    configTester?: VoiceConfigTester;
    fetchImpl?: typeof fetch;
  } = {},
): VoiceProvider {
  const tester =
    options.configTester ?? createDoubaoVoiceConfigTester({ socketFactory: options.socketFactory });
  return {
    socketFactory: options.socketFactory,
    createCleaner: (config) => new ArkCleaner(config, options.fetchImpl),
    readCapabilities: (config, signal) =>
      readVoiceCapabilities(config, { fetchImpl: options.fetchImpl, signal }),
    testConfig: (config, signal) => tester.test(config, signal),
  };
}
