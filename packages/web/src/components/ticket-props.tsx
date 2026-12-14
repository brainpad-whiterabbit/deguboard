// チケット詳細（pages/ticket.tsx）と右の列（属性。ticket-props-panel.tsx）が使う部品。
// 編集のボタンで直している間の値（Draft）、属性の 1 行、Status の選択、依存先・依存元の行、Epic・Iteration の選択の項目、読むだけの属性の値と、PR のリンク。
// 依存先が終わったかは ticket.show の pending_deps で決める（パネルの帯と同じ判定）

import { Fragment, type ReactNode } from "react";
import type { Store } from "../store.js";
import {
  type BaseSource,
  PRIORITIES,
  type Priority,
  type Status,
  type TicketDetail,
} from "../types.js";
import { hrefOf } from "../router.js";
import { CopyableCode } from "./copyable-code.js";
import { DateTime } from "./date-time.js";
import type { Choice } from "./inline-edit.js";
import { prHref, PriorityMark, StatusDot, Tags, TicketLink } from "./parts.js";
import { WorktreeRow } from "./worktree-row.js";
import { msg, tr } from "../l10n.js";

/**
 * 編集のボタンで直している間の値（タイトルと本文。属性は右の列でその場で直す）。
 * base は編集を始めたときに読んだ本文で、保存のときに ticket.update に渡し、読んだ後に本文が変わっていれば拒否させる
 */
export interface Draft {
  title: string;
  body: string;
  base: string;
}

export function draftOf(t: TicketDetail): Draft {
  return { title: t.title, body: t.body, base: t.body };
}

/** 詳細の優先度の選択の記号（option には SVG を置けないので文字で添える。印の矢印・= に合わせる） */
const PRIORITY_SYMBOL: Record<Priority, string> = { high: "↑", medium: "=", low: "↓" };

export const PRIORITY_CHOICES: Choice[] = PRIORITIES.map((p) => ({
  value: p,
  label: `${PRIORITY_SYMBOL[p]} ${p}`,
}));

