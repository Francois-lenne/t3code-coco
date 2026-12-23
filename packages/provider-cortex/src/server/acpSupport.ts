import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProviderApprovalOption,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CortexSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type {
  AcpAdapterFlavor,
  AcpApprovalPresentation,
} from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";

import { CORTEX_DEFAULT_MODEL, CORTEX_MODEL_CONFIG_ID } from "./constants.ts";

function cortexAcpArgs(settings: Pick<CortexSettings, "connection">): ReadonlyArray<string> {
  return ["acp", "serve", ...(settings.connection ? ["-c", settings.connection] : [])];
}

const hasPolicyOverride = (policy: AcpRuntimePolicy) =>
  policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined;

/**
 * Cortex's own permission mode for a thread. An explicit approval or sandbox policy runs
 * `standard`, so every prompt still reaches T3's policy check.
 */
export function cortexModeForPolicy(policy: AcpRuntimePolicy): "standard" | "auto" | "bypass" {
  if (hasPolicyOverride(policy)) return "standard";
  const modes: Partial<Record<RuntimeMode, "auto" | "bypass">> = {
    auto: "auto",
    "full-access": "bypass",
  };
  return modes[policy.runtimeMode] ?? "standard";
}

/**
 * `auto` and `bypass` approve on Cortex's side, so a prompt that still arrives is one Cortex, or
 * the Snowflake admin who disabled the mode, wants a person to answer.
 */
export function cortexPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return hasPolicyOverride(policy) ? acpPermissionDisposition(policy, request) : "ask";
}

/**
 * Cortex lists several `allow_always` options, the permanent ones first, and tells them apart
 * only by name. Only the session ones are answerable: a permanent rule would outlive the thread.
 */
export function cortexAnswerableOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<EffectAcpSchema.PermissionOption> {
  return request.options.filter(
    (option) => option.kind !== "allow_always" || /\bfor this session$/i.test(option.name.trim()),
  );
}

export function cortexApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  // Plan prompts name their choices ("Execute plan" / "Keep planning"); tool prompts say Allow / Deny.
  const isPlanPrompt = request.toolCall.kind === "switch_mode";
  const options = cortexAnswerableOptions(request);
  const named = (
    kind: EffectAcpSchema.PermissionOption["kind"],
    decision: ProviderApprovalOption["decision"],
    label?: string,
  ): ReadonlyArray<ProviderApprovalOption> => {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option === undefined) return [];
    return [{ decision, label: label ?? (option.name.trim() || option.optionId) }];
  };
  return [
    ...named("allow_once", "accept", isPlanPrompt ? undefined : "Allow once"),
    ...named("allow_always", "acceptForSession"),
    ...named("reject_once", "decline", isPlanPrompt ? undefined : "Deny"),
    { decision: "cancel", label: "Cancel" },
  ];
}

const FILE_CHANGE_TOOLS = new Set(["write", "edit", "multi_edit", "notebook_edit", "apply_patch"]);
const FILE_READ_TOOLS = new Set(["read", "glob", "grep"]);

