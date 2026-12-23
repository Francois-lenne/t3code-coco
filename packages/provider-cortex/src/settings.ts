import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CortexSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("cortex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Cortex Code CLI binary.",
        providerSettingsForm: { placeholder: "cortex", clearWhenEmpty: "omit" },
      }),
    ),
    connection: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Snowflake connection",
        description:
          "Connection name from your Snowflake config. Leave empty to use the active connection.",
        providerSettingsForm: { placeholder: "Optional", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "connection"],
  },
);
export type CortexSettings = typeof CortexSettings.Type;
