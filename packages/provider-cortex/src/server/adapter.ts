import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CortexSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  applyCortexModel,
  cortexAnswerableOptions,
  cortexApprovalOptions,
  cortexApprovalPresentation,
  cortexModeForPolicy,
  cortexModelsFromSession,
  cortexPermissionDisposition,
  extractCortexQuestion,
  makeCortexAcpRuntime,
} from "./acpSupport.ts";
import {
  CORTEX_DRIVER_KIND,
  CORTEX_MODE_CONFIG_ID,
  CortexProviderCapabilities,
} from "./constants.ts";

export type CortexListedModels = ReadonlyArray<Pick<ServerProviderModel, "slug" | "name">>;

export interface CortexAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: CortexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** Receives the account's models, which Cortex lists only in an open session. */
  readonly onModelsListed?: (models: CortexListedModels) => Effect.Effect<void>;
  /** Replaces the `cortex` launch in tests. */
  readonly makeRuntime?: AcpAdapterFlavor["makeRuntime"];
}

function makeCortexAcpAdapterFlavor(options: CortexAdapterOptions): AcpAdapterFlavor {
  const { onModelsListed } = options;
  return {
    driver: CORTEX_DRIVER_KIND,
    runtimeHarness: "Cortex Code",
    capabilities: CortexProviderCapabilities,
    makeRuntime:
      options.makeRuntime ??
      (({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterRuntimeInput) =>
        makeCortexAcpRuntime({
          ...input,
          settings: options.settings,
          environment: { ...options.environment, ...processEnvironment },
        })),
    // `session/load` replays the transcript T3 already has.
    preferResumeSession: true,
    applyModelSelection: ({ runtime, modelSelection }) => applyCortexModel(runtime, modelSelection),
    ownedModelOptionIds: [CORTEX_MODE_CONFIG_ID],
    // A mode the account or its admin does not offer is skipped, which leaves Cortex in `standard`.
    sessionConfigForPolicy: (policy) => [
      { id: CORTEX_MODE_CONFIG_ID, value: cortexModeForPolicy(policy) },
    ],
    permissionDisposition: cortexPermissionDisposition,
    answerablePermissionOptions: cortexAnswerableOptions,
    approvalOptions: cortexApprovalOptions,
    approvalPresentation: cortexApprovalPresentation,
    extractPermissionQuestion: extractCortexQuestion,
    compactViaAdvertisedCommand: true,
    // A finished background command wakes Cortex with no prompt open: it streams a reply, and can
    // ask for permissions, that no prompt response ends.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    ...(onModelsListed === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions) => {
            const models = cortexModelsFromSession(configOptions);
            return models === undefined ? Effect.void : onModelsListed(models);
          },
        }),
  };
}

export const makeCortexAdapter = (options: CortexAdapterOptions) =>
  makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeCortexAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });

export type CortexAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeCortexAdapterDriver = (
  onModelsListed: (models: CortexListedModels) => Effect.Effect<void>,
): ProviderAdapterDriver<CortexSettings, CortexAdapterDriverEnv> => ({
  create: Effect.fn("CortexAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<CortexSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeCortexAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        onModelsListed,
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: CORTEX_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: CORTEX_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Cortex Code ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
