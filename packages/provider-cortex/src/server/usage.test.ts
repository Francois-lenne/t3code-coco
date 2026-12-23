import { describe, expect, it } from "vite-plus/test";

import { parseCortexUsage } from "./usage.ts";

const counters = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: cacheRead,
  cacheWriteTokens: cacheWrite,
});
const NOW = Date.parse("2026-12-24T09:00:00Z");

describe("parseCortexUsage", () => {
  it("counts each day's tokens once across its sessions", () => {
    const records = parseCortexUsage(
      JSON.stringify({
        version: 1,
        daily: {
          "2026-12-23": { byModel: { "openai-gpt-5.5": counters(1_000, 90, 600, 100) } },
          "2026-12-24": { byModel: { auto: counters(50, 5) } },
        },
        sessions: {
          child: {
            date: "2026-12-23",
            startTime: "2026-12-23T19:35:53.037Z",
            rootSessionId: "root",
            models: { "openai-gpt-5.5": counters(400, 40, 300, 50) },
          },
          // Its counters also cover the day before, so only the daily ones can be trusted.
          spanning: {
            date: "2026-12-24",
            startTime: "2026-12-23T23:00:00.000Z",
            models: { auto: counters(9_000, 900) },
          },
        },
      }),
      NOW,
    );

    expect(records).toMatchObject([
      {
        timestampMs: Date.parse("2026-12-23T19:35:53.037Z"),
        sessionId: "root",
        rateModel: "gpt-5.5",
        totals: {
          uncachedInputTokens: 50,
          cachedInputTokens: 300,
          cacheCreationTokens: 50,
          outputTokens: 40,
        },
      },
      {
        timestampMs: Date.parse("2026-12-23T12:00:00Z"),
        totals: {
          uncachedInputTokens: 250,
          cachedInputTokens: 300,
          cacheCreationTokens: 50,
          outputTokens: 50,
        },
      },
      {
        timestampMs: NOW,
        sessionId: "spanning",
        totals: { uncachedInputTokens: 50, outputTokens: 5 },
      },
    ]);
  });

  it("rejects a file format it does not know", () => {
    expect(parseCortexUsage('{"version":2,"daily":{}}', NOW)).toBeNull();
    expect(parseCortexUsage("{", NOW)).toBeNull();
  });
});
