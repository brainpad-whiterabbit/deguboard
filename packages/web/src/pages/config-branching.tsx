// 設定画面の「ブランチ戦略」の節の先頭（UI-14）。core の config.branching が返す、値から読み取ったモードと git のグラフのデータを
// 描くだけで、モードの判定も、レーン・分かれ目・合流とその方法の決め方も画面では持たない（core の model/branching-graph.ts）。
// 画面が決めるのは、レーンの並べ方と座標だけ（branchingLayout）：長く続くレーンを core の順に置き、その base の作業ブランチのレーンを
// すぐ下に置く。横の位置は、Epic・Iteration の base の分かれ目、作業ブランチ、統合の合流の順に左から並べる（時刻ではなく順番の図）。
// モードは記録せず値から毎回読むので、節の値を保存したら設定画面が config.branching を読み直してここを描き直す。
// ここは読むだけで、モードを選んで書く欄は別の部品（config-branching-set.tsx）。設定画面がそれを children として図の直下に置く

import type { ReactNode } from "react";
import { msg, tr } from "../l10n.js";
import type {
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingModeValues,
  BranchingView,
} from "../types.js";

/**
 * モードの中の値の表示名。鍵は core の BranchingModeValues（model/branching.ts）の値の名前で、名前を足すか変えると型が知らせる。
 * 前の版の core が返す、ここにない名前はそのまま出す
 */
const MODE_VALUE_LABELS: Record<keyof Required<BranchingModeValues>, string> = {
  base: msg("基準のブランチ"),
  branches: msg("長く続くブランチ"),
  develop: msg("集めるブランチ"),
  main: msg("統合先"),
  hotfixLabel: msg("hotfix のラベル"),
  hotfixPrefix: msg("hotfix の接頭辞"),
  envs: msg("環境の並び"),
};

/** モードの中の値の表示名（モードを選んで書く欄の見出しにも使う） */
export function modeValueLabel(key: string): string {
  const label = (MODE_VALUE_LABELS as Record<string, string | undefined>)[key];
  return label === undefined ? key : tr(label);
}

/** モードの中の値を、表示名と値の組にする。環境の並びは統合の順なので矢印でつなぐ */
export function modeValues(mode: BranchingView["mode"]): [string, string][] {
  return Object.entries(mode)
    .filter(([key]) => key !== "mode")
    .map(([key, value]) => {
      const text = Array.isArray(value) ? value.join(key === "envs" ? " → " : ", ") : String(value);
      return [modeValueLabel(key), text];
    });
}

const ROW = 36;
const TOP = 20;
const STEP = 44;
const WORK = 64;
const FORK = 14;

/** レーンの行。key は work なら base と名前の組（core の約束で、work は name と base の組で一意） */
export interface LaneRow {
  key: string;
  lane: BranchingLane;
  y: number;
  /** 線の始まりと終わり（work は分かれ目から合流まで） */
  x0: number;
  x1: number;
  note: string;
}

/** グラフの座標。描く線はどれも core の lanes・forks・merges の 1 件に当たる */
export interface BranchingLayout {
  width: number;
  height: number;
  rows: LaneRow[];
  /** 作業ブランチのレーンの分かれ目と合流（merge は core の kind work の合流。ないときは合流を描かない） */
  works: { key: string; baseY: number; forked: boolean; merge: BranchingMerge | undefined }[];
  /** Epic・Iteration の base の分かれ目（core の kind base の分かれ目） */
  baseForks: { fromY: number; toY: number; x: number }[];
  /** 統合の合流（core の kind promote の合流） */
  promotes: { merge: BranchingMerge; fromY: number; toY: number; x: number }[];
}

const keyOf = (lane: BranchingLane) =>
  lane.kind === "work" ? JSON.stringify([lane.base, lane.name]) : lane.name;

/** 文字の幅の見積もり（等幅でない字の幅を、全角は字の大きさ、ほかは 0.6 倍とみなす） */
function textWidth(text: string, size: number): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 0xff ? size : size * 0.6;
  return w;
}

/** レーンの名前の下に出す 1 行：既定の base か・導くラベル・base にする Epic と Iteration */
function noteOf(lane: BranchingLane): string {
  const parts: string[] = [];
  if (lane.kind === "work") parts.push(tr("作業ブランチ"));
  if (lane.default) parts.push(tr("既定の base"));
  if (lane.labels.length > 0) parts.push(tr("ラベル {0} のチケット", lane.labels.join(", ")));
  const groups = [...lane.epics, ...lane.iterations];
  if (groups.length > 0) parts.push(tr("{0} の base", groups.join(", ")));
  return parts.join(" · ");
}

