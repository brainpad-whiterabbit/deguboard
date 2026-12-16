// ブランチ戦略のモードと、config のブランチ戦略の値（BRANCHING_CONFIG_KEYS）の行き来（判断は ADR-039）。戦略は dg に組み込まない：モードは config の値の呼び名で、
// 記録せず、値から毎回読み取る。モードと中の値から値を作るのが branchingValuesOf、値から読み取るのが readBranchingMode。
// dg init --branching のプリセットは、中の値を決め打ちにしたモード。
// git もファイルも読まない。行き来と、各プリセットが config の検査を通ることは branching.test.ts が確かめる

/** モードの名前 */
export const BRANCHING_MODES = ["github-flow"] as const;

/**
 * モードを作る config の値のキー（BranchingValues の項目）。ヘルプの案内と、設定画面のブランチ戦略の節に集める項目の正本。
 * web は実行時のコードを取り込めないので、config.branching の結果の keys で受け取る（model/branching-graph.ts の branchingViewOf）
 */
export const BRANCHING_CONFIG_KEYS = ["git.base_branch"] as const;

/** キーの一覧を、ヘルプの英文の並び（a and b）にしたもの */
export const BRANCHING_CONFIG_KEYS_TEXT = BRANCHING_CONFIG_KEYS.join(" and ");

/** モードと中の値。中の値は config に書く形（前後に空白のないブランチ名）で渡す */
export type BranchingMode =
  /** 作業ブランチを base から切って base へ squash する */
  { mode: "github-flow"; base: string };

/** モードが書く config の値。読み取りには、config を読んだ値もそのまま渡せる */
export interface BranchingValues {
  git: {
    base_branch: string;
  };
}

/** モードと中の値から、config のブランチ戦略の値（BRANCHING_CONFIG_KEYS）を作る */
export function branchingValuesOf(mode: BranchingMode): BranchingValues {
  return { git: { base_branch: mode.base } };
}

/** config のブランチ戦略の値から、モードと中の値を読み取る。モードは github-flow だけで、どの base もその中の値になる */
export function readBranchingMode(values: BranchingValues): BranchingMode {
  return { mode: "github-flow", base: values.git.base_branch };
}

/** dg init --branching が受けるプリセットの名前。先頭が既定（省いたときと同じ設定） */
export const BRANCHING_PRESETS = ["github-flow"] as const;
export type BranchingPreset = (typeof BRANCHING_PRESETS)[number];

/** 省いたときのプリセット。今までの dg init と同じ設定（base は main） */
export const DEFAULT_BRANCHING: BranchingPreset = "github-flow";

/**
 * プリセットごとのモードと中の値。ブランチの名前は、それぞれの戦略でよく使われるものにする（チームの名前と違えば、
 * dg init --base-branch で替えるか、書いた後に dg config branching set で直す）
 */
export const BRANCHING_PRESET_MODES: Record<BranchingPreset, BranchingMode> = {
  // 今までの dg init と同じ
  "github-flow": { mode: "github-flow", base: "main" },
};

/** プリセットが書く config の値（プリセットのモードと中の値から作ったもの） */
export const BRANCHING_VALUES: Record<BranchingPreset, BranchingValues> = {
  "github-flow": branchingValuesOf(BRANCHING_PRESET_MODES["github-flow"]),
};

export type BranchingModeName = (typeof BRANCHING_MODES)[number];

/** モードごとの既定の中の値（モードを選んで書くとき、今の値がそのモードでなければここから始める）。プリセットの中の値と同じ */
const MODE_DEFAULTS: Record<BranchingModeName, BranchingMode> = {
  "github-flow": BRANCHING_PRESET_MODES["github-flow"],
};

/**
 * モードを選んで書くときの、入れ始めの中の値（dg config branching set が省いた値に使い、設定画面が欄の初めの値に出す）。
 * 今の値から読み取ったモードが同じならその中の値、違うモードならそのモードの既定で、base を今の git.base_branch にする
 */
