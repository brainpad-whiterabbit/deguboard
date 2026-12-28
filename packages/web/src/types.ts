// 画面が使う型。core からは型だけを取り、実行時のコードは取り込まない（web は core の型と CommandClient にだけ依存する。ADR-033）

import type {
  AskAction,
  AskCandidate,
  AskFormat,
  AskMenu,
  AskTarget,
  AskView,
  BaseSource,
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingMode,
  BranchingModeName,
  BranchingModeValues,
  BranchingChange,
  BranchingSetResult,
  BranchingUnit,
  BranchingView,
  ConfigField,
  ConfigScope,
  ConfigShowView,
  DataRemoteView,
  DecisionEffect,
  Epic,
  EpicDetail,
  EpicRow,
  HistoryChange,
  HistoryEvent,
  HistoryLog,
  Iteration,
  IterationDetail,
  LabelAxis,
  LabelAxisCandidate,
  LabelListView,
  MovePermission,
  Plan,
  PlanBrief,
  PlanRow,
  Priority,
  Progress,
  RetroMetric,
  RetroPerspective,
  RunSummary,
  RunView,
  Status,
  Ticket,
  TicketDetail,
  TicketRow,
  TicketRunsView,
  WhoamiView,
  WorkflowDiagram,
  WorkflowRow,
  WorkflowSection,
} from "@deguboard/core";
import { msg } from "./l10n.js";

export type {
  AskAction,
  AskCandidate,
  AskFormat,
  AskMenu,
  AskTarget,
  AskView,
  BaseSource,
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingMode,
  BranchingModeName,
  BranchingModeValues,
  BranchingChange,
  BranchingSetResult,
  BranchingUnit,
  BranchingView,
  ConfigField,
  ConfigScope,
  ConfigShowView,
  DataRemoteView,
  DecisionEffect,
  Epic,
  EpicDetail,
  EpicRow,
  HistoryChange,
  HistoryEvent,
  HistoryLog,
  Iteration,
  IterationDetail,
  LabelAxis,
  LabelAxisCandidate,
  LabelListView,
  Plan,
  PlanBrief,
  PlanRow,
  Priority,
  Progress,
  RetroMetric,
  RetroPerspective,
  RunSummary,
  RunView,
  Status,
  Ticket,
  TicketDetail,
  TicketRow,
  TicketRunsView,
  WhoamiView,
  WorkflowDiagram,
  WorkflowRow,
  WorkflowSection,
};

/** カンバンの列の順。abandoned は既定で隠す（UI-2） */
export const STATUSES = [
  "todo",
  "in_progress",
  "review",
  "done",
  "abandoned",
] as const satisfies readonly Status[];
export const BOARD_STATUSES = [
  "todo",
  "in_progress",
  "review",
  "done",
] as const satisfies readonly Status[];
/** 終わった Status（done・abandoned）。core の isTerminal の写し（web は core の実行時のコードを取り込まない） */
export function isFinished(status: Status): status is "done" | "abandoned" {
  return status === "done" || status === "abandoned";
}
/**
 * 検索語に当たるか：番号・タイトル（labels なら加えてラベル）の部分一致。前後の空白は除き、大文字小文字は区別しない。
 * 空の検索語はすべてに当たる。core の matchesQuery（ticket list の query）の写しで、同じ結果になることを types.test.ts で確かめる
 */
export function ticketMatchesQuery(
  t: Pick<Ticket, "id" | "title" | "labels">,
  query: string,
  labels = true,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    t.id.toLowerCase().includes(q) ||
    t.title.toLowerCase().includes(q) ||
    (labels && t.labels.some((l) => l.toLowerCase().includes(q)))
  );
}
/** 文字列が Status の値か（履歴の変更の値は Status とは限らない） */
export function isStatus(value: string | null): value is Status {
  return (STATUSES as readonly string[]).includes(value ?? "");
}
export const PRIORITIES = ["low", "medium", "high"] as const satisfies readonly Priority[];

/** Iteration と Epic の状態の表示名 */
export const ITERATION_LABELS: Record<Iteration["status"], string> = {
  planned: msg("予定"),
  active: msg("進行中"),
  closed: msg("終了"),
};
export const EPIC_LABELS: Record<Epic["status"], string> = {
  open: msg("進行中"),
  closed: msg("終了"),
};

/** 絞り込みで「担当者なし」を表す値。主体の ID（`eiki` / `eiki/agent`）とは重ならない */
export const NO_CLAIM = "-";

/** 担当者の短い表示。ID は `eiki` / `eiki/agent` の形でそのまま出す。旧 ID（user@host）は @ の前だけにし、全文はツールチップで読む */
export function actorLabel(id: string): string {
  return id.split("@")[0] || id;
}

/**
 * 担当者が操作している人本人か、その人の agent か。判定は core の whoami が返す own_ids に含まれるかだけで決める
 * （本人とみなす ID は core の ownActorIds が 1 か所で決める）。操作している人が分からない（読み込み前）なら false
 */
export function isOwnAssignee(me: Pick<WhoamiView, "own_ids"> | null, assignee: string): boolean {
  return !!me && me.own_ids.includes(assignee);
}

