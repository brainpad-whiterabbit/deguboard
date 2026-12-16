// 設定画面の「ブランチ戦略」の節の、読み取ったモードと図（UI-14）。core の config.branching が返す、値から読み取ったモードと git のグラフのデータを
// 描くだけで、モードの判定も、レーン・分かれ目・合流とその方法の決め方も画面では持たない（core の model/branching-graph.ts）。
// 画面が決めるのは、レーンの並べ方と座標だけ（branchingLayout）：長く続くレーンを core の順に置き、その base の作業ブランチのレーンを
// すぐ下に置く。横の位置は、Epic・Iteration の base の分かれ目、作業ブランチ、統合の合流の順に左から並べる（時刻ではなく順番の図）。
// モード（config の git.branching.mode）もグラフも config の値で決まるので、節の値を保存したら設定画面が config.branching を読み直してここを描き直す。
// ここは描くだけで、モードを選んで書く欄は別の部品（config-branching-set.tsx）。その部品がここを欄の下に置き、選んでいる間は
// 選んだ値の下見（config.branching.set の dry_run の結果）を渡す。下見は、まだ保存していないことを見出し・札・注記の言葉と破線の枠で示す

import { msg, tr } from "../l10n.js";
import type {
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingModeValues,
  BranchingSetResult,
  BranchingUnit,
  BranchingView,
} from "../types.js";

/**
 * モードの中の値の表示名。鍵は core の BranchingModeValues（model/branching.ts）の値の名前で、名前を足すか変えると型が知らせる。
 * 前の版の core が返す、ここにない名前はそのまま出す
 */
const MODE_VALUE_LABELS: Record<keyof Required<BranchingModeValues>, string> = {
  base: msg("基準のブランチ"),
  unit: msg("feature ブランチの単位"),
};

/** モードの中の値の表示名（モードを選んで書く欄の見出しにも使う） */
export function modeValueLabel(key: string): string {
  const label = (MODE_VALUE_LABELS as Record<string, string | undefined>)[key];
  return label === undefined ? key : tr(label);
}

/** モードの中の値を、表示名と値の組にする */
export function modeValues(mode: BranchingView["mode"]): [string, string][] {
  return Object.entries(mode)
    .filter(([key]) => key !== "mode")
    .map(([key, value]) => [modeValueLabel(key), String(value)]);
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
  /** 統合の合流（core の kind promote の合流）。labelX・labelY は方法の文字の始まりと基準線 */
  promotes: {
    merge: BranchingMerge;
    fromY: number;
    toY: number;
    x: number;
    labelX: number;
    labelY: number;
  }[];
}

const keyOf = (lane: BranchingLane) =>
  lane.kind === "work" ? JSON.stringify([lane.base, lane.name]) : lane.name;

/** 文字の幅の見積もり（等幅でない字の幅を、全角は字の大きさ、ほかは 0.6 倍とみなす） */
function textWidth(text: string, size: number): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 0xff ? size : size * 0.6;
  return w;
}

/** 例のレーンの注記。鍵は core の BranchingUnit で、単位を足すか変えると型が知らせる */
const EXAMPLE_NOTES: Record<BranchingUnit, string> = {
  epic: msg("例：Epic ごとに 1 本"),
  iteration: msg("例：Iteration ごとに 1 本"),
};

/** レーンの名前の下に出す 1 行：既定の base か・base にする Epic と Iteration・例か */
function noteOf(lane: BranchingLane): string {
  const parts: string[] = [];
  if (lane.kind === "work") parts.push(tr("作業ブランチ"));
  if (lane.default) parts.push(tr("既定の base"));
  const groups = [...lane.epics, ...lane.iterations];
  if (groups.length > 0) parts.push(tr("{0} の base", groups.join(", ")));
  if (lane.example) parts.push(tr(EXAMPLE_NOTES[lane.example]));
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
    // 文字は統合先の行とその下の行の間に置く。2 つの行の中点に置くと、間にある長く続くレーンの線が文字に重なる（t1450）
    promotes.push({ merge, fromY, toY, x: cursor, labelX: cursor + 24, labelY: toY + ROW / 2 + 4 });
    cursor += 24 + textWidth(merge.method, 10) + 12;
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

/** 2 つの行を結ぶ曲線（x0 の from の行から x1 の to の行へ） */
function curve(x0: number, y0: number, x1: number, y1: number): string {
  const mid = (x0 + x1) / 2;
  return `M${x0} ${y0} C${mid} ${y0} ${mid} ${y1} ${x1} ${y1}`;
}

/** 合流の線の飾り（統合か） */
function mergeClass(merge: BranchingMerge): string {
  return `config-branching-merge${merge.kind === "promote" ? " promote" : ""}`;
}

/** git のグラフ。名前の列と線の列を 1 つの SVG に描く */
function BranchingGraphSvg({ graph, label }: { graph: BranchingGraph; label: string }) {
  const layout = branchingLayout(graph);
  const rowOf = new Map(layout.rows.map((r) => [r.key, r]));
  return (
    <svg
      className="config-branching-graph"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={layout.width}
      height={layout.height}
      role="img"
      aria-label={label}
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
                  {w.merge.method}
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
          <text className="config-branching-method" x={p.labelX} y={p.labelY}>
            {p.merge.method}
          </text>
        </g>
      ))}
    </svg>
  );
}

