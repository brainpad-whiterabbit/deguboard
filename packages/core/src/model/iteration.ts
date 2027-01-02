// Iteration（iterations/s3.yaml。requirements.md 5.6、期間は実績だけを持つ判断は ADR-009）。所属はチケットの iteration で表し、ここに一覧は持たない（IT-2）

import { z } from "zod";
import { baseCreatedSchema, isoDateTime, RETIRED_PROJECT_KEYS } from "./common.js";
import { compareIds, iterationIdSchema } from "./id.js";

export const ITERATION_STATUSES = ["planned", "active", "closed"] as const;

/**
 * 関所を持つ流れの段階（dg checkpoint が受ける名前）。plan は Plan の承認の記録（approved_by）が受け持つので、関所を持たない
 */
export const CHECKPOINT_STAGES = ["assign", "inspect", "audit", "release", "retro"] as const;
export type CheckpointStage = (typeof CHECKPOINT_STAGES)[number];

/**
 * 入る関所の記録の名前（dg checkpoint <段階> --enter が足す）。段階の名前に .enter を付ける（workflow.yaml の行の鍵 flow.<段階>.enter と同じ形）。
 * 段階の名前に . は入らないので、終わりの関所の記録とも独自の段階の名前とも重ならない。
 * 記録に印の欄を足さずに名前で分けるのは、入る関所を知らない版の dg が、段階の名前の記録を終わりの関所として数えるため
 * （リリースの関所を通った・独自の段階を終えた、と読み違える）。知らない名前の記録は数えない
 */
const ENTER_SUFFIX = ".enter";
export const enterCheckpointName = (stage: string) => `${stage}${ENTER_SUFFIX}`;
/** 入る関所の記録なら、その段階の名前。終わりの関所の記録は undefined */
export function enteredStageOf(name: string): string | undefined {
  return name.endsWith(ENTER_SUFFIX) ? name.slice(0, -ENTER_SUFFIX.length) : undefined;
}

/**
 * 関所を通った記録（dg checkpoint が足す。EX-8）。basis は通ったときに見たもの（根拠）で、段階ごとに 1 つ：
 * assign は割り当ての候補、inspect はチケットの事実のハッシュ、audit は done だったチケット。release・retro と入る関所の記録は根拠を持たない。
 * dg flow next は、根拠が今の事実に合う記録だけを数える（commands/flow-records.ts）
 */
export const checkpointSchema = z.looseObject({
  // 名前は文字列で読む（新しい版の dg が足した段階の記録で、古い版の読みを止めない）。段階の名前か、入る関所の記録の名前（enterCheckpointName）
  name: z.string().min(1),
  at: isoDateTime,
  /** 関所を呼んだ主体（`eiki` か `eiki/agent`） */
  by: z.string().min(1),
  /** 承認した人（--auto で聞かずに進めたときは、進めたエージェント）。承認の要らない呼び出しにはない */
  approved_by: z.string().min(1).optional(),
  basis: z
    .looseObject({
      candidates: z.array(z.string()).optional(),
      facts: z.string().optional(),
      done: z.array(z.string()).optional(),
    })
    .optional(),
});
export type Checkpoint = z.output<typeof checkpointSchema>;

const iterationFields = z.looseObject({
  id: iterationIdSchema,
  name: z.string().min(1),
  goal: z.string().default(""),
  status: z.enum(ITERATION_STATUSES).default("planned"),
  /**
   * 中のチケットの base（IT-5）。チケットの指定・Epic の base がないときに claim が使う（model/ticket-base.ts）。人が書くほか、
   * feature モードで単位が iteration のとき、claim が feature ブランチの名前（<ID>-<値>）を書く
   */
  base: z.string().min(1).optional(),
  /** base のブランチを dg が作った記録（claim が書く。common.ts の baseCreatedSchema） */
  base_created: baseCreatedSchema.optional(),
  // 期間は実績だけを持つ：active になった日時（iteration start と、着手（claim・ticket move）の自動の開始で書き、reopen では変えない）と閉じた日時。
  // started_at を書く前に始めた Iteration にはない
  started_at: isoDateTime.optional(),
  closed_at: isoDateTime.optional(),
  // 再開した日時（iteration reopen が書く）。これより前の関所の記録は数えない
  reopened_at: isoDateTime.optional(),
  // 閉じたときの件数（closed のときだけ）
  completed: z.number().int().nonnegative().optional(),
  carried_over: z.number().int().nonnegative().optional(),
  // 関所を通った記録。消さずに足す（無効になった記録も残す）。関所を通るまではない
  checkpoints: z.array(checkpointSchema).optional(),
});