/** Every request has kind `other`; only the title, `<tool>: <resource>`, says what it is for. */
export function cortexApprovalPresentation(
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpApprovalPresentation | undefined {
  const title = request.toolCall.title ?? "";
  const [, tool, resource] = /^([a-z_]+): ([\s\S]+)$/.exec(title) ?? [];
  const warning = unknownRecord(request._meta)?.warningMessage;
  const isFileTool =
    tool !== undefined && (FILE_CHANGE_TOOLS.has(tool) || FILE_READ_TOOLS.has(tool));
  const subject = tool === "bash" || tool === "sql" || isFileTool ? resource : title;
  const prompt = [subject, typeof warning === "string" ? warning.trim() : ""]
    .filter((part) => part !== undefined && part.length > 0)
    .join("\n\n");
  return {
    requestKind: !isFileTool
      ? "command"
      : FILE_CHANGE_TOOLS.has(tool)
        ? "file-change"
        : "file-read",
    ...(prompt.length > 0 ? { prompt } : {}),
  };
}

const isFreeFormOption = (option: EffectAcpSchema.PermissionOption) =>
  unknownRecord(option._meta)?.freeForm === true;

/**
 * Cortex asks its questions as permission requests, one per question, marked by
 * `_meta.questionIndex`. Its free-text option becomes T3's own "type an answer" field.
 */
export const extractCortexQuestion: NonNullable<AcpAdapterFlavor["extractPermissionQuestion"]> = (
  request,
) => {
  const question = request.toolCall.title?.trim();
  if (!question || typeof unknownRecord(request._meta)?.questionIndex !== "number") {
    return undefined;
  }
  const id = request.toolCall.toolCallId;
  const freeForm = request.options.find(isFreeFormOption);
  const choices = request.options.filter((option) => option !== freeForm);
  return {
    question: {
      id,
      header: "Question",
      question,
      multiSelect: false,
      allowCustomAnswer: freeForm !== undefined,
      options: choices.map((option) => {
        const label = option.name.trim() || option.optionId;
        const description = unknownRecord(option)?.description;
        return {
          value: option.optionId,
          label,
          description:
            typeof description === "string" && description.trim() ? description.trim() : label,
        };
      }),
    },
    respond: (answers: ProviderUserInputAnswers) => {
      const answer = answers[id];
      const value: unknown = Array.isArray(answer) ? answer[0] : answer;
      if (typeof value !== "string" || value.trim().length === 0) return undefined;
      const choice =
        choices.find((option) => option.optionId === value) ??
        choices.find((option) => option.name.trim() === value.trim());
      if (choice) return { outcome: { outcome: "selected", optionId: choice.optionId } };
      if (freeForm === undefined) return undefined;
      return {
        outcome: {
          outcome: "selected",
          optionId: freeForm.optionId,
          _meta: { freeFormText: value },
        },
      };
    },
  };
};

const findCortexModelOption = (configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) =>
  configOptions.find(
    (option) => option.id === CORTEX_MODEL_CONFIG_ID || option.category === "model",
  );

/** The account's models from a live session, or undefined when Cortex could not list them. */
export function cortexModelsFromSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): ReadonlyArray<Pick<ServerProviderModel, "slug" | "name">> | undefined {
  const option = findCortexModelOption(configOptions);
  if (option?.type !== "select") return undefined;
  const models = flattenSelectChoices(option.options)
    .map((choice) => ({ slug: choice.value.trim(), name: choice.name.trim() || choice.value }))
    .filter((model) => model.slug.length > 0 && model.slug !== CORTEX_DEFAULT_MODEL);
  return models.length > 0 ? models : undefined;
}

/**
 * Selects the thread's model. Cortex leaves its model option out when it cannot list the
 * account's models but still takes a write, so the model is sent rather than silently dropped.
 */
export const applyCortexModel = Effect.fn("CortexAcpSupport.applyCortexModel")(function* (
  runtime: Pick<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    "getConfigOptions" | "setConfigOption"
  >,
  modelSelection: ModelSelection,
) {
  const option = findCortexModelOption(yield* runtime.getConfigOptions);
  const requested = modelSelection.model.trim() || CORTEX_DEFAULT_MODEL;
  yield* runtime
    .setConfigOption(option?.id ?? CORTEX_MODEL_CONFIG_ID, requested, { allowUnlistedValue: true })
    .pipe(
      Effect.mapError((error) =>
        // Cortex refuses an unknown model as an internal error; T3 names the model on invalid params.
        error._tag === "AcpRequestError" &&
        String(unknownRecord(error.data)?.details).startsWith("Unsupported model")
          ? EffectAcpErrors.AcpRequestError.invalidParams(error.errorMessage, error.data)
          : error,
      ),
    );
  return requested;
});

export interface CortexAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: Pick<CortexSettings, "binaryPath" | "connection">;
  readonly environment: NodeJS.ProcessEnv;
}

export const makeCortexAcpRuntime = Effect.fn("CortexAcpSupport.makeCortexAcpRuntime")(function* ({
  settings,
  environment,
  ...runtimeOptions
}: CortexAcpRuntimeInput): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: settings.binaryPath || "cortex",
        args: [...cortexAcpArgs(settings)],
        cwd: runtimeOptions.cwd,
        env: environment,
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
