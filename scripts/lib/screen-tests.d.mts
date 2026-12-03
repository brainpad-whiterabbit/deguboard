// test/scripts の型検査用。実装は screen-tests.mjs

export const SCREEN_SUITES: readonly string[];
export const SCREEN_PATHS: readonly { pattern: RegExp; suites: readonly string[] }[];
export function planScreenRun(changed: readonly string[]): {
  suites: string[];
  messages: string[];
};