/** 予定の開始日・終了日と Project として前に書いていたキー。読むときは値に出さず、Iteration を書くたびにファイルから消す（Store の retired） */
export const RETIRED_ITERATION_KEYS = ["start", "end", ...RETIRED_PROJECT_KEYS] as const;

// 予定の期間と Project は持たない。古いファイルの start・end・project は形を問わず読み飛ばす
export const iterationSchema = iterationFields.transform(
  ({ start: _start, end: _end, project: _project, ...it }) => it,
);
export type Iteration = z.output<typeof iterationSchema>;

/**
 * 点検の段階の前の名前（inspect は前は check だった）。前の名前で足した記録は、ファイルを書き換えずに、数えるときだけ今の名前で読む
 * （countedCheckpoints）。記録は消さずに足すだけのもので、書き換えると dg history（足された行から関所を拾う）に、通っていない関所が出る。
 * 読まないと、前の版で点検を通した Iteration が点検からやり直しになる。独自の段階には使わせない（workflow/validate.ts。記録を点検と取り違える）
 */
export const FORMER_INSPECT_STAGE = "check";
const FORMER_CHECKPOINT_NAMES: ReadonlyMap<string, string> = new Map([
  [FORMER_INSPECT_STAGE, "inspect"],
  [enterCheckpointName(FORMER_INSPECT_STAGE), enterCheckpointName("inspect")],
]);

/**
 * 数える関所の記録（古い順）。iteration reopen より前の記録は数えない（日時で判定し、記録は消さない）。
 * 時刻は秒までなので、再開と同じ秒の記録は再開のあとに数える（閉じた Iteration を再開した直後に通った関所を落とさない。
 * 再開の前の記録が同じ秒になるには、同じ秒のうちに閉じて再開する必要がある）。
 * 前の名前の記録（FORMER_CHECKPOINT_NAMES）は、今の名前にして返す
 */
export function countedCheckpoints(
  it: Pick<Iteration, "checkpoints" | "reopened_at">,
): Checkpoint[] {
  const reopened = it.reopened_at === undefined ? undefined : Date.parse(it.reopened_at);
  return (it.checkpoints ?? [])
    .filter((c) => reopened === undefined || Date.parse(c.at) >= reopened)
    .map((c) => {
      const name = FORMER_CHECKPOINT_NAMES.get(c.name);
      return name === undefined ? c : { ...c, name };
    });
}

type ActiveCheck = Pick<Iteration, "id" | "status">;

/**
 * ほかに active の Iteration（IT-1。active はカンバンに 1 つ）。自分自身は数えない。
 * いくつもあれば番号の小さいもの。開始・再開の拒否（iteration.start・reopen）と、作業中のチケットの Iteration の規則（IT-4）の
 * 決定（着手で開始できるか・案内する出口）に使う。索引の Iteration から求めるのは commands/work-iteration.ts の otherActiveIn
 */
export function otherActiveOf<T extends ActiveCheck>(
  iterations: Iterable<T>,
  it: Pick<Iteration, "id">,
): T | undefined {
  return [...iterations]
    .filter((i) => i.id !== it.id && i.status === "active")
    .sort((a, b) => compareIds(a.id, b.id))[0];
}

/** ほかに active があって開始・再開を拒否するときの理由 */
export function otherActiveMessage(otherId: string, itId: string, verb: string): string {
  return `${otherId} is active, so ${itId} cannot be ${verb} (only one Iteration can be active). Close ${otherId} first (a person decides whether to close it)`;
}
