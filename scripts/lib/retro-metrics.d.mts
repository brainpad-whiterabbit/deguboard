// 型検査用。実装は retro-metrics.mjs

/** 1 つの回について、dg・gh から読んだ事実（読めなかったもの・読まなかったものは null） */
export interface IterationFacts {
  id: string;
  /** dg iteration list の要素（status・completed・carried_over） */
  iteration: { id: string; status: string; completed?: number; carried_over?: number } | null;
  /** dg iteration show <S> の data（started_at・carried_over・progress.by_status） */
  show: any | null;
  /** dg metrics show --iteration <S> の data.total */
  total: any | null;
  /** dg metrics show --iteration <S> --by ticket の data.groups */
  byTicket: any[] | null;
  /** dg metrics sources --iteration <S> の data.tickets */
  sources: any[] | null;
  /** dg ticket list --iteration <S> --include-abandoned の data */
  tickets: any[] | null;
  /** PR 番号ごとの gh pr view の mergedAt（読めなければ null） */
  mergedAt: Record<string, string | null> | null;
  /** dg history --iteration <S> の data（events・shallow・incomplete） */
  history: any | null;
  /** 前の閉じた回の ID */
  prevId: string | null;
  /** retro-<前の S> のラベルのチケット（dg ticket show の data。本文の Target metric の行を読む） */
  prevTry: any[] | null;
}

/** config の retro.perspectives.*.metrics.*.grade */
export interface RetroGrade {
  better: "higher" | "lower";
  a: number;
  b: number;
}

export interface RetroInput {
  target: string;
  /** config の retro.perspectives */
  perspectives: Record<
    string,
    { metrics?: Record<string, { definition?: string; grade?: RetroGrade }> }
  >;
  /** 計算が前提にする推薦の定義の文（指標の ID → 文。expectedDefinitions の結果。チームの定義の文は TEAM_METRICS が持つ） */
  expected: Readonly<Record<string, string>>;
  /** 古い順の回の事実（出す回） */
  iterations: IterationFacts[];
  /** 出す回の前の振り返りの回のうち、iterations にない回の事実（prev-try-moved-rate が前の回の値を計算するのに使う） */
  previous?: IterationFacts[];
  /** dg metrics sources（絞り込みなし）の data.tickets */
  allSources: any[] | null;
  /** dg label list の data（state・axes） */
  labels?: any | null;
  /** dg iteration list の ID の並び */
  order: string[];
  /** gh を使えるか。使えないときはその理由 */
  gh: { usable: boolean; reason: string };
}

export interface MetricResult {
  perspective: string;
  id: string;
  status: "computed" | "out_of_scope";
  reason?: string;
  /** config の評価の基準（ないときは null） */
  grade_criterion?: RetroGrade | null;
  /**
   * 回ごとの値。grade は A / B / C、基準がないか未計測なら —。marks は分母が 5 未満（cannot_judge）と、
   * 後の回に増える指標の対象の回の値（provisional）。reference は評価が「(reference)」で観点の評価に入らないこと
   */
  values?: Record<
    string,
    Record<string, unknown> & {
      grade: "A" | "B" | "C" | "—";
      marks: ValueMark[];
      reference: boolean;
    }
  >;
}

export type ValueMark = "cannot_judge" | "provisional";

/** 観点の評価（対象の回の、参考でない評価のうち最も悪いもの） */
export interface PerspectiveGrade {
  perspective: string;
  grade: "A" | "B" | "C" | "—";
  /** 評価を決めた指標の ID（数える評価がなければ null） */
  worst_metric: string | null;
  /** その指標の評価に使った数 */
  value: number | null;
  /** スクリプト対象外で数えなかった指標の ID */
  out_of_scope: string[];
}

export function expectedDefinitions(
  recommended: Readonly<Record<string, Readonly<Record<string, { definition: string }>>>>,
): Record<string, string>;
export const CALCULATED_METRICS: string[];
export const TEAM_METRICS: Record<
  string,
  { definition: string; calculate: (facts: any, ctx: any) => any }
>;
export const GH_METRICS: Set<string>;
export function valueMarks(id: string, result: unknown, isTarget: boolean): ValueMark[];
export function perspectiveGrades(metrics: MetricResult[], target: string): PerspectiveGrade[];
export function selectIterations(
  iterations: { id: string; status: string; closed_at?: string | null }[],
  target: string,
): { ids: string[]; prev: Record<string, string | null> };
export function ghUsability(
  reviewMode: string | undefined,
  authStatus: "ok" | "missing" | "failed",
): { usable: boolean; reason: string };
export function gradeLetter(
  grade: RetroGrade | undefined | null,
  value: unknown,
): "A" | "B" | "C" | "—";
export function outOfScopeReason(
  id: string,
  definition: string | undefined,
  expected: Readonly<Record<string, string>>,
): string | null;
export function computeRetroMetrics(input: RetroInput): {
  target: string;
  iterations: string[];
  gh: { usable: boolean; reason: string };
  metrics: MetricResult[];
  perspectives: PerspectiveGrade[];
};
