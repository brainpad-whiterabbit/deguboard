// Workflow の形（カンバンに 1 つの workflow.yaml。requirements.md 5.8、ADR-003）。
// ここは YAML の形だけを検証し、意味（事実・境目・段階が既知か、重複）は workflow/validate.ts が検査する。
// どの項目も省け、省いた項目は Core の既定（workflow/resolve.ts）になる

import { z } from "zod";
import { statusSchema } from "./common.js";
import { VERIFY_NAME, VERIFY_SCENES, type VerifyScene } from "./verify.js";

/** 条件に書ける組み込みの事実（WF-2） */
export const FACT_NAMES = [
  "deps_done",
  "branch_exists",
  "branch_pushed",
  "branch_merged",
  "pr_open",
  "pr_draft",
  "pr_merged",
] as const;
export type FactName = (typeof FACT_NAMES)[number];
export type Condition = FactName | `!${FactName}`;

/** 操作する主体。照合（reconcile）は権限の判定でエージェントと同じ側に数える */
export const ACTORS = ["human", "agent", "reconcile"] as const;
export type Actor = (typeof ACTORS)[number];

/** 権限の値（境目の decide と exceptions・flow・governance の値）。主体ごとの判定は workflow/conditions.ts の judgeDecision */
export const DECISIONS = [
  "human_only",
  "always_ask",
  "ask_unless_auto",
  "anyone",
  "agent_only",
] as const;
export type Decision = (typeof DECISIONS)[number];
const decisionSchema = z.enum(DECISIONS);

/** 境目：前へ進む隣どうしの 3 つ。増やせない */
export const BOUNDARIES = [
  { from: "todo", to: "in_progress" },
  { from: "in_progress", to: "review" },
  { from: "review", to: "done" },
] as const;

/** 流れの外の動き。abandon はどこからでも abandoned へ、back は前の Status へ戻す、reopen は終わった Status（done・abandoned）から戻す */
export const EXCEPTION_MOVES = ["abandon", "back", "reopen"] as const;
export type ExceptionMove = (typeof EXCEPTION_MOVES)[number];

/** 権限の値を持つ流れの段階 */
export const FLOW_DECIDED_STAGES = [
  "assign",
  "inspect",
  "plan",
  "audit",
  "release",
  "retro",
] as const;
export type FlowDecidedStage = (typeof FLOW_DECIDED_STAGES)[number];
/** 「入る」の値（enter）を持つ同梱の段階。plan と work は持たない（独自の段階はどれも持つ） */
export const FLOW_ENTER_STAGES = ["assign", "inspect", "audit", "release", "retro"] as const;
export type FlowEnterStage = (typeof FLOW_ENTER_STAGES)[number];
/** 同梱の流れの段階。独自の段階の after と skip に書ける（work は権限の値を持たない） */
export const FLOW_BUNDLED_STAGES = [
  "assign",
  "inspect",
  "plan",
  "work",
  "audit",
  "release",
  "retro",
] as const;
/** 流れの対象の種類（dg flow next の引数が指すもの。dg workflow show の diagram が、段階を返す対象の種類をこの順に並べる） */
export const FLOW_TARGET_KINDS = ["tickets", "plan", "iteration"] as const;
export type FlowTargetKind = (typeof FLOW_TARGET_KINDS)[number];
/** flow の中で段階の名前でない鍵 */
export const FLOW_SKIP_KEY = "skip";

/** カンバンの管理の操作 */
export const GOVERNANCE_OPERATIONS = [
  "delete",
  "config",
  "reassign",
  "epic",
  "create",
  "labels",
] as const;
export type GovernanceOperation = (typeof GOVERNANCE_OPERATIONS)[number];

// 条件は形だけ見る（未知の名前は validate.ts が WF-3 の指摘にする）
const conditionShape = z.string().regex(/^!?[a-z_]+$/, "A condition is a fact name or !fact-name");

