import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CortexSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type CommandResult,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { CortexListedModels } from "./adapter.ts";
import {
  CORTEX_DEFAULT_MODEL,
  CORTEX_DRIVER_KIND,
  CORTEX_EFFORT_CONFIG_ID,
  CORTEX_SUPPORTED_RUNTIME_MODES,
} from "./constants.ts";

/** Every `cortex` command, `--version` included, takes about 5 seconds and twice that under load. */
const PROBE_TIMEOUT_MS = 30_000;

/** Cortex offers the same `thought_level` choices whichever model is selected. */
const CORTEX_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [
    buildSelectOptionDescriptor({
      id: CORTEX_EFFORT_CONFIG_ID,
      label: "Reasoning",
      options: [
        { value: "auto", label: "Auto", isDefault: true },
        { value: "minimal", label: "Minimal" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra High" },
        { value: "max", label: "Max" },
      ],
    }),
  ],
});

export function cortexModels(
  settings: Pick<CortexSettings, "customModels">,
  listed: CortexListedModels | undefined,
): ReadonlyArray<ServerProviderModel> {
  const builtIn: ReadonlyArray<ServerProviderModel> = [
    {
      slug: CORTEX_DEFAULT_MODEL,
      name: "Auto",
      isCustom: false,
      isDefault: true,
      capabilities: CORTEX_CAPABILITIES,
    },
    ...(listed ?? []).map((model) => ({
      ...model,
      isCustom: false,
      capabilities: CORTEX_CAPABILITIES,
    })),
  ];
  return providerModelsFromSettings(builtIn, settings.customModels, CORTEX_CAPABILITIES);
}

const snapshot = (
  settings: CortexSettings,
  checkedAt: string,
  listed: CortexListedModels | undefined,
  probe: ProviderProbeResult,
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: CORTEX_DRIVER_KIND,
    presentation: {
      displayName: "Cortex Code",
      showInteractionModeToggle: false,
      supportedRuntimeModes: CORTEX_SUPPORTED_RUNTIME_MODES,
    },
    enabled: settings.enabled,
    checkedAt,
    models: cortexModels(settings, listed),
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  }),
  ...(listed === undefined ? { modelsIncomplete: true } : {}),
});

const disabledProbe = {
  installed: false,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  message: "Cortex Code is disabled in T3 Code settings.",
} as const satisfies ProviderProbeResult;

export const buildInitialCortexProviderSnapshot = Effect.fn(
  "CortexProvider.buildInitialCortexProviderSnapshot",
)(function* (settings: CortexSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return snapshot(
    settings,
    checkedAt,
    undefined,
    settings.enabled
      ? { ...disabledProbe, message: "Checking Cortex Code CLI availability..." }
      : disabledProbe,
  );
});

const runCortexCli = Effect.fn("CortexProvider.runCortexCli")(function* (
  settings: CortexSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "cortex";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const decodeCortexConnections = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      active_connection: Schema.optional(Schema.NullOr(Schema.String)),
      connections: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

/**
 * Reads `cortex connections list`. A configured connection says nothing about its sign-in, which
 * Cortex checks only by opening a session (and maybe a browser), so auth stays unknown.
 */
export function cortexConnectionProbe(
  settings: Pick<CortexSettings, "connection">,
  output: CommandResult | undefined,
): Pick<ProviderProbeResult, "status" | "auth" | "message"> {
  const config =
    output?.code === 0
      ? Option.getOrUndefined(decodeCortexConnections(output.stdout.trim()))
      : undefined;
  if (config === undefined) {
    return {
      status: "warning",
      auth: { status: "unknown" },
      message:
        "Could not read your Snowflake connections. Run `cortex connections list` in a terminal to check.",
    };
  }
  if (Object.keys(config.connections).length === 0) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Cortex Code has no Snowflake connection. Run `cortex` in a terminal to set one up.",
    };
  }
  if (settings.connection && !Object.hasOwn(config.connections, settings.connection)) {
    return {
      status: "error",
      auth: { status: "unknown" },
      message: `Snowflake connection "${settings.connection}" was not found. Run \`cortex connections list\` to see the available names.`,
    };
  }
  return { status: "ready", auth: { status: "unknown" } };
}

export const checkCortexProviderStatus = Effect.fn("checkCortexProviderStatus")(function* (
  settings: CortexSettings,
  environment: NodeJS.ProcessEnv,
  listed: CortexListedModels | undefined,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) return snapshot(settings, checkedAt, listed, disabledProbe);

  const probeEnvironment = providerProbeEnvironment(environment);
  const run = (args: ReadonlyArray<string>) =>
    runCortexCli(settings, args, probeEnvironment).pipe(
      Effect.timeoutOption(resolveProviderProbeTimeoutMs("cortex", PROBE_TIMEOUT_MS, environment)),
      Effect.result,
    );
  const [versionResult, connectionsResult] = yield* Effect.all(
    [run(["--version"]), run(["connections", "list"])],
    { concurrency: "unbounded" },
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, listed, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Cortex Code CLI (`cortex`) is not installed or not on PATH."
        : "Failed to run `cortex --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, listed, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Cortex Code CLI is installed but failed to run.",
    });
  }
  return snapshot(settings, checkedAt, listed, {
    installed: true,
    version,
    ...cortexConnectionProbe(
      settings,
      Result.isSuccess(connectionsResult)
        ? Option.getOrUndefined(connectionsResult.success)
        : undefined,
    ),
  });
});