/** カンマ区切りのラベルを一覧にする */
export function parseLabels(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 属性の 1 行（dt と dd） */
export function propRow(key: string, label: string, value: ReactNode) {
  return (
    <Fragment key={key}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </Fragment>
  );
}

/** 値のない属性の「なし」。描くときに訳す（表示言語は起動のときに決まるので、読み込んだときに訳さない） */
function NoneText() {
  return <>{tr("なし")}</>;
}

export const none = (
  <span className="muted">
    <NoneText />
  </span>
);

/** Status の選択。選ぶと ticket.move（Workflow の検査を通る）。statuses は並べる Status */
export function StatusSelect({
  store,
  ticket,
  statuses,
  labelOf,
}: {
  store: Store;
  ticket: TicketDetail;
  statuses: readonly Status[];
  labelOf: (s: Status) => string;
}) {
  const move = async (status: Status) => {
    if (status !== ticket.status) await store.run("ticket.move", { ticket: ticket.id, status });
  };
  return (
    <select
      value={ticket.status}
      onChange={(e) => void move(e.target.value as Status)}
      aria-label="Status"
    >
      {statuses.map((s) => (
        <option key={s} value={s}>
          {labelOf(s)}
        </option>
      ))}
    </select>
  );
}

/** 依存先・依存元の 1 行に出すもの。status は分からなければ null、finished は終わった依存先か */
interface Relation {
  id: string;
  title: string;
  status: Status | null;
  finished: boolean;
}

/** 依存先・依存元の 1 行。頭に Status の丸印を付け、終わった（done・abandoned）依存先は薄くする */
function RelationRow({ d, dimDone }: { d: Relation; dimDone: boolean }) {
  return (
    <div className={dimDone && d.finished ? "dep-finished" : undefined}>
      {d.status ? <StatusDot status={d.status} /> : null}
      <TicketLink id={d.id} title={d.title} />
    </div>
  );
}

/**
 * 属性の値の表示と、Epic・Iteration の選択の項目。
 * 依存先の丸印の Status は、終わっていない依存先は pending_deps のものを使い、一覧にない終わった依存先には丸印を付けない
 */
export function ticketAttrs(store: Store, ticket: TicketDetail) {
  const rowOf = (id: string) => store.tickets.find((t) => t.id === id);
  const dependsOn: Relation[] = ticket.depends_on.map((id) => {
    const pending = ticket.pending_deps.find((p) => p.id === id);
    const row = rowOf(id);
    return {
      id,
      title: row?.title ?? "",
      status: pending ? pending.status : (row?.status ?? null),
      finished: !pending,
    };
  });
  const dependents: Relation[] = ticket.dependents.map((id) => {
    const row = rowOf(id);
    return { id, title: row?.title ?? "", status: row?.status ?? null, finished: false };
  });
  const epicView = ticket.epic ? (
    <a href={hrefOf({ page: "epics", id: ticket.epic })}>
      {ticket.epic} {store.epics.find((e) => e.id === ticket.epic)?.title ?? ""}
    </a>
  ) : (
    none
  );
  const iterationView = ticket.iteration ? (
    <a href={hrefOf({ page: "iterations", id: ticket.iteration })}>{ticket.iteration}</a>
  ) : (
    none
  );
  return {
    epicChoices: [
      { value: "", label: tr("なし") },
      ...store.epics
        .filter((e) => e.status === "open" || e.id === ticket.epic)
        .map((e) => ({ value: e.id, label: `${e.id} ${e.title}` })),
    ] satisfies Choice[],
    iterationChoices: [
      { value: "", label: tr("なし") },
      ...store.iterations
        .filter((i) => i.status !== "closed" || i.id === ticket.iteration)
        .map((i) => ({ value: i.id, label: `${i.id} ${i.name}` })),
    ] satisfies Choice[],
    priorityView: <PriorityMark priority={ticket.priority} />,
    labelsView: <Tags labels={ticket.labels} />,
    epicView,
    iterationView,
    assigneeView: ticket.assignee ?? none,
    // ここから下は読むだけの属性（その場で直さない）
    dependsOnView: dependsOn.length
      ? dependsOn.map((d) => <RelationRow key={d.id} d={d} dimDone />)
      : none,
    dependentsView: dependents.length
      ? dependents.map((d) => <RelationRow key={d.id} d={d} dimDone={false} />)
      : none,
    branchView: ticket.branch ? (
      <>
        <CopyableCode text={ticket.branch} label={tr("ブランチ名をコピー")} />
        {ticket.worktree ? <WorktreeRow path={ticket.worktree} /> : null}
      </>
    ) : (
      none
    ),
    prView: ticket.pr ? <PrLink pr={ticket.pr} webUrl={store.status?.web_url} /> : none,
    // claim が記録した base と出どころ（TK-15）、統合チケットの promote（TK-16）、backport の元（TK-17）。
    // 記録がなければ null で、行も「なし」も出さない（todo のチケットの多くは base を持たないので、「なし」に並べると目に障る）
    baseView: ticket.base ? (
      <>
        <code>{ticket.base}</code>
        {ticket.base_from ? <span className="muted"> {baseFromText(ticket.base_from)}</span> : null}
      </>
    ) : null,
    promoteView: ticket.promote ? (
      <>
        <code>{ticket.promote.from}</code> → <code>{ticket.promote.to}</code>
      </>
    ) : null,
    backportOfView: ticket.backport_of ? (
      <TicketLink id={ticket.backport_of} title={rowOf(ticket.backport_of)?.title ?? ""} />
    ) : null,
    createdByView: ticket.created_by ?? <span className="muted">{tr("不明")}</span>,
    createdView: <DateTime iso={ticket.created_at} />,
    updatedView: <DateTime iso={ticket.updated_at} />,
  };
}

/** base の出どころ（base_from）ごとの表示。鍵は core の BaseSource で、出どころが増えたら型の検査が漏れを知らせる */
const BASE_FROM_LABELS: Record<BaseSource, string> = {
  promote: msg("（統合の入れ先）"),
  ticket: msg("（チケットの指定）"),
  label: msg("（ラベルの決まり）"),
  epic: msg("（Epic の base）"),
  iteration: msg("（Iteration の base）"),
  default: msg("（既定の base）"),
};

/** base の出どころを利用者向けの言葉にする。知らない値（新しい版が書いた記録）は値のまま出す */
export function baseFromText(from: string): string {
  const label = (BASE_FROM_LABELS as Record<string, string>)[from];
  return label === undefined ? tr("（{0} から）", from) : tr(label);
}

/** PR の番号。リモートの Web の URL が分かればそのページへのリンクにする */
export function PrLink({ pr, webUrl }: { pr: number; webUrl?: string | null | undefined }) {
  const href = prHref(webUrl, pr);
  if (!href) return <>#{pr}</>;
  return (
    <a href={href} target="_blank" rel="noreferrer">
      #{pr}
    </a>
  );
}