/**
 * 同梱の段階の、鍵を書く形。enter はその段階に入るのを誰が決めるか、decide は終わりの関所を誰が決めるか。
 * 値 1 つの書き方は decide の省略形。どちらも省け、省くと Core の既定。enter を持たない段階（plan・work）は validate.ts が指摘する
 */
const bundledStageSchema = z.strictObject({
  enter: decisionSchema.optional(),
  decide: decisionSchema.optional(),
});

/** 独自の段階。after は同梱の段階、guide は手順の文書のリポジトリの中のパス。enter は省ける（省くと Core の既定） */
const customStageSchema = z.strictObject({
  enter: decisionSchema.optional(),
  decide: decisionSchema,
  after: z.enum(FLOW_BUNDLED_STAGES),
  guide: z.string().min(1),
});
export type CustomStageDefinition = z.output<typeof customStageSchema>;

const verifyNameSchema = z
  .string()
  .regex(VERIFY_NAME, "Write a name under verify in config.yaml, not a command");

// 最上位は looseObject：未知の項目は validate.ts が警告にする（新しい版の dg が足した項目で、古い版の遷移と照合を止めない）。
// 項目の中は strictObject と enum で、未知の鍵と値を誤りにする
export const workflowDefinitionSchema = z.looseObject({
  // 鍵が 5 つの Status かは validate.ts が見る（増やした Status を、形の誤りでなく名指しで指摘する）
  states: z.record(z.string(), z.strictObject({ label: z.string().min(1).optional() })).optional(),
  boundaries: z
    .array(
      z.strictObject({
        from: statusSchema,
        to: statusSchema,
        // 省略なら条件なし
        requires: z.array(conditionShape).default([]),
        // 省略ならその境目の Core の既定
        decide: decisionSchema.optional(),
      }),
    )
    .optional(),
  exceptions: z
    .strictObject({ abandon: decisionSchema, back: decisionSchema, reopen: decisionSchema })
    .partial()
    .optional(),
  // 省略なら Core の既定。書けば書いた列だけに上限が付く
  wip: z.partialRecord(statusSchema, z.int().positive()).optional(),
  // 段階の名前 → 同梱の段階（権限の値 1 つか {enter, decide}）か独自の段階。skip は流れから外す段階のリスト
  flow: z
    .record(
      z.string(),
      z.union([decisionSchema, bundledStageSchema, customStageSchema, z.array(z.string())]),
    )
    .optional(),
  governance: z
    .strictObject({
      delete: decisionSchema,
      config: decisionSchema,
      reassign: decisionSchema,
      epic: decisionSchema,
      create: decisionSchema,
      labels: decisionSchema,
    })
    .partial()
    .optional(),
  // 場面 → config の verify の名前（1 つか、回す順のリスト。model/verify.ts）。書くのは名前だけで、コマンドは書けない
  // （利用者のスクリプトを Workflow に置かない）。場面は VERIFY_SCENES から作るので、場面を足せばここも広がる。
  // 名前が config にあるかは、config と合わせて見る側（storage/store.ts）が確かめる
  verify: z
    .strictObject(
      Object.fromEntries(
        VERIFY_SCENES.map((scene) => [
          scene,
          z.union([verifyNameSchema, z.array(verifyNameSchema).min(1)]),
        ]),
      ) as Record<
        VerifyScene,
        z.ZodUnion<[typeof verifyNameSchema, z.ZodArray<typeof verifyNameSchema>]>
      >,
    )
    .partial()
    .optional(),
  // 前の版の transitions（遷移ごとの by・requires）・fields（チケットの任意フィールド）・reconcile（照合の規則。きっかけは
  // Core の固定：workflow/reconcile.ts の RECONCILE_TRIGGERS）はやめたので、未知の項目として警告になり、読まない
});
/** 読める項目の名前。ここにない最上位の鍵は未知の項目 */
export const WORKFLOW_ITEMS = Object.keys(workflowDefinitionSchema.shape);
export type WorkflowDefinition = z.output<typeof workflowDefinitionSchema>;
/** YAML に書く形（どの項目も省ける） */
export type WorkflowDefinitionInput = z.input<typeof workflowDefinitionSchema>;
