// ブランチ戦略のモードと、config のブランチ戦略の値（BRANCHING_CONFIG_KEYS）の行き来（判断は ADR-039）。dg が持つモードは
// github-flow と feature の 2 つで、config の git.branching.mode が選ぶ。feature は、Epic か Iteration（git.branching.unit）ごとの
// feature ブランチ（<ID>-<値>。値は最初の claim が渡す）を claim が base に決めて作る（決めるのは model/ticket-base.ts の derivedBaseOf）。
// config から読み取るのが readBranchingMode。モードと中の値から、今の config に書く値と前後を作るのが branchingAfter と
// branchingChangesOf（dg config branching set）、新しい config に書く値を作るのが branchingValuesOf（dg init --branching）。
// dg init --branching のプリセットは、モードごとに既定の中の値を持たせたもの。
// git もファイルも読まない。行き来と、各プリセットが config の検査を通ることは branching.test.ts が確かめる

/** モードの名前（config の git.branching.mode の値）。先頭が既定 */
export const BRANCHING_MODES = ["github-flow", "feature"] as const;
export type BranchingModeName = (typeof BRANCHING_MODES)[number];

/** feature モードで feature ブランチを持つ単位（config の git.branching.unit の値）。先頭が既定 */
export const BRANCHING_UNITS = ["epic", "iteration"] as const;
export type BranchingUnit = (typeof BRANCHING_UNITS)[number];

/**
 * モードを読み取り、モードを選んで書く config の値のキー（BranchingReadValues の項目）。ヘルプの案内と、設定画面のブランチ戦略の節に
 * 集める項目の正本。web は実行時のコードを取り込めないので、config.branching の結果の keys で受け取る（model/branching-graph.ts の branchingViewOf）
 */
export const BRANCHING_CONFIG_KEYS = [
  "git.base_branch",
  "git.branching.mode",
  "git.branching.unit",
] as const;

/** 英文の並び（a, b, and c）にする */
const listText = (items: readonly string[]): string =>
  items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;

/** 上のキーの一覧を、ヘルプの英文の並びにしたもの */
export const BRANCHING_CONFIG_KEYS_TEXT = listText(BRANCHING_CONFIG_KEYS);

/** モードと中の値。中の値は config に書く形（前後に空白のないブランチ名）で渡す */
export type BranchingMode =
  /** 作業ブランチを base から切って base へ squash する */
  | { mode: "github-flow"; base: string }
  /** unit（Epic か Iteration）ごとの feature ブランチ（<ID>-<値>）へ作業を集める。base は、その feature ブランチの元で、単位の外のチケットの base */
  | { mode: "feature"; base: string; unit: BranchingUnit };

/**
 * config のブランチ戦略の値。config を読んだ値も、モードが書く値もこの形：
 * git.branching のない値は、config の既定と同じ github-flow（unit は既定の単位）と読む
 */
export interface BranchingReadValues {
  git: {
    base_branch: string;
    branching?: { mode: BranchingModeName; unit: BranchingUnit } | undefined;
  };
}

/** どのキーの値も揃った、ブランチ戦略の値 */
export interface BranchingValues {
  git: { base_branch: string; branching: { mode: BranchingModeName; unit: BranchingUnit } };
}

/**
 * モードと中の値から、新しい config に書く値を作る（dg init --branching）。github-flow は config の既定なので git.branching を書かず、
 * --branching を省いた init と同じ config にする
 */
export function branchingValuesOf(mode: BranchingMode): BranchingReadValues {
  return {
    git: {
      base_branch: mode.base,
      ...(mode.mode === "feature" ? { branching: { mode: mode.mode, unit: mode.unit } } : {}),
    },
  };
}

/**
 * config のブランチ戦略の値から、モードと中の値を読み取る。モードは git.branching.mode で、unit は feature のときだけ中の値になる
 * （github-flow は git.branching.unit を読まない）
 */
export function readBranchingMode(values: BranchingReadValues): BranchingMode {
  const base = values.git.base_branch;
  const branching = values.git.branching;
  return branching?.mode === "feature"
    ? { mode: "feature", base, unit: branching.unit }
    : { mode: "github-flow", base };
}

/** dg init --branching が受けるプリセットの名前。モードごとに 1 つで、先頭が既定（省いたときと同じ設定） */
export const BRANCHING_PRESETS = BRANCHING_MODES;
export type BranchingPreset = BranchingModeName;

/** 省いたときのプリセット。今までの dg init と同じ設定（base は main） */
export const DEFAULT_BRANCHING: BranchingPreset = "github-flow";

/**
 * プリセットごとのモードと中の値。ブランチの名前は、よく使われるものにする（チームの名前と違えば、
 * dg init --base-branch で替えるか、書いた後に dg config branching set で直す）
 */
export const BRANCHING_PRESET_MODES: Record<BranchingPreset, BranchingMode> = {
  // 今までの dg init と同じ
  "github-flow": { mode: "github-flow", base: "main" },
  feature: { mode: "feature", base: "main", unit: BRANCHING_UNITS[0] },
};

/** プリセットが書く config の値（プリセットのモードと中の値から作ったもの） */
export const BRANCHING_VALUES: Record<BranchingPreset, BranchingReadValues> = {
  "github-flow": branchingValuesOf(BRANCHING_PRESET_MODES["github-flow"]),
  feature: branchingValuesOf(BRANCHING_PRESET_MODES.feature),
};

/** 今の unit。書いていなければ既定の単位（github-flow の間も、config に書いてある値を返す） */
const unitOf = (values: BranchingReadValues): BranchingUnit =>
  values.git.branching?.unit ?? BRANCHING_UNITS[0];

