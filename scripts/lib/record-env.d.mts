// test/scripts の型検査用。実装は record-env.mjs

export const CJK_FONT_HINT: string;
export function judgeCjkFont(output: string | null): "present" | "missing" | "unknown";
export function cjkFontError(
  names: readonly string[],
  font: "present" | "missing" | "unknown",
): string | null;
export function recordEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined>;
