import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const CORTEX_DRIVER_KIND = ProviderDriverKind.make("cortex");
export const CORTEX_DEFAULT_MODEL = "auto";
export const CORTEX_MODEL_CONFIG_ID = "model";
export const CORTEX_MODE_CONFIG_ID = "mode";
export const CORTEX_EFFORT_CONFIG_ID = "thought_level";

/** Cortex has no mode that accepts only file edits, so Auto-accept edits runs Supervised. */
export const CORTEX_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

// Cortex ignores the `mcpServers` a client sends, so `supportsMcpTools` stays false.
export const CortexProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canForkThread: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
