// 設定画面（config.tsx）の「エージェント」の節で、models.<tier> を段階ごとの行の 1 つの表に並べるための分け方。
// 欄ごとの保存・上書き・検索は、ほかの行と同じ処理（config.tsx の rowOf）を使う。
// ここの関数は項目の一覧を読むだけで、何も書かない（組み合わせは config-models.test.ts が確かめる）

import type { ConfigField } from "../types.js";

/**
 * 表の行にする段階。core の MODEL_TIERS（model/config.ts）を写す（web は core の定数を取り込めない）。
 * 段階を足したらここにも足す（core の項目がどれも表に入ることを config-models.test.ts が確かめる）
 */
const MODEL_TIERS = ["light", "standard", "heavy"] as const;

/** 項目のキーが表の欄（models.<tier> で、<tier> が MODEL_TIERS のもの）なら、その段階 */
export function modelTierOf(key: string): string | null {
  const parts = key.split(".");
  if (parts.length !== 2 || parts[0] !== "models") return null;
  return (MODEL_TIERS as readonly string[]).includes(parts[1]!) ? parts[1]! : null;
}

/** models の表の行。段階と、その欄の項目 */
export interface ModelRow {
  tier: string;
  field: ConfigField;
}

/**
 * 項目を表に分ける。表の欄にならない項目は rest に残す。行は、渡した項目（検索と絞り込みに当たった項目）にある段階だけを
 * 段階の順に並べる。欄が 1 つもなければ rows は空（画面は表を出さない）
 */
export function modelRows(fields: readonly ConfigField[]): {
  rows: ModelRow[];
  rest: ConfigField[];
} {
  const rest: ConfigField[] = [];
  const byTier = new Map<string, ConfigField>();
  for (const f of fields) {
    const tier = modelTierOf(f.key);
    if (tier === null) rest.push(f);
    else byTier.set(tier, f);
  }
  return {
    rows: MODEL_TIERS.flatMap((tier) => {
      const field = byTier.get(tier);
      return field ? [{ tier, field }] : [];
    }),
    rest,
  };
}