export function branchingStartOf(
  name: BranchingModeName,
  reading: BranchingMode,
  base: string,
): BranchingMode {
  if (reading.mode === name) return reading;
  return withBase(MODE_DEFAULTS[name], base);
}

/** モードそれぞれの入れ始めの中の値（BRANCHING_MODES の順） */
export function branchingStartsOf(
  reading: BranchingMode,
  base: string,
): Record<BranchingModeName, BranchingMode> {
  return Object.fromEntries(
    BRANCHING_MODES.map((name) => [name, branchingStartOf(name, reading, base)]),
  ) as Record<BranchingModeName, BranchingMode>;
}

/** モードの中の値の名前（BranchingMode の、mode のほかの項目）。モードごとに使う名前は BRANCHING_MODE_VALUES */
export interface BranchingModeValues {
  base?: string | undefined;
}

/** モードごとの中の値の名前（ヘルプの正本） */
export const BRANCHING_MODE_VALUES: Record<
  BranchingModeName,
  readonly (keyof BranchingModeValues)[]
> = {
  "github-flow": ["base"],
};

/**
 * 中の値を渡す dg config branching set の入力の名前（中の値の名前 → 入力の名前）。CLI のオプションの名前はここから作り、
 * dg config branching はこれを inputs として返す（設定画面は名前を変換せずに引く）
 */
export const MODE_VALUE_INPUTS = {
  base: "base",
} as const satisfies Record<keyof Required<BranchingModeValues>, string>;

/** 中の値を渡す入力の名前 */
export type ModeValueInput = (typeof MODE_VALUE_INPUTS)[keyof typeof MODE_VALUE_INPUTS];

/** 入れ始めの中の値（start）に、渡した中の値を重ねたモード。値は config に書く形にそろえる（前後の空白を除く） */
export function branchingModeWith(start: BranchingMode, given: BranchingModeValues): BranchingMode {
  return { mode: start.mode, base: (given.base ?? start.base).trim() };
}

export type BranchingConfigKey = (typeof BRANCHING_CONFIG_KEYS)[number];

/** ブランチ戦略の値のうちの 1 つの、書く前と後 */
export interface BranchingChange {
  key: BranchingConfigKey;
  before: string;
  after: string;
  changed: boolean;
}

/** ブランチ戦略の値を、キー（BRANCHING_CONFIG_KEYS の順）ごとの値にする */
function valuesByKey(values: BranchingValues): Record<BranchingConfigKey, string> {
  return { "git.base_branch": values.git.base_branch };
}

/** モードを選んで書くときの、ブランチ戦略の値それぞれの書く前（今のチームの値）と後（モードが作る値） */
export function branchingChangesOf(
  before: BranchingValues,
  after: BranchingValues,
): BranchingChange[] {
  const from = valuesByKey(before);
  const to = valuesByKey(after);
  return BRANCHING_CONFIG_KEYS.map((key) => ({
    key,
    before: from[key],
    after: to[key],
    changed: from[key] !== to[key],
  }));
}

/** モードの base（作業ブランチを切るブランチ）を替えたモード。dg init --base-branch はこれでプリセットの base を替えてから値を作る */
export function withBase(mode: BranchingMode, base: string): BranchingMode {
  return { ...mode, base };
}

/** dg init --branching が書く値。base を渡したときは、プリセットのモードの base を替えてから作る */
export function presetValuesOf(preset: BranchingPreset, base?: string): BranchingValues {
  return base === undefined
    ? BRANCHING_VALUES[preset]
    : branchingValuesOf(withBase(BRANCHING_PRESET_MODES[preset], base));
}

/** プリセットの説明（dg init --help の --branching に並べる） */
export const BRANCHING_SUMMARIES: Record<BranchingPreset, string> = {
  "github-flow":
    "work branches are cut from main and squashed into main (the same settings as without --branching)",
};