/**
 * モードを選んで書くときの、入れ始めの中の値（dg config branching set が省いた値に使い、設定画面が欄の初めの値に出す）。
 * どの値も、今のモードによらず今の config の値にする：unit は github-flow の間も config に残るので、feature に戻すと前の単位になる
 */
export function branchingStartOf(
  name: BranchingModeName,
  values: BranchingReadValues,
): BranchingMode {
  const base = values.git.base_branch;
  return name === "feature" ? { mode: name, base, unit: unitOf(values) } : { mode: name, base };
}

/** モードそれぞれの入れ始めの中の値（BRANCHING_MODES の順） */
export function branchingStartsOf(
  values: BranchingReadValues,
): Record<BranchingModeName, BranchingMode> {
  return {
    "github-flow": branchingStartOf("github-flow", values),
    feature: branchingStartOf("feature", values),
  };
}

/** モードの中の値の名前（BranchingMode の、mode のほかの項目）。モードごとに使う名前は BRANCHING_MODE_VALUES */
export interface BranchingModeValues {
  base?: string | undefined;
  unit?: BranchingUnit | undefined;
}

/** モードごとの中の値の名前（ヘルプの正本） */
export const BRANCHING_MODE_VALUES: Record<
  BranchingModeName,
  readonly (keyof BranchingModeValues)[]
> = {
  "github-flow": ["base"],
  feature: ["base", "unit"],
};

/** 渡した中の値のうち、そのモードが使わないもの（github-flow の unit）。黙って捨てず、呼ぶ側が誤りにする */
export function unusedModeValues(
  name: BranchingModeName,
  given: BranchingModeValues,
): (keyof BranchingModeValues)[] {
  return (Object.keys(given) as (keyof BranchingModeValues)[]).filter(
    (value) => given[value] !== undefined && !BRANCHING_MODE_VALUES[name].includes(value),
  );
}

/**
 * 中の値を渡す dg config branching set の入力の名前（中の値の名前 → 入力の名前）。CLI のオプションの名前はここから作り、
 * dg config branching はこれを inputs として返す（設定画面は名前を変換せずに引く）
 */
export const MODE_VALUE_INPUTS = {
  base: "base",
  unit: "unit",
} as const satisfies Record<keyof Required<BranchingModeValues>, string>;

/**
 * 決まった選択肢から選ぶ中の値の、選べる値（並びは表示の順）。ここにない中の値（base）は自由な文字。
 * dg config branching が choices として返し、設定画面はこれで欄を選択欄にする
 */
export const MODE_VALUE_CHOICES = {
  unit: BRANCHING_UNITS,
} as const satisfies Partial<Record<keyof BranchingModeValues, readonly string[]>>;

/** 中の値を渡す入力の名前 */
export type ModeValueInput = (typeof MODE_VALUE_INPUTS)[keyof typeof MODE_VALUE_INPUTS];

/** 入れ始めの中の値（start）に、渡した中の値を重ねたモード。値は config に書く形にそろえる（前後の空白を除く） */
export function branchingModeWith(start: BranchingMode, given: BranchingModeValues): BranchingMode {
  const base = (given.base ?? start.base).trim();
  return start.mode === "feature"
    ? { mode: start.mode, base, unit: given.unit ?? start.unit }
    : { mode: start.mode, base };
}

/**
 * モードを選んで書いた後の、ブランチ戦略の値。github-flow は unit を使わないので、今の unit をそのまま残す（消すと、feature に戻した
 * ときに前の単位がわからなくなる。残しても github-flow の間は誰も読まない）
 */
export function branchingAfter(before: BranchingReadValues, mode: BranchingMode): BranchingValues {
  const unit = mode.mode === "feature" ? mode.unit : unitOf(before);
  return { git: { base_branch: mode.base, branching: { mode: mode.mode, unit } } };
}

export type BranchingConfigKey = (typeof BRANCHING_CONFIG_KEYS)[number];

/** ブランチ戦略の値のうちの 1 つの、書く前と後 */
export interface BranchingChange {
  key: BranchingConfigKey;
  before: string;
  after: string;
  changed: boolean;
}

/** ブランチ戦略の値を、キーごとの値にする */
function valuesByKey(values: BranchingReadValues): Record<BranchingConfigKey, string> {
  return {
    "git.base_branch": values.git.base_branch,
    "git.branching.mode": values.git.branching?.mode ?? BRANCHING_MODES[0],
    "git.branching.unit": unitOf(values),
  };
}

/** モードを選んで書くときの、ブランチ戦略の値それぞれの書く前（今のチームの値）と後（branchingAfter）。変わらない値も並べる */
export function branchingChangesOf(
  before: BranchingReadValues,
  after: BranchingReadValues,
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

/** dg init --branching が書く値。中の値を渡したときは、プリセットのモードの値を替えてから作る */
export function presetValuesOf(
  preset: BranchingPreset,
  given: BranchingModeValues = {},
): BranchingReadValues {
  return branchingValuesOf(branchingModeWith(BRANCHING_PRESET_MODES[preset], given));
}

/** プリセットの説明（dg init --help の --branching に並べる） */
export const BRANCHING_SUMMARIES: Record<BranchingPreset, string> = {
  "github-flow":
    "work branches are cut from main and squashed into main (the same settings as without --branching)",
  feature:
    "the tickets of each Epic or each Iteration (--unit) gather on a branch named <ID>-<value> (e3-login), which dg ticket claim names and creates from main (dg ticket claim --help)",
};
