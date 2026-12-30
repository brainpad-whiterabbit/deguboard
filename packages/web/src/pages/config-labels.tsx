// 設定画面（config.tsx）の「ラベル」の節：ラベルの軸を読むだけで出す部品と、出す形（訳と検索の当たり方）。
// 渡された値だけで描き、設定の保存の状態と store には触れない。絞り込みでの当たり方と数は config-counts.ts に置く

import { shownDefaultText, tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";
import type { ConfigShowView, LabelAxis, LabelAxisCandidate } from "../types.js";
import { ConfigFold } from "./config-fold.js";

/** ラベルの節の ID（開け閉めを残す鍵に使う） */
export const LABELS_GROUP = "labels";

/**
 * ラベルの軸を画面に出す形にする。名前と説明が dg の候補（config.show の label_axis_candidates の同じ名前の軸）のままの軸だけ、
 * 説明を表示言語の訳で出す（shownDefaultText。UI-11）。説明を書き換えた軸と、候補にない軸は書いたまま出す。名前は ID なので訳さない
 */
export function shownLabelAxes(
  axes: readonly LabelAxis[],
  candidates: readonly LabelAxisCandidate[],
): LabelAxis[] {
  return axes.map((axis) => {
    const candidate = candidates.find((c) => c.name === axis.name);
    return candidate !== undefined && candidate.description === axis.description
      ? { ...axis, description: String(shownDefaultText(candidate.description)) }
      : axis;
  });
}

/** ラベルの節に出す軸。検索語が空ならすべてを、あれば名前か説明に当たった軸だけを出す（大文字小文字は区別しない） */
export function labelAxisMatches(axes: readonly LabelAxis[], query: string): LabelAxis[] {
  const q = query.trim().toLowerCase();
  return axes.filter((a) => [a.name, a.description].some((s) => s.toLowerCase().includes(q)));
}

/**
 * 「ラベル」の節。読むだけで入力欄は置かない（軸は dg label axis が検査して書く）。
 * 軸を書いていない（undecided）ときと、使わないと決めた（off。labels.axes が []）ときは、その旨の 1 行だけを出す。
 * 軸はほかの項目と同じ行（名前と、その下に説明を 1 行の説明として折り返して出す）にする
 */
export function LabelsSection({
  state,
  axes,
  count,
  open,
  onOpen,
}: {
  state: ConfigShowView["label_axes_state"];
  axes: LabelAxis[];
  /** 見出しに出す軸の数（検索で絞る前） */
  count: number;
  open: boolean;
  onOpen(open: boolean): void;
}) {
  return (
    <ConfigFold
      id={LABELS_GROUP}
      className="config-labels"
      label={tr("ラベル")}
      count={tr("軸 {0}", count)}
      changed={null}
      open={open}
      onOpen={onOpen}
    >
      <p className="config-summary muted">
        {trNode(
          "チケットのラベルを付ける軸（触る部分・変更の種類など）。ここでは読むだけで、軸は {0} が書く",
          <code>dg label axis set</code>,
        )}
      </p>
      {state === "undecided" ? (
        <p className="empty">{tr("軸をまだ決めていない（ラベルは自由に付けられる）")}</p>
      ) : state === "off" ? (
        <p className="empty">{tr("軸を使わないと決めている（ラベルは自由に付けられる）")}</p>
      ) : null}
      {axes.map((axis) => (
        <div key={axis.name} className="config-field config-label-axis" data-axis={axis.name}>
          <div className="config-field-head">
            <code className="config-name">{axis.name}</code>
          </div>
          <p className="config-summary muted">{axis.description}</p>
        </div>
      ))}
    </ConfigFold>
  );
}