/** 担当者の絞り込みの選択肢：出てくる assignee（名前順）と、担当者のないチケットがあれば「なし」 */
export function claimOptions(tickets: readonly Ticket[]): string[] {
  const ids = [...new Set(tickets.flatMap((t) => (t.assignee ? [t.assignee] : [])))].sort();
  if (ids.length === 0) return [];
  return tickets.some((t) => !t.assignee) ? [...ids, NO_CLAIM] : ids;
}

/** 担当者の絞り込み。空はすべて、NO_CLAIM は担当者のないもの */
export function matchesClaim(ticket: Ticket, claim: string): boolean {
  if (!claim) return true;
  if (claim === NO_CLAIM) return !ticket.assignee;
  return ticket.assignee === claim;
}

/** Epic で絞り込むときに「Epic に入っていないチケット」を選ぶ値（バックログとカンバンで同じ） */
export const NO_EPIC = "-";

/** Epic の絞り込み。空はすべて、NO_EPIC は Epic に入っていないもの */
export function matchesEpic(ticket: Pick<Ticket, "epic">, epic: string): boolean {
  if (!epic) return true;
  if (epic === NO_EPIC) return !ticket.epic;
  return ticket.epic === epic;
}

/** workflow.show の出力のうち画面が使うもの（Status の動きの権限は core の MovePermission のまま） */
export interface WorkflowView {
  /** Status の表示名（workflow.yaml の states の label。書いていない Status は core の既定） */
  labels: Record<Status, string>;
  /** Status の動きごとの、人とエージェントの権限。前の版の画面が残した cache の Workflow にはないので省けるようにする */
  moves?: readonly MovePermission[];
  /**
   * states を書き換えていなければ出る Status の表示名（core の既定の文のまま）。labels と同じ文なら訳す（shownWorkflow）。
   * 前の版の画面が残した cache の Workflow にはないので省けるようにし、ないときは訳さない
   */
  default_labels?: Record<Status, string>;
  /** Run の step の語彙と表示名（core が固定で持つ）。前の版の画面が残した cache にはないので省けるようにする */
  steps?: readonly { id: string; label: string }[];
  /** workflow.yaml があるか。ないときはどの値も core の既定（設定画面の Workflow のタブが知らせる）。前の版の cache にはないので省けるようにする */
  exists?: boolean;
  /**
   * workflow.yaml の 6 つの項目と、その下の値の行（値の種類・今の値・既定・既定と違うか）。設定画面の Workflow のタブが写すだけで出す（UI-14）。
   * 前の版の画面が残した cache の Workflow にはないので省けるようにし、ないときは読み直しを待つ
   */
  sections?: readonly WorkflowSection[];
  /** 設定画面の Workflow のタブの図の並び（sections の行のキーだけを持つ）。前の版の cache にはないので省けるようにし、ないときは読み直しを待つ */
  diagram?: WorkflowDiagram;
  /** 権限の値ごとの、人・エージェント・--auto の流れのエージェントへの効き方。図の印を決めるのに使う。前の版の cache にはない */
  effects?: readonly DecisionEffect[];
}

/**
 * plan.show の出力（core は型に名前を付けて出さないので、形をここに写す）。Plan 全体の待ち（waiting）は持たず、
 * チケットごとの待ちの相手は items[].waiting に、着手できるかは items[].ready にある。items は Plan の順で、消えたチケットは入らない（警告に出る）
 */
export type PlanDetail = Plan & {
  status: PlanRow["status"];
  progress: Progress;
  ready: PlanRow["ready"];
  next: PlanRow["next"];
  items: (Ticket & { waiting: string[]; ready: boolean })[];
};

/**
 * Status の選択に並べる Status：今の Status と、今から移れる Status（STATUSES の順）。判定は core が workflow.show の moves に
 * 入れた権限を読むだけで、画面は Workflow を解釈しない（ST-2）。人には聞かずにできる動きだけを並べ（理由の要る --override は
 * 画面から渡せない）、エージェントには拒否される動きを外す。主体か moves が分からなければ絞らない。
 * requires は事実を画面で持たないので見ず、満たさないときは ticket.move の拒否で理由を出す
 */
export function movableStatuses(
  current: Status,
  moves: WorkflowView["moves"],
  kind: WhoamiView["kind"] | undefined,
): Status[] {
  return STATUSES.filter((to) => {
    if (to === current) return true;
    const move = moves?.find((m) => m.from === current && m.to === to);
    if (!move || !kind) return true;
    return kind === "human" ? move.human === "allow" : move.agent !== "reject";
  });
}

/** 優先度の並びの順位（high が 0）。行の並べ替え（components/row-sort.ts）も使う */
export const PRIORITY_RANK: Record<Priority, number> = { high: 0, medium: 1, low: 2 };

function ticketNumber(id: string): number {
  return Number(id.slice(1));
}

/** 優先度（high → low）、同じなら番号の順（UI-3、IT-3） */
export function byPriorityThenNumber(a: Ticket, b: Ticket): number {
  return (
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || ticketNumber(a.id) - ticketNumber(b.id)
  );
}

export function byNumber(a: { id: string }, b: { id: string }): number {
  return ticketNumber(a.id) - ticketNumber(b.id);
}
