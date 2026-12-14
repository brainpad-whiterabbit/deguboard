// 設定画面（config.tsx）の「エージェント」の節で、models.<tier> と agent ごとの上書き models.<agent>.<tier> を、
// 行が段階・列が共通と agent の 1 つの表に並べるための分け方。欄ごとの保存・上書き・検索は、ほかの行と同じ処理（config.tsx の rowOf）を使う。
// ここの関数は項目の一覧を読むだけで、何も書かない（組み合わせは config-models.test.ts が確かめる）

import type { ConfigField } from "../types.js";

/**
 * 表の行にする段階。core の MODEL_TIERS（model/config.ts）を写す（web は core の定数を取り込めない）。
 * 段階を足したらここにも足す（core の項目がどれも表に入ることを config-models.test.ts が確かめる）
 */
export const MODEL_TIERS = ["light", "standard", "heavy"] as const;

/** 共通の列（models.<tier>）の ID。agent の名前と重ならないよう、鍵に使えない文字を含める */
export const COMMON_COLUMN = "*";

/** models の表の欄の位置。column は COMMON_COLUMN か agent の名前（models.<agent>.<tier> の <agent>） */
export interface ModelCellPlace {
  tier: string;
  column: string;
}

/** 項目のキーが表の欄なら、その位置。models.<tier> と models.<agent>.<tier> で、<tier> が MODEL_TIERS のものだけ */
export function modelCellOf(key: string): ModelCellPlace | null {
  const parts = key.split(".");
  if (parts[0] !== "models") return null;
  const tier = parts[parts.length - 1]!;
  if (!(MODEL_TIERS as readonly string[]).includes(tier)) return null;
  if (parts.length === 2) return { tier, column: COMMON_COLUMN };
  if (parts.length === 3) return { tier, column: parts[1]! };
  return null;
}

/** models の表。tiers は行、columns は列（共通が先、agent は項目の並び順）、cells は「段階 列」→ 項目 */
export interface ModelGrid {
  tiers: string[];
  columns: string[];
  cells: ReadonlyMap<string, ConfigField>;
}

/** 欄を引く鍵 */
export function cellKey(tier: string, column: string): string {
  return `${tier} ${column}`;
}

/**
 * 項目を表に分ける。表の欄にならない項目は rest に残す。行と列は、渡した項目（検索と絞り込みに当たった項目）にある段階と列だけにし、
 * 当たらなかった欄は空にする（画面は空の欄を出さず、当たった欄だけを出す）。欄が 1 つもなければ grid は null
 */
export function modelGrid(fields: readonly ConfigField[]): {
  grid: ModelGrid | null;
  rest: ConfigField[];
} {
  const rest: ConfigField[] = [];
  const cells = new Map<string, ConfigField>();
  const tiers = new Set<string>();
  const agents: string[] = [];
  let common = false;
  for (const f of fields) {
    const place = modelCellOf(f.key);
    if (place === null) {
      rest.push(f);
      continue;
    }
    cells.set(cellKey(place.tier, place.column), f);
    tiers.add(place.tier);
    if (place.column === COMMON_COLUMN) common = true;
    else if (!agents.includes(place.column)) agents.push(place.column);
  }
  if (cells.size === 0) return { grid: null, rest };
  return {
    grid: {
      tiers: MODEL_TIERS.filter((t) => tiers.has(t)),
      columns: [...(common ? [COMMON_COLUMN] : []), ...agents],
      cells,
    },
    rest,
  };
}
