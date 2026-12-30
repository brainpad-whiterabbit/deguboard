/**
 * チームの config.yaml が前に持っていたキー。読むときは値に出さず、config を書くたびにファイルから消す（Store.writeConfig）。
 * default_workflow はチケットごとに Workflow を選んでいたときの既定の名前（今の Workflow はカンバンに 1 つ。requirements.md 5.8）
 */
export const RETIRED_CONFIG_KEYS = ["default_workflow"] as const;

/** config.yaml の中身（raw）から、やめたキーを除く */
export function withoutRetiredConfigKeys(raw: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(raw).filter(([k]) => !(RETIRED_CONFIG_KEYS as readonly string[]).includes(k)),
  );
}
