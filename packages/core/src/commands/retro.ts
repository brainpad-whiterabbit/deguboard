// 振り返りの観点と、承認した指標の定義（config.yaml の retro.perspectives。requirements.md 5.10、ADR-035）。
// 観点ごとの入れ子は config.set の 1 項目に収まらないので、ここのコマンドがスキーマで検査してチームの config.yaml に書く。
// チームの設定の変更なので、config.set と同じく Workflow の governance.config で判定する。
// 読むのは config show（retro.perspectives）。指標の数字は計算も保存もしない（エージェントが定義を読んで計算する）

import { z } from "zod";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import { slugSchema } from "../model/common.js";
import {
  RETRO_GRADE_DIRECTIONS,
  retroGradeProblem,
  type RetroGrade,
  type RetroGradeDirection,
  type RetroPerspective,
} from "../model/config.js";
import { TEAM_GOVERNANCE_NOTE } from "./config.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import {
  hasRecord,
  permissionFields,
  recordNote,
  requireOperation,
  type PermissionInput,
} from "./permission.js";

type Perspectives = Record<string, RetroPerspective>;

/** コミットメッセージの動詞と、判定の文の動詞 */
const WRITE_VERBS = {
  "retro.perspective": ["Change", "changing"],
  "retro.metric": ["Define", "defining"],
  "retro.remove": ["Remove", "removing"],
} as const;

/**
 * チームの config.yaml の観点を書き換える。個人の設定では上書きできないので、元も書く先もチームの値。
 * 判定は書き込みのロックの中（取り込んだ後の Workflow）で呼び、承認者と強制の理由はその操作のコミットに残す（config.set と同じ）
 */
async function writePerspectives(
  ctx: CommandContext,
  command: keyof typeof WRITE_VERBS,
  input: PermissionInput,
  /** 書くものを指す句（"retro perspective spec"・"retro metric spec.first-pass-rate"）。判定の文とコミットメッセージに使う */
  target: string,
  change: (perspectives: Perspectives) => Perspectives,
) {
  const [verb, doing] = WRITE_VERBS[command];
  return withWrite(
    ctx,
    async () => {
      const team = ctx.store.teamConfig;
      const perspectives = change({ ...team.retro.perspectives });
      requireOperation(ctx, { command, governs: "config" }, input, `${doing} the ${target}`);
      const written = await ctx.store.writeConfig({ retro: { ...team.retro, perspectives } });
      return written.retro.perspectives;
    },
    {
      message: `${verb} ${target}${recordNote(ctx, input)}`,
      ...(hasRecord(input) ? { immediate: true } : {}),
    },
  );
}

function perspectiveOf(perspectives: Perspectives, id: string): RetroPerspective {
  const found = perspectives[id];
  if (!found)
    throw new OperationError(
      "NOT_FOUND",
      `No retrospective perspective ${id}`,
      `Perspectives: ${Object.keys(perspectives).join(", ") || "(none)"}. Add one with dg retro perspective <id> --name <name> --question <question>`,
    );
  return found;
}

export const retroPerspective = defineCommand({
  name: "retro.perspective",
  positionals: ["id"],
  group: "retro",
  summary:
    "Add a perspective of the retrospective to the team's config.yaml (retro.perspectives), or change the name or question of one that exists. A new perspective needs both --name and --question and starts with no metric definitions; an existing one keeps what is not given, and keeps its metric definitions. The first write puts the whole list (the defaults included) into config.yaml. Read the perspectives with dg config show; return to the default perspectives with dg config unset retro.perspectives. " +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    id: slugSchema.describe("ID of the perspective (a slug, such as outcome)"),
    name: z.string().min(1).optional().describe("Name of the perspective"),
    question: z.string().min(1).optional().describe("The question the perspective answers"),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await writePerspectives(
      ctx,
      "retro.perspective",
      input,
      `retro perspective ${input.id}`,
      (perspectives) => {
        const current = perspectives[input.id];
        const name = input.name ?? current?.name;
        const question = input.question ?? current?.question;
        if (current && input.name === undefined && input.question === undefined)
          throw new OperationError(
            "VALIDATION_FAILED",
            `Give --name or --question to change perspective ${input.id}`,
          );
        if (name === undefined || question === undefined)
          throw new OperationError(
            "VALIDATION_FAILED",
            `A new perspective ${input.id} needs both --name and --question`,
          );
        return {
          ...perspectives,
          [input.id]: { ...current, name, question, metrics: current?.metrics ?? {} },
        };
      },
    );
    return ok({ perspectives: result.value }, result.write);
  },
});

/**
 * retro.metric の入力から評価の基準を作る。3 つ（向きと A・B の境目）は揃って 1 つで、どれもなければ基準なし（undefined）。
 * 一部だけと、向きと境目の矛盾は、何も書く前に弾く（スキーマも同じ矛盾を弾くが、ここで弾けば案内がフラグの名前になる）
 */
