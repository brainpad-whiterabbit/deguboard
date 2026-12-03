// 型検査用。実装は retro-metrics.mjs

/** 1 つの回について、dg・gh から読んだ事実（読めなかったものは null） */
export interface IterationFacts {
  id: string;
  /** dg iteration list の要素（status・completed・carried_over） */
  iteration: { id: string; status: string; completed?: number; carried_over?: number } | null;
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
  /** 前の閉じた回の ID */
  prevId: string | null;
  /** dg ticket list --label retro-<前の S> --include-abandoned の data */
  prevTry: any[] | null;
}

export interface RetroInput {
  target: string;
  /** config の retro.perspectives */
  perspectives: Record<string, { metrics?: Record<string, { definition?: string }> }>;
  /** 古い順の回の事実 */
  iterations: IterationFacts[];
  /** dg metrics sources（絞り込みなし）の data.tickets */
  allSources: any[] | null;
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
  values?: Record<string, Record<string, unknown>>;
}

export const EXPECTED_DEFINITIONS: Record<string, string>;
export const RECENT_LIMIT: number;
export const GH_METRICS: Set<string>;
export function selectIterations(
  iterations: { id: string; status: string; closed_at?: string | null }[],
  target: string,
): { ids: string[]; prev: Record<string, string | null> };
export function ghUsability(
  reviewMode: string | undefined,
  authStatus: "ok" | "missing" | "failed",
): { usable: boolean; reason: string };
export function outOfScopeReason(id: string, definition: string | undefined): string | null;
export function computeRetroMetrics(input: RetroInput): {
  target: string;
  iterations: string[];
  gh: { usable: boolean; reason: string };
  metrics: MetricResult[];
};
