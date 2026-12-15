// 左パネルの一覧で、スクロールしても上の端に残すものの仕組み（UI-2・UI-3・UI-5）。
// useScrolledPast は目印の要素が上の端の所より上へ抜けたかを IntersectionObserver で見る。スクロールの量で決めないのは、見出しの高さが目標の行数や絞り込みの札で変わるため。
// カンバン（UI-2）は見出しをまるごと上の端に貼り付け、見出しの直前の目印が抜けたら貼り付いているとして目標を縮める（pages/board.tsx）。
// 状態の節の見出しを下げる量は useStickyHeight で測った見出しの高さ（styles.css の --dg-board-head-h）にする。
// バックログ（UI-3）は 1 行の検索の行そのものを上の端に貼り付け（高さは STICKY_SEARCH_PX）、絞っている間だけその下に効いている条件の札の行を
// StickyBand で重ねる。帯は高さ 0 の sticky の箱の中に重ねて描くので、出し入れで一覧が動かない（滑り込ませると、細かくスクロールしたときにちらつく）。
// 帯の下に貼り付く見出し（区画の見出し）は、styles.css の --dg-sticky-band-h の分だけ下げて貼り付ける。
// 履歴（UI-5）も検索の行を同じに貼り付け、その下に見方ごとの見出しを貼り付ける

import { useEffect, useState, type ReactNode } from "react";

/** 上の端に貼り付ける検索の行の高さ（px。バックログと履歴）。styles.css の --dg-sticky-search-h と同じ値にする */
export const STICKY_SEARCH_PX = 32;

/**
 * 目印の要素が、一覧（.page）の上の端から offset（px）までの所より上へ抜けたか。
 * 返す ref を目印の要素に付ける。抜けていれば past が true で、戻れば false。
 * 下に外れている（まだ見えていない）間は抜けたとしない。IntersectionObserver がない所（テストの jsdom）では常に false
 */
export function useScrolledPast<T extends Element>(
  offset: number,
): {
  ref: (el: T | null) => void;
  past: boolean;
} {
  const [el, setEl] = useState<T | null>(null);
  // 抜けたと見た要素を覚え、目印が替わったら（外れた・別の要素になった）前の結果を使わない
  const [pastOf, setPastOf] = useState<Element | null>(null);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        // rootBounds は rootMargin で offset を除いた後の矩形
        const top = entry.rootBounds?.top ?? 0;
        setPastOf(!entry.isIntersecting && entry.boundingClientRect.bottom <= top ? el : null);
      },
      {
        root: el.closest(".page"),
        rootMargin: `-${offset}px 0px 0px 0px`,
        threshold: 0,
      },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, offset]);
  return { ref: setEl, past: !!el && pastOf === el };
}

/**
 * 返す ref を付けた要素の高さ（px）を、それを含む一覧（.page）の CSS 変数 name に書き、高さが変わるたびに書き直す。
 * 上の端に貼り付けた要素の下に別の見出しを貼り付けるときに、下げる量を固定の値にしないために使う（札の折り返しや絞り込みの欄で高さが変わる）。
 * 外したら変数を消す（.page はページを替えても残るので、ほかのページに値を残さない）。ResizeObserver がない所（テストの jsdom）では最初の高さだけを書く
 */
export function useStickyHeight<T extends HTMLElement>(name: string): (el: T | null) => void {
  const [el, setEl] = useState<T | null>(null);
  useEffect(() => {
    const page = el?.closest<HTMLElement>(".page");
    if (!el || !page) return;
    const write = () => page.style.setProperty(name, `${el.getBoundingClientRect().height}px`);
    write();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(write);
    observer?.observe(el, { box: "border-box" });
    return () => {
      observer?.disconnect();
      page.style.removeProperty(name);
    };
  }, [el, name]);
  return setEl;
}

/**
 * 上の端に残す帯（バックログの効いている条件の札の行）。shown の間だけ中身を描く（隠れている間はフォーカスも読み上げも届かない）。
 * 中身は縦に積み、積んだ全体を一覧の上に重ねる。置く場所は、帯を残したい範囲（一覧の全体）を包む要素の先頭
 */
export function StickyBand({ shown, children }: { shown: boolean; children: ReactNode }) {
  return (
    <div className="sticky-band">
      {shown ? <div className="sticky-band-stack">{children}</div> : null}
    </div>
  );
}

/** from を含む一覧（.page）を一番上まで戻す */
export function scrollPageToTop(from: HTMLElement): void {
  const page = from.closest<HTMLElement>(".page");
  if (page) page.scrollTop = 0;
}
