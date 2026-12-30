// 設定画面の「設定」のタブの節の枠（ConfigFold）。項目の節（config.tsx）と、振り返り（config-retro.tsx）・ラベル（config-labels.tsx）の節が使う。
// 開いているかの決め方（sectionOpen）は config.tsx、見出しの数の数え方は config-counts.ts に置く

import type { ReactNode } from "react";
import { trNode } from "../l10n-node.js";

/**
 * 設定画面の 1 つの節。見出しを押すと開け閉めし、見出しに節の名前・項目の数（count）・チームが既定から変えた数（changed）・
 * 自分で上書きしている数（own。どちらもないときは null）と、ブランチ戦略の節が閉じている間は読み取ったモード（mode）を出す。開いているか（open）は親が決め（sectionOpen）、
 * 人が見出しを押したときだけ onOpen を呼ぶ（親が open を変えて描き直したときにも toggle は起きるが、そのときは
 * 要素の開け閉めが open と同じなので呼ばない。呼ぶと既定で開いた節まで人が開けたものとして残る）
 */
export function ConfigFold({
  id,
  label,
  count,
  changed,
  own,
  mode,
  open,
  onOpen,
  className,
  children,
}: {
  id: string;
  label: string;
  count: string;
  changed: string | null;
  own?: string | null;
  mode?: string | null;
  open: boolean;
  onOpen(open: boolean): void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`config-group${className ? ` ${className}` : ""}`}
      data-group={id}
      aria-labelledby={`config-group-${id}`}
    >
      <details
        className="config-fold fold"
        open={open}
        onToggle={(e) => {
          if (e.currentTarget.open !== open) onOpen(e.currentTarget.open);
        }}
      >
        <summary>
          <h3 id={`config-group-${id}`}>{label}</h3>
          <span className="config-group-count muted">{count}</span>
          {changed !== null ? <span className="badge config-group-changed">{changed}</span> : null}
          {own ? <span className="badge config-group-own">{own}</span> : null}
          {mode ? (
            <span className="config-group-mode muted">
              {trNode("モード {0}", <span className="badge">{mode}</span>)}
            </span>
          ) : null}
        </summary>
        {children}
      </details>
    </section>
  );
}
