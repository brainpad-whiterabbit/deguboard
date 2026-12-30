// 設定画面（config.tsx）の「振り返り」の節：観点と指標の定義を読むだけで出す部品と、出す形（訳・既定との違い・検索の当たり方）。
// 渡された値だけで描き、設定の保存の状態と store には触れない。絞り込みでの当たり方と数は config-counts.ts に置く

import { useId, useState } from "react";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import { isDefaultPerspective, shownDefaultText, tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";
import type { RetroMetric, RetroPerspective } from "../types.js";
import { ConfigFold } from "./config-fold.js";

/** 振り返りの観点の行から頼むときに渡す項目の頭（core の ask の key：retro.perspectives.<id>。ASK_PERSPECTIVE_KEY の写しで、一致はテストが確かめる） */
export const RETRO_ITEM_PREFIX = "retro.perspectives.";

/** 振り返りの節の ID（開け閉めを残す鍵に使う） */
export const RETRO_GROUP = "retro";

/**
 * 振り返りの観点を画面に出す形にする。既定（config.show の defaults の同じ ID の観点）のままの観点（isDefaultPerspective）だけ、
 * 名前と問いを表示言語の訳で出す（shownDefaultText。UI-11）。片方でも書き換えた観点と、既定にない観点は書いたまま出す
 * （観点ごとに決める。名前だけ訳して問いが別の言語になるのを避ける）。指標の定義は訳さない
 */
export function shownRetroPerspectives(
  perspectives: Record<string, RetroPerspective>,
  defaults: Record<string, RetroPerspective>,
): Record<string, RetroPerspective> {
  return Object.fromEntries(
    Object.entries(perspectives).map(([id, p]) => {
      const d = defaultPerspectiveOf(id, defaults);
      if (d === undefined || !isDefaultPerspective(p, d)) return [id, p];
      // 名前と問いは既定と同じと決まったので、比べずに既定の文の訳を引く
      return [
        id,
        {
          ...p,
          name: String(shownDefaultText(d.name)),
          question: String(shownDefaultText(d.question)),
        },
      ];
    }),
  );
}

function defaultPerspectiveOf(
  id: string,
  defaults: Record<string, RetroPerspective>,
): RetroPerspective | undefined {
  return Object.hasOwn(defaults, id) ? defaults[id] : undefined;
}

/**
 * 既定と違う観点（ほかの項目の「変更あり」と同じ印を付ける）。値は名前か問いを書き換えた観点の既定の観点で、既定にない ID の観点は "added"。
 * 既定と同じかは shownRetroPerspectives と同じ isDefaultPerspective で決める
 */
export function retroChanges(
  perspectives: Record<string, RetroPerspective>,
  defaults: Record<string, RetroPerspective>,
): Record<string, RetroPerspective | "added"> {
  const out: Record<string, RetroPerspective | "added"> = {};
  for (const [id, p] of Object.entries(perspectives)) {
    const d = defaultPerspectiveOf(id, defaults);
    if (d === undefined) out[id] = "added";
    else if (!isDefaultPerspective(p, d)) out[id] = d;
  }
  return out;
}

/** 振り返りの節に出す観点 1 つ。指標の open は検索に当たったので定義を開いて出す */
interface RetroMatch {
  id: string;
  perspective: RetroPerspective;
  metrics: { id: string; metric: RetroMetric; open: boolean }[];
}

/** 評価の基準を画面に出す文（表示言語の訳）。検索もこの文に当てるので、出す文と検索する文を 1 か所で作る */
function gradeText(grade: NonNullable<RetroMetric["grade"]>): string {
  return grade.better === "higher"
    ? tr("高いほど良い。{0} 以上は A、{1} 以上は B、ほかは C", grade.a, grade.b)
    : tr("低いほど良い。{0} 以下は A、{1} 以下は B、ほかは C", grade.a, grade.b);
}

/**
 * 振り返りの節に出す観点と指標。検索語が空ならすべてを、定義を閉じて出す。検索語があれば、名前・問いに当たった観点は指標をすべて、
 * 指標の ID・数え方・出どころ・測れないもの・評価の基準（画面に出す文）に当たった観点はその指標だけを出し、当たった指標の定義を開く（大文字小文字は区別しない）
 */
export function retroMatches(
  perspectives: Record<string, RetroPerspective>,
  query: string,
): RetroMatch[] {
  const q = query.trim().toLowerCase();
  const hit = (s: string | undefined) => s !== undefined && s.toLowerCase().includes(q);
  const out: RetroMatch[] = [];
  for (const [id, perspective] of Object.entries(perspectives)) {
    const metrics = Object.entries(perspective.metrics).map(([mid, metric]) => ({
      id: mid,
      metric,
      open:
        q !== "" &&
        [
          mid,
          metric.definition,
          metric.unmeasured,
          ...metric.sources,
          metric.grade !== undefined ? gradeText(metric.grade) : undefined,
        ].some((s) => hit(s)),
    }));
    if (!q) {
      out.push({ id, perspective, metrics });
      continue;
    }
    const own = hit(perspective.name) || hit(perspective.question);
    const shown = own ? metrics : metrics.filter((m) => m.open);
    if (own || shown.length > 0) out.push({ id, perspective, metrics: shown });
  }
  return out;
}

/**
 * 「振り返り」の節。読むだけで入力欄は置かない（観点と定義は振り返りの dg retro が検査して書く）。
 * 観点はほかの項目と同じ行（名前・ID・札、その下に問いを 1 行の説明として折り返して出す）にし、その下に指標の ID のチップを並べる。
 * 指標の定義・出どころ・測れないもの・評価の基準（ある指標だけ）は、チップを押したときと検索で当たったときだけ出す（RetroMetrics）。
 * changes は既定と違う観点（retroChanges）で、ほかの項目と同じ左の線と「変更あり」の札を付ける
 */
export function RetroSection({
  perspectives,
  query,
  count,
  changes,
  open,
  onOpen,
}: {
  perspectives: RetroMatch[];
  /** 検索語。変わったら、押して開いた指標を忘れて検索に当たった指標を開く（RetroMetrics） */
  query: string;
  /** 見出しに出す観点の数（検索で絞る前） */
  count: number;
  changes: Record<string, RetroPerspective | "added">;
  open: boolean;
  onOpen(open: boolean): void;
}) {
  const changed = Object.keys(changes).length;
  return (
    <ConfigFold
      id={RETRO_GROUP}
      className="config-retro"
      label={tr("振り返り")}
      count={tr("観点 {0}", count)}
      changed={changed > 0 ? tr("変更 {0}", changed) : null}
      open={open}
      onOpen={onOpen}
    >
      <p className="config-summary muted">
        {trNode(
          "振り返りの観点と、人が承認した指標の定義。ここでは読むだけで、定義は振り返りで承認したものを {0} が書く",
          <code>dg retro metric</code>,
        )}
      </p>
      {perspectives.length === 0 ? <p className="empty">{tr("観点がない")}</p> : null}
      {perspectives.map(({ id, perspective, metrics }) => {
        const count = Object.keys(perspective.metrics).length;
        const change = Object.hasOwn(changes, id) ? changes[id] : undefined;
        return (
          <div
            key={id}
            className={`config-field config-retro-perspective${change !== undefined ? " modified" : ""}`}
            data-perspective={id}
          >
            {/* 観点の行からは、その観点だけの振り返りを頼む（項目は retro.perspectives.<id>。候補と依頼文は core の ask が決める） */}
            <AskSpotBox
              className="config-field-head"
              targets={[]}
              label={tr("振り返りの観点 {0}", id)}
              section={ASK_SECTIONS.configRow}
              item={`${RETRO_ITEM_PREFIX}${id}`}
            >
              <strong className="config-name">{perspective.name}</strong>
              <code className="config-key">{id}</code>
              {change !== undefined ? (
                <span
                  className="badge config-modified"
                  title={
                    change === "added"
                      ? tr("既定にない観点")
                      : tr(
                          "既定は {0}",
                          `${String(shownDefaultText(change.name))}: ${String(shownDefaultText(change.question))}`,
                        )
                  }
                >
                  {tr("変更あり")}
                </span>
              ) : null}
              {count > 0 ? (
                <span className="badge config-retro-count">{tr("指標 {0}", count)}</span>
              ) : (
                <span className="badge config-retro-none">{tr("指標なし")}</span>
              )}
            </AskSpotBox>
            <p className="config-summary muted config-retro-question">{perspective.question}</p>
            {count === 0 ? (
              <p className="config-hint muted">
                {tr("指標は振り返りで提案し、人が承認するとここに出る")}
              </p>
            ) : null}
            {metrics.length > 0 ? (
              <RetroMetrics perspective={id} metrics={metrics} query={query} />
            ) : null}
          </div>
        );
      })}
    </ConfigFold>
  );
}

/**
 * 観点の指標。ID のチップ（押すと開け閉めするボタン。aria-expanded で開いているかを伝える）を折り返して並べ、
 * 開いた指標だけ、チップの下に定義（数え方の全文）・出どころ・測れないもの・評価の基準（ある指標だけ）を出す。定義の文は dg retro が照らす正本なので訳さない。
 * 開いているかは、利用者が押したチップはその向き、押していないチップは検索に当たったか（RetroMatch の open）で決め、検索語が変わったら押した分を忘れる
 */
function RetroMetrics({
  perspective,
  metrics,
  query,
}: {
  perspective: string;
  metrics: RetroMatch["metrics"];
  query: string;
}) {
  const [pressed, setPressed] = useState<{ query: string; open: Record<string, boolean> }>({
    query,
    open: {},
  });
  // 検索語が変わったら、押して開け閉めした分を捨てて検索に当たった指標を開く（描画の中で前の検索語と比べて直す）
  if (pressed.query !== query) setPressed({ query, open: {} });
  const isOpen = (m: RetroMatch["metrics"][number]) =>
    pressed.query === query && Object.hasOwn(pressed.open, m.id) ? pressed.open[m.id]! : m.open;
  const baseId = useId();
  const detailId = (mid: string) => `${baseId}-${mid}`;
  return (
    <>
      <div className="chip-row config-retro-chips">
        {metrics.map((m) => {
          const open = isOpen(m);
          return (
            <button
              key={m.id}
              type="button"
              className="chip config-retro-chip"
              data-metric={`${perspective}.${m.id}`}
              aria-expanded={open}
              aria-controls={open ? detailId(m.id) : undefined}
              onClick={() =>
                setPressed((p) => ({ query: p.query, open: { ...p.open, [m.id]: !open } }))
              }
            >
              <code>{m.id}</code>
            </button>
          );
        })}
      </div>
      {metrics
        .filter((m) => isOpen(m))
        .map((m) => (
          <div
            key={m.id}
            id={detailId(m.id)}
            className="config-retro-metric"
            data-metric-detail={`${perspective}.${m.id}`}
          >
            <code className="config-key">{m.id}</code>
            <dl className="config-detail">
              <dt>{tr("数え方")}</dt>
              <dd>{m.metric.definition}</dd>
              <dt>{tr("数字の出どころ")}</dt>
              <dd>
                <ul>
                  {m.metric.sources.map((s, i) => (
                    <li key={`${i}-${s}`}>
                      <code>{s}</code>
                    </li>
                  ))}
                </ul>
              </dd>
              {m.metric.unmeasured !== undefined ? (
                <>
                  <dt>{tr("この指標で測れないもの")}</dt>
                  <dd>{m.metric.unmeasured}</dd>
                </>
              ) : null}
              {/* 評価の基準は任意。基準のない指標は評価しないので、見出しごと出さない */}
              {m.metric.grade !== undefined ? (
                <>
                  <dt>{tr("評価の基準")}</dt>
                  <dd className="config-retro-grade">{gradeText(m.metric.grade)}</dd>
                </>
              ) : null}
            </dl>
          </div>
        ))}
    </>
  );
}