/** レーンの並べ方と座標を決める。何をどこへどう入れるかは graph のまま描く */
export function branchingLayout(graph: BranchingGraph): BranchingLayout {
  const longLived = graph.lanes.filter((l) => l.kind !== "work");
  const ordered: BranchingLane[] = [];
  for (const lane of longLived)
    ordered.push(lane, ...graph.lanes.filter((w) => w.kind === "work" && w.base === lane.name));
  // base が長く続くレーンにない work（core の約束では起きない）も落とさずに末尾へ置く
  ordered.push(...graph.lanes.filter((l) => !ordered.includes(l)));

  const notes = ordered.map(noteOf);
  const labelWidth = Math.min(
    280,
    Math.max(
      96,
      ...ordered.map((l, i) => Math.max(textWidth(l.name, 13), textWidth(notes[i]!, 11)) + 16),
    ),
  );
  const yOf = new Map(ordered.map((l, i) => [keyOf(l), TOP + i * ROW]));
  const longY = (name: string) => yOf.get(name);

  let cursor = labelWidth + 16;
  const starts = new Map<string, number>();
  const baseForks: BranchingLayout["baseForks"] = [];
  for (const fork of graph.forks) {
    if (fork.kind !== "base") continue;
    const fromY = longY(fork.from);
    const toY = longY(fork.to);
    if (fromY === undefined || toY === undefined) continue;
    baseForks.push({ fromY, toY, x: cursor });
    starts.set(fork.to, cursor + FORK);
    cursor += 28;
  }

  const spans = new Map<string, [number, number]>();
  const works: BranchingLayout["works"] = [];
  let lastMerge = cursor;
  for (const lane of ordered) {
    if (lane.kind !== "work" || lane.base === null) continue;
    const baseY = longY(lane.base);
    if (baseY === undefined) continue;
    const key = keyOf(lane);
    spans.set(key, [cursor, cursor + WORK]);
    works.push({
      key,
      baseY,
      forked: graph.forks.some(
        (f) => f.kind === "work" && f.from === lane.base && f.to === lane.name,
      ),
      merge: graph.merges.find(
        (m) => m.kind === "work" && m.from === lane.name && m.to === lane.base,
      ),
    });
    lastMerge = cursor + WORK;
    cursor += STEP;
  }

  cursor = Math.max(cursor, lastMerge) + 20;
  const promotes: BranchingLayout["promotes"] = [];
  for (const merge of graph.merges) {
    if (merge.kind !== "promote") continue;
    const fromY = longY(merge.from);
    const toY = longY(merge.to);
    if (fromY === undefined || toY === undefined) continue;
    promotes.push({ merge, fromY, toY, x: cursor });
    cursor += 24 + textWidth(methodText(merge), 10) + 12;
  }
  const width = cursor + 16;

  const rows = ordered.map((lane, i): LaneRow => {
    const key = keyOf(lane);
    const span = spans.get(key);
    return {
      key,
      lane,
      y: yOf.get(key)!,
      x0: span ? span[0] : (starts.get(lane.name) ?? labelWidth + 8),
      x1: span ? span[1] : width - 8,
      note: notes[i]!,
    };
  });
  return {
    width,
    height: TOP + Math.max(ordered.length - 1, 0) * ROW + 24,
    rows,
    works,
    baseForks,
    promotes,
  };
}

/** 合流の方法の表示。dg merge が拒む方法には印を付ける */
function methodText(merge: BranchingMerge): string {
  return merge.refused ? tr("{0}（拒まれる）", merge.method) : merge.method;
}

/** 2 つの行を結ぶ曲線（x0 の from の行から x1 の to の行へ） */
function curve(x0: number, y0: number, x1: number, y1: number): string {
  const mid = (x0 + x1) / 2;
  return `M${x0} ${y0} C${mid} ${y0} ${mid} ${y1} ${x1} ${y1}`;
}

/** 合流の線の飾り（統合か、dg merge が拒むか） */
function mergeClass(merge: BranchingMerge): string {
  return `config-branching-merge${merge.kind === "promote" ? " promote" : ""}${merge.refused ? " refused" : ""}`;
}

