// test/scripts の型検査用。実装は related-tests.mjs
import type { ViewpointFrames } from "./viewpoints.mjs";

export const RELATED_ENV: string;
export function isTestFile(file: string): boolean;
export const DATA_FILE_TESTS: readonly { pattern: RegExp; tests: readonly string[] }[];
export function selectRelatedTests(
  changed: readonly string[],
  tests: readonly string[],
  sources: readonly string[],
): { tests: string[]; unpaired: string[]; untested: string[] };
export const NEARBY_TEST_LIMIT: number;
export function planRelatedRun(
  changed: readonly string[],
  files: readonly string[],
): { tests: string[]; messages: string[] };
export function planRelatedRunWithFrames(
  changed: readonly string[],
  files: readonly string[],
  data: ViewpointFrames,
  ids: readonly string[],
): { tests: string[]; messages: string[]; error?: undefined } | { error: string };
export function parseRelatedArgs(args: readonly string[]): {
  ids: string[];
  rest: string[];
  error?: string;
};
export const FALLBACK_BASE_REF: string;
export function resolveBaseRef(
  output: string | undefined,
  label?: string,
): { ref: string; message?: string };
