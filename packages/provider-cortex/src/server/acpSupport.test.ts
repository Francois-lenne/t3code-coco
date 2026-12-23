import { describe, expect, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  cortexAnswerableOptions,
  cortexApprovalOptions,
  cortexApprovalPresentation,
  cortexModeForPolicy,
  cortexPermissionDisposition,
  extractCortexQuestion,
} from "./acpSupport.ts";
import { cortexConnectionProbe } from "./status.ts";

// Requests recorded from `cortex acp serve` on Cortex Code CLI 1.2.70.
const request = (
  toolCall: Pick<EffectAcpSchema.RequestPermissionRequest["toolCall"], "title" | "kind">,
  options: EffectAcpSchema.RequestPermissionRequest["options"],
  meta?: NonNullable<EffectAcpSchema.RequestPermissionRequest["_meta"]>,
): EffectAcpSchema.RequestPermissionRequest => ({
  sessionId: "session-1",
  toolCall: { toolCallId: "request-1", status: "pending", ...toolCall },
  options,
  ...(meta === undefined ? {} : { _meta: meta }),
});

const bash = request({ title: "bash: touch a.txt", kind: "other" }, [
  { kind: "allow_once", name: "Allow", optionId: "allow" },
  {
    kind: "allow_always",
    name: "Allow this specific command in the future",
    optionId: "always_0",
  },
  {
    kind: "allow_always",
    name: "Allow this specific command for this session",
    optionId: "always_1",
  },
  { kind: "allow_always", name: "Always allow using 'touch'", optionId: "always_2" },
  { kind: "allow_always", name: "Allow using 'touch' for this session", optionId: "always_3" },
  { kind: "reject_once", name: "Deny", optionId: "deny" },
]);
const sql = request({ title: "sql: DROP TABLE t", kind: "other" }, [
  { kind: "allow_once", name: "Allow", optionId: "allow" },
  { kind: "allow_always", name: "Allow DROP in any schema", optionId: "always_0" },
  { kind: "reject_once", name: "Deny", optionId: "deny" },
]);
const plan = request({ title: "Execute this plan?", kind: "switch_mode" }, [
  { kind: "allow_once", name: "Execute plan", optionId: "proceed" },
  { kind: "reject_once", name: "Keep planning", optionId: "keep_planning" },
]);
const question = request(
  { title: "Which color?", kind: "other" },
  [
    { kind: "allow_once", name: "Red", optionId: "opt_0" },
    { kind: "allow_once", name: "Blue", optionId: "opt_1" },
    {
      kind: "allow_once",
      name: "Something else",
      optionId: "opt_2",
      _meta: { freeForm: true },
    },
  ],
  { questionIndex: 0, totalQuestions: 1 },
);

describe("Cortex permissions", () => {
  it("never answers with a rule Cortex keeps after the session", () => {
    const always = (input: EffectAcpSchema.RequestPermissionRequest) =>
      cortexAnswerableOptions(input)
        .filter((option) => option.kind === "allow_always")
        .map((option) => option.optionId);
    expect(always(bash)).toEqual(["always_1", "always_3"]);
    expect(always(sql)).toEqual([]);
    expect(cortexApprovalOptions(bash)).toEqual([
      { decision: "accept", label: "Allow once" },
      { decision: "acceptForSession", label: "Allow this specific command for this session" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(cortexApprovalOptions(sql).map((option) => option.decision)).toEqual([
      "accept",
      "decline",
      "cancel",
    ]);
    expect(cortexApprovalOptions(plan).map((option) => option.label)).toEqual([
      "Execute plan",
      "Keep planning",
      "Cancel",
    ]);
  });

  it("bypasses Cortex's prompts only for an unrestricted Full access thread", () => {
    const policy = { runtimeMode: "full-access", cwd: "/repo" } as const;
    const readOnly = { ...policy, sandboxPolicy: { type: "readOnly" } };
    expect(cortexModeForPolicy(policy)).toBe("bypass");
    expect(cortexModeForPolicy({ ...policy, runtimeMode: "auto" })).toBe("auto");
    expect(cortexModeForPolicy({ ...policy, runtimeMode: "auto-accept-edits" })).toBe("standard");
    expect(cortexModeForPolicy({ ...policy, runtimeMode: "approval-required" })).toBe("standard");
    expect(cortexModeForPolicy(readOnly)).toBe("standard");
    // A prompt in Full access means Cortex or its admin refused to bypass.
    expect(cortexPermissionDisposition(policy, bash)).toBe("ask");
    expect(cortexPermissionDisposition(readOnly, bash)).toBe("deny");
  });

  it("shows what each request is for", () => {
    expect(cortexApprovalPresentation(bash)).toEqual({
      requestKind: "command",
      prompt: "touch a.txt",
    });
    expect(
      cortexApprovalPresentation(
        request({ title: "write: /repo/.git/config", kind: "other" }, plan.options, {
          warningMessage: "Cortex wants to write a protected path.",
        }),
      ),
    ).toEqual({
      requestKind: "file-change",
      prompt: "/repo/.git/config\n\nCortex wants to write a protected path.",
    });
  });
});

describe("Cortex questions", () => {
  it("answers with the picked option or the typed text", () => {
    expect(extractCortexQuestion(bash)).toBeUndefined();
    const extracted = extractCortexQuestion(question)!;
    expect(extracted.question).toMatchObject({ question: "Which color?", allowCustomAnswer: true });
    expect(extracted.question.options.map((option) => option.label)).toEqual(["Red", "Blue"]);
    expect(extracted.respond({ "request-1": "opt_1" })).toEqual({
      outcome: { outcome: "selected", optionId: "opt_1" },
    });
    expect(extracted.respond({ "request-1": "Green" })).toEqual({
      outcome: { outcome: "selected", optionId: "opt_2", _meta: { freeFormText: "Green" } },
    });
    expect(extracted.respond({})).toBeUndefined();
  });
});

describe("Cortex connection check", () => {
  const probe = (connection: string, stdout: string, code = 0) =>
    cortexConnectionProbe({ connection }, { code, stdout, stderr: "" });

  it("reads `cortex connections list`", () => {
    const listed = '{"active_connection":"dev","connections":{"dev":{"account":"a","user":"u"}}}\n';
    expect(probe("", listed)).toEqual({ status: "ready", auth: { status: "unknown" } });
    expect(probe("dev", listed).status).toBe("ready");
    expect(probe("prod", listed).status).toBe("error");
    expect(probe("", '{"active_connection":null,"connections":{}}').auth.status).toBe(
      "unauthenticated",
    );
    expect(probe("", "boom", 1).status).toBe("warning");
  });
});