export function gradeOf(input: {
  better?: RetroGradeDirection | undefined;
  grade_a?: number | undefined;
  grade_b?: number | undefined;
}): RetroGrade | undefined {
  const { better, grade_a: a, grade_b: b } = input;
  if (better === undefined && a === undefined && b === undefined) return undefined;
  if (better === undefined || a === undefined || b === undefined)
    throw new OperationError(
      "VALIDATION_FAILED",
      "A grade criterion needs all of --better, --grade-a, and --grade-b",
      "Give the three together, or none of them for a metric that is not graded",
    );
  const grade = { better, a, b };
  const problem = retroGradeProblem(grade);
  if (problem !== undefined)
    throw new OperationError(
      "VALIDATION_FAILED",
      problem,
      "A value at the boundary of A or better is A, at the boundary of B or better is B, and anything worse is C (--grade-a, --grade-b)",
    );
  return grade;
}

export const retroMetric = defineCommand({
  name: "retro.metric",
  positionals: ["perspective", "id"],
  group: "retro",
  summary:
    "Record a metric definition that a person approved under a perspective of the retrospective, in the team's config.yaml (retro.perspectives.<perspective>.metrics.<id>). A definition is not a formula that dg runs: it is a sentence saying how to count (--definition) and the commands the numbers come from (--source, repeated), which the agent reads and computes from at each retrospective (dg guide retro). The results are not stored. A definition can also carry a grade criterion, which the agent uses to show the value as A, B, or C: the better direction (--better higher or lower) and the inclusive boundaries of A and B (--grade-a, --grade-b), all three together. With --better higher, a value of --grade-a or more is A, of --grade-b or more is B, and anything below is C; with lower, a value of --grade-a or less is A, of --grade-b or less is B, and anything above is C. Boundaries that contradict the direction are refused. A metric with no criterion is not graded and is shown with its value only. An existing metric of the same ID is replaced as a whole. Remove one with dg retro remove. " +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    perspective: slugSchema.describe(
      "ID of the perspective (see dg config show, retro.perspectives)",
    ),
    id: slugSchema.describe("ID of the metric (a slug, such as retries-per-ticket)"),
    definition: z
      .string()
      .min(1)
      .describe("How to count the metric: what is divided by what, over which tickets or Runs"),
    sources: z
      .array(z.string().min(1))
      .min(1)
      .meta({ freeText: true })
      .describe(
        "Command the numbers come from, with the fields to read (such as dg metrics show --iteration <S> --by ticket)",
      ),
    unmeasured: z
      .string()
      .min(1)
      .optional()
      .describe("The part of the perspective's question this metric cannot measure"),
    better: z
      .enum(RETRO_GRADE_DIRECTIONS)
      .optional()
      .describe(
        "Grade criterion: which way is better, higher (a larger value) or lower (a smaller value). Give it together with --grade-a and --grade-b, or give none of the three for a metric that is not graded",
      ),
    grade_a: z
      .number()
      .optional()
      .describe(
        "Grade criterion: boundary of A, inclusive (at least this value with --better higher, at most with lower), in the unit of the value that the definition gives",
      ),
    grade_b: z
      .number()
      .optional()
      .describe(
        "Grade criterion: boundary of B, inclusive, on the worse side of --grade-a. A value worse than it is C",
      ),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const grade = gradeOf(input);
    const result = await writePerspectives(
      ctx,
      "retro.metric",
      input,
      `retro metric ${input.perspective}.${input.id}`,
      (perspectives) => {
        const current = perspectiveOf(perspectives, input.perspective);
        const metric = {
          definition: input.definition,
          sources: input.sources,
          ...(input.unmeasured !== undefined ? { unmeasured: input.unmeasured } : {}),
          ...(grade !== undefined ? { grade } : {}),
        };
        return {
          ...perspectives,
          [input.perspective]: { ...current, metrics: { ...current.metrics, [input.id]: metric } },
        };
      },
    );
    return ok({ perspectives: result.value }, result.write);
  },
});

export const retroRemove = defineCommand({
  name: "retro.remove",
  positionals: ["perspective", "metric"],
  group: "retro",
  summary:
    "Remove a metric definition from a perspective of the retrospective, or, when no metric is given, the perspective itself with its definitions (the team's config.yaml, retro.perspectives). Return to the default perspectives with dg config unset retro.perspectives. " +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    perspective: slugSchema.describe("ID of the perspective"),
    metric: slugSchema
      .optional()
      .describe("ID of the metric to remove. Omit to remove the perspective"),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const target =
      input.metric === undefined ? input.perspective : `${input.perspective}.${input.metric}`;
    const result = await writePerspectives(
      ctx,
      "retro.remove",
      input,
      `retro ${input.metric === undefined ? "perspective" : "metric"} ${target}`,
      (perspectives) => {
        const current = perspectiveOf(perspectives, input.perspective);
        const next = { ...perspectives };
        if (input.metric === undefined) {
          delete next[input.perspective];
          return next;
        }
        if (!(input.metric in current.metrics))
          throw new OperationError(
            "NOT_FOUND",
            `Perspective ${input.perspective} has no metric ${input.metric}`,
            `Metrics: ${Object.keys(current.metrics).join(", ") || "(none)"}`,
          );
        const metrics = { ...current.metrics };
        delete metrics[input.metric];
        next[input.perspective] = { ...current, metrics };
        return next;
      },
    );
    return ok({ perspectives: result.value }, result.write);
  },
});

export const retroCommands = [retroPerspective, retroMetric, retroRemove];
