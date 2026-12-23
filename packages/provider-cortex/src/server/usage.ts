import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { CortexSettings } from "../settings.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const UNREADABLE = "Cortex Code usage history could not be read.";

const ModelCounters = Schema.Struct({
  inputTokens: Schema.optional(Schema.Unknown),
  outputTokens: Schema.optional(Schema.Unknown),
  cacheReadTokens: Schema.optional(Schema.Unknown),
  cacheWriteTokens: Schema.optional(Schema.Unknown),
});

const UsageFile = Schema.Struct({
  version: Schema.Literal(1),
  /** Keyed by UTC day. Cortex keeps 90 of them. */
  daily: Schema.Record(
    Schema.String,
    Schema.Struct({ byModel: Schema.optional(Schema.Record(Schema.String, ModelCounters)) }),
  ),
  /** Cumulative per session, with the day it was last used. Cortex keeps 30 days of them. */
  sessions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        date: Schema.String,
        startTime: Schema.optional(Schema.String),
        rootSessionId: Schema.optional(Schema.NullOr(Schema.String)),
        models: Schema.optional(Schema.Record(Schema.String, ModelCounters)),
      }),
    ),
  ),
});
/** Snowflake prefixes OpenAI's models, which the shared price table lists under their own names. */
const cortexRateModel = (model: string) => model.replace(/^openai-/, "");

const decodeUsageFile = Schema.decodeUnknownOption(Schema.fromJsonString(UsageFile));

function readTotals(counters: typeof ModelCounters.Type): UsageTokenTotals {
  // Both cache counters are part of Cortex's input counter.
  const input = tokenCount(counters.inputTokens);
  const cachedInputTokens = Math.min(input, tokenCount(counters.cacheReadTokens));
  const cacheCreationTokens = Math.min(
    input - cachedInputTokens,
    tokenCount(counters.cacheWriteTokens),
  );
  return {
    uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: tokenCount(counters.outputTokens),
    reasoningTokens: 0,
  };
}

function combineTotals(
  left: UsageTokenTotals,
  right: UsageTokenTotals,
  combine: (left: number, right: number) => number,
): UsageTokenTotals {
  return {
    uncachedInputTokens: combine(left.uncachedInputTokens, right.uncachedInputTokens),
    cachedInputTokens: combine(left.cachedInputTokens, right.cachedInputTokens),
    cacheCreationTokens: combine(left.cacheCreationTokens, right.cacheCreationTokens),
    outputTokens: combine(left.outputTokens, right.outputTokens),
    reasoningTokens: 0,
  };
}

/**
 * Turns Cortex's running counters into records. The daily counters are the total. A session that
 * began and ended on one day takes its share of them at its start time; whatever is left (sessions
 * spanning days, or already dropped from the file) is placed at midday, which keeps the calendar day in
 * most time zones. Null when the file is not in a known format.
 */
export function parseCortexUsage(contents: string, nowMs: number): readonly UsageRecord[] | null {
  const decoded = decodeUsageFile(contents);
  if (Option.isNone(decoded)) return null;
  const { daily, sessions = {} } = decoded.value;
  const records: UsageRecord[] = [];
  const add = (
    timestampMs: number,
    model: string,
    sessionId: string,
    totals: UsageTokenTotals,
    key: string,
  ) => {
    if (totalTokens(totals) === 0) return;
    records.push({
      provider: "cortex",
      timestampMs,
      model,
      rateModel: cortexRateModel(model),
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: JSON.stringify(["cortex", key, model]),
    });
  };

  const remaining = new Map<string, Map<string, UsageTokenTotals>>();
  for (const [day, { byModel = {} }] of Object.entries(daily)) {
    remaining.set(
      day,
      new Map(Object.entries(byModel).map(([model, counters]) => [model, readTotals(counters)])),
    );
  }

  const spanningSessions = new Map<string, string>();
  for (const [id, session] of Object.entries(sessions)) {
    // Subagents run in sessions of their own under the one the user started.
    const sessionId = session.rootSessionId?.trim() || id;
    const startedAtMs = Date.parse(session.startTime ?? "");
    const oneDay = session.startTime?.slice(0, 10) === session.date && !Number.isNaN(startedAtMs);
    if (!oneDay) {
      spanningSessions.set(session.date, sessionId);
      continue;
    }
    const day = remaining.get(session.date);
    for (const [model, counters] of Object.entries(session.models ?? {})) {
      const left = day?.get(model);
      if (day === undefined || left === undefined) continue;
      const totals = combineTotals(left, readTotals(counters), Math.min);
      add(startedAtMs, model, sessionId, totals, id);
      day.set(
        model,
        combineTotals(left, totals, (total, placed) => total - placed),
      );
    }
  }

  for (const [day, models] of remaining) {
    const startMs = Date.parse(`${day}T00:00:00Z`);
    if (Number.isNaN(startMs)) continue;
    const timestampMs = Math.max(startMs, Math.min(startMs + DAY_MS / 2, nowMs));
    for (const [model, totals] of models) {
      add(timestampMs, model, spanningSessions.get(day) ?? `day:${day}`, totals, `day:${day}`);
    }
  }
  return records;
}

const readUsageDir = Effect.fn("cortexUsageReader.readUsageDir")(function* (
  dir: string,
  windowStartMs: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(dir, "usage.json");
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((contents): ProviderUsageScan => {
      const records = parseCortexUsage(contents, nowMs);
      return records === null
        ? { dir, files: [], status: "failed", message: UNREADABLE }
        : {
            dir,
            files: [
              {
                path: filePath,
                records: records.filter((record) => record.timestampMs >= windowStartMs),
              },
            ],
          };
    }),
    Effect.catch((error) =>
      Effect.succeed<ProviderUsageScan>(
        error.reason._tag === "NotFound"
          ? { dir, files: null }
          : { dir, files: [], status: "failed", message: UNREADABLE },
      ),
    ),
  );
});

export type CortexUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const cortexUsageReader: ProviderUsageReader<CortexSettings, CortexUsageReaderEnv> = {
  kind: "scan",
  provider: "cortex",
  rateModel: cortexRateModel,
  scan: Effect.fn("cortexUsageReader.scan")(function* ({ instances, windowStartMs }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    // Instances usually share one Snowflake home, whose history must count once.
    const dirs = new Set<string>();
    for (const { environment } of instances) {
      const root = environment["SNOWFLAKE_HOME"]?.trim() || path.join(home, ".snowflake");
      const dir = path.join(path.resolve(expandHomePath(root, home)), "cortex", "stats");
      dirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    return yield* Effect.forEach(dirs, (dir) => readUsageDir(dir, windowStartMs));
  }),
};