/** git のグラフ。名前の列と線の列を 1 つの SVG に描く */
function BranchingGraphSvg({ graph }: { graph: BranchingGraph }) {
  const layout = branchingLayout(graph);
  const rowOf = new Map(layout.rows.map((r) => [r.key, r]));
  return (
    <svg
      className="config-branching-graph"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={layout.width}
      height={layout.height}
      role="img"
      aria-label={tr("ブランチ戦略の git のグラフ")}
    >
      {layout.baseForks.map((f, i) => (
        <path
          key={`fork-${i}`}
          className="config-branching-line"
          d={curve(f.x, f.fromY, f.x + FORK, f.toY)}
        />
      ))}
      {layout.rows.map((r) => (
        <g key={r.key} data-lane={r.lane.name} data-kind={r.lane.kind}>
          <text
            className={`config-branching-name${r.lane.kind === "work" ? "" : " long"}`}
            x={6}
            y={r.y + (r.note ? -1 : 4)}
          >
            {r.lane.name}
          </text>
          {r.note ? (
            <text className="config-branching-note" x={6} y={r.y + 12}>
              {r.note}
            </text>
          ) : null}
          <path
            className={`config-branching-line ${r.lane.kind}${r.lane.default ? " default" : ""}`}
            d={`M${r.x0} ${r.y} L${r.x1} ${r.y}`}
          />
        </g>
      ))}
      {layout.works.map((w) => {
        const r = rowOf.get(w.key)!;
        return (
          <g key={`work-${w.key}`}>
            {w.forked ? (
              <path
                className="config-branching-line work"
                d={curve(r.x0 - FORK, w.baseY, r.x0, r.y)}
              />
            ) : null}
            <circle className="config-branching-commit" cx={(r.x0 + r.x1) / 2} cy={r.y} r={4} />
            {w.merge ? (
              <>
                <path className={mergeClass(w.merge)} d={curve(r.x1, r.y, r.x1 + FORK, w.baseY)} />
                <circle
                  className={`${mergeClass(w.merge)} dot`}
                  cx={r.x1 + FORK}
                  cy={w.baseY}
                  r={4.5}
                />
                <text
                  className="config-branching-method"
                  x={(r.x0 + r.x1) / 2}
                  y={r.y - 7}
                  textAnchor="middle"
                >
                  {methodText(w.merge)}
                </text>
              </>
            ) : null}
          </g>
        );
      })}
      {layout.promotes.map((p, i) => (
        <g key={`promote-${i}`}>
          <path className={mergeClass(p.merge)} d={curve(p.x, p.fromY, p.x + 20, p.toY)} />
          <circle className={`${mergeClass(p.merge)} dot`} cx={p.x + 20} cy={p.toY} r={5.5} />
          <text className="config-branching-method" x={p.x + 24} y={(p.fromY + p.toY) / 2 + 4}>
            {methodText(p.merge)}
          </text>
        </g>
      ))}
    </svg>
  );
}

/** 読み取ったモードの表示名（どのモードの値とも一致しなければカスタム）。節の先頭と、閉じた節の見出し（config.tsx）が出す */
export function branchingModeName(mode: BranchingView["mode"]): string {
  return mode.mode === "custom" ? tr("カスタム") : mode.mode;
}

/**
 * モードの行の下の注記。図より先に目に入るので短くし（狭い幅では折り返して全文を出す。切り詰めない）、
 * 細部（dg の動きはモードで変わらないこと、グラフのデータ）は dg config branching --help に任せる
 */
const OVERVIEW_NOTE = msg(
  // 「下の値」とは書かない（値の多くは「個別に調整」に畳むので、下を見ても値が見えない）
  "モードはこの節の値から毎回読み取り、記録しない。図は dg がどこから切り、どこへどう入れるか",
);

/**
 * 節の先頭：読み取ったモードと中の値（どのモードの値とも一致しなければカスタム）、git のグラフと合流の一覧、その直下の children。
 * view がまだなければ読み込み中、読めなければその理由を出す（ほかの項目の欄は使える）
 */
export function BranchingOverview({
  view,
  error,
  children,
}: {
  view: BranchingView | null;
  error: string | null;
  /** 図の直下に出すもの（設定画面はモードを選んで書く欄を置く）。読み込み中と読めないときは出さない */
  children?: ReactNode;
}) {
  if (error !== null && view === null)
    return (
      <p className="error config-branching-error">{tr("ブランチ戦略を読めない: {0}", error)}</p>
    );
  if (view === null) return <p className="muted">{tr("読み込み中…")}</p>;
  const { mode, graph } = view;
  const values = modeValues(mode);
  return (
    <div className="config-branching">
      <p className="config-branching-mode">
        <strong>{tr("読み取ったモード")}</strong>{" "}
        <span className="badge config-branching-mode-name">{branchingModeName(mode)}</span>{" "}
        {mode.mode === "custom" ? (
          <span className="muted">{tr("どのモードの値とも一致しない")}</span>
        ) : (
          values.map(([label, text]) => (
            <span key={label} className="config-branching-value">
              {label}: <code>{text}</code>
            </span>
          ))
        )}
      </p>
      <p className="config-summary config-branching-line-note muted">{tr(OVERVIEW_NOTE)}</p>
      {error !== null ? (
        <p className="error config-branching-error">
          {tr("ブランチ戦略を読み直せない: {0}", error)}
        </p>
      ) : null}
      {/* 合流の一覧はグラフを文で読む凡例なので、図（figure）の中に置く */}
      <figure className="config-branching-figure">
        <div className="config-branching-scroll">
          <BranchingGraphSvg graph={graph} />
        </div>
        <figcaption>
          <ul className="config-hint config-branching-merges" aria-label={tr("合流とその方法")}>
            {graph.merges.map((m, i) => (
              <li key={`${i}-${m.from}-${m.to}`} data-merge={`${m.from}>${m.to}`}>
                <code>{m.from}</code> → <code>{m.to}</code>{" "}
                {m.kind === "promote" ? tr("統合 {0}", m.method) : m.method}
                {m.refused ? (
                  <span className="config-branching-refused">
                    {" "}
                    {tr("（review.mode が local の dg merge は squash でないので拒む）")}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </figcaption>
      </figure>
      {children}
    </div>
  );
}