/**
 * モードの行の下の注記。図より先に目に入るので短くし（狭い幅では折り返して全文を出す。切り詰めない）、
 * 細部（モードごとの dg の動き、グラフのデータ）は dg config branching --help に任せる
 */
const OVERVIEW_NOTE = msg(
  // 「下の値」とは書かない（モードと単位は上の欄で書き、下に項目の行がない）
  "モードは設定の git.branching.mode の値。図は dg がどこから切り、どこへどう入れるか",
);

/** 下見の間の、モードの行の下の注記 */
const PREVIEW_NOTE = msg("選んだ値の下見。保存するまで設定は変わらない");

/**
 * 読み取ったモードと中の値、git のグラフと合流の一覧。preview があれば、今の値の代わりにその値のものを、保存していない印を付けて出す。
 * view がまだなければ読み込み中、読めなければその理由を出す（ほかの項目の欄は使える）
 */
export function BranchingOverview({
  view,
  error,
  preview,
  problem,
  drawing,
}: {
  view: BranchingView | null;
  error: string | null;
  /** 選んだモードの下見（今の値から変わるときだけ） */
  preview: BranchingSetResult | null;
  /** 選んだ値の下見を出せない理由（図は今の値のもの） */
  problem: string | null;
  /** 選んだ値の下見を待っている（前の図を薄く残す） */
  drawing: boolean;
}) {
  if (error !== null && view === null)
    return (
      <p className="error config-branching-error">{tr("ブランチ戦略を読めない: {0}", error)}</p>
    );
  if (view === null) return <p className="muted">{tr("読み込み中…")}</p>;
  const { mode, graph } = preview ?? view;
  const values = modeValues(mode);
  return (
    <div className={`config-branching-overview${preview ? " preview" : ""}`} aria-busy={drawing}>
      {/* 選ぶ欄に居ながら、図が下見に変わったことと今の値に戻ったことを読み上げで知れるようにする */}
      <p className="config-branching-mode" aria-live="polite">
        <strong>{preview ? tr("選んだモードの下見") : tr("読み取ったモード")}</strong>{" "}
        <span className="badge config-branching-mode-name">{mode.mode}</span>{" "}
        {preview ? (
          <>
            <span className="badge config-branching-unsaved">{tr("まだ保存していない")}</span>{" "}
          </>
        ) : null}
        {values.map(([label, text]) => (
          <span key={label} className="config-branching-value">
            {label}: <code>{text}</code>
          </span>
        ))}
      </p>
      <p className="config-summary config-branching-line-note muted">
        {tr(preview ? PREVIEW_NOTE : OVERVIEW_NOTE)}
      </p>
      {error !== null ? (
        <p className="error config-branching-error">
          {tr("ブランチ戦略を読み直せない: {0}", error)}
        </p>
      ) : null}
      {problem !== null ? (
        <p className="error config-branching-error" role="alert">
          {problem}
        </p>
      ) : null}
      {/* 合流の一覧はグラフを文で読む凡例なので、図（figure）の中に置く */}
      <figure className="config-branching-figure">
        <div className="config-branching-scroll">
          <BranchingGraphSvg
            graph={graph}
            label={
              preview
                ? tr("選んだモードの git のグラフの下見（まだ保存していない）")
                : tr("ブランチ戦略の git のグラフ")
            }
          />
        </div>
        <figcaption>
          <ul className="config-hint config-branching-merges" aria-label={tr("合流とその方法")}>
            {graph.merges.map((m, i) => (
              <li key={`${i}-${m.from}-${m.to}`} data-merge={`${m.from}>${m.to}`}>
                <code>{m.from}</code> → <code>{m.to}</code>{" "}
                {m.kind === "promote" ? tr("統合 {0}", m.method) : m.method}
              </li>
            ))}
          </ul>
        </figcaption>
      </figure>
    </div>
  );
}
