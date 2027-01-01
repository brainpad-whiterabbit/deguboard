// test/scripts の型検査用。実装は fast-tests.mjs

export const GIT_HELPERS: readonly string[];
export function isE2eTest(file: string): boolean;
export function classifyTest(
  test: string,
  read: (file: string) => string | undefined,
): { kind: "git" | "unknown" | "none"; reason: string };
export function planFastRun(
  tests: readonly string[],
  related: readonly string[],
  read: (file: string) => string | undefined,
): {
  run: string[];
  groups: Record<
    "none" | "unknown" | "e2e" | "related" | "skipped",
    { file: string; reason: string }[]
  >;
  message: string;
};
