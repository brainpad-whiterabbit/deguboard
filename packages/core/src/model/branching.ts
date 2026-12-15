// ブランチ戦略のモードと、config の 5 つの値（git.base_branch・git.label_bases・git.label_prefixes・git.promotions・
// merge.base_methods）の行き来（判断は ADR-039）。戦略は dg に組み込まない：モードは config の値の組み合わせの呼び名で、
// 記録せず、値から毎回読み取る。正はモードと中の値から値を作る branchingValuesOf で、読み取り（readBranchingMode）は
// 各モードで作り直した値が元の値と同じかを見る。dg init --branching のプリセットは、中の値を決め打ちにしたモード。
// git もファイルも読まない。行き来と、各プリセットが config の検査を通ることは branching.test.ts が確かめる

import { parseLabelPrefix } from "./branch-prefix.js";
import { parseBaseMethod } from "./merge-method.js";
import { parsePromotion } from "./promote.js";
import { parseLabelBase } from "./ticket-base.js";

/** モードの名前。long-lived は「main ＋ 長く続くブランチ」（プリセットの feature と trunk-release をまとめたもの） */
export const BRANCHING_MODES = ["github-flow", "long-lived", "git-flow", "env"] as const;

/**
 * モードを作る config の 5 つの値のキー（BranchingValues の項目）。ヘルプの案内と、設定画面のブランチ戦略の節に集める項目の正本。
 * web は実行時のコードを取り込めないので、config.branching の結果の keys で受け取る（model/branching-graph.ts の branchingViewOf）
 */
export const BRANCHING_CONFIG_KEYS = [
  "git.base_branch",
  "git.label_bases",
  "git.label_prefixes",
  "git.promotions",
  "merge.base_methods",
] as const;

/** キーの一覧を、ヘルプの英文の並び（a, b, and c）にしたもの */
export const BRANCHING_CONFIG_KEYS_TEXT = `${BRANCHING_CONFIG_KEYS.slice(0, -1).join(", ")}, and ${BRANCHING_CONFIG_KEYS.at(-1)}`;

/** 1 つ以上の項目の一覧 */
export type NonEmptyList<T> = [T, ...T[]];

/**
 * モードと中の値。中の値は config に書く形（前後に空白のないブランチ名、小文字のラベル）で渡す。
 * 使い方（長く続くブランチを Epic の base にして作業を集めるか、backport で 1 つずつ入れるか）は値に表れないので持たない。
 * long-lived と env の一覧は 1 つ以上に限る：空の一覧のモードは github-flow と同じ値になり、読み取ると github-flow に
 * なって行き来が合わないため、型と branchingValuesOf で受け付けない
 */
export type BranchingMode =
  /** 作業ブランチを base から切って base へ squash する */
  | { mode: "github-flow"; base: string }
  /** base に加えて、長く続くブランチ（branches のパターン。feature/* や release/* など）へも squash で入れる */
  | { mode: "long-lived"; base: string; branches: NonEmptyList<string> }
  /** develop に作業を集めて main へ統合する。hotfixLabel のラベルのチケットは main から hotfixPrefix/<id>-<値> で切る */
  | { mode: "git-flow"; develop: string; main: string; hotfixLabel: string; hotfixPrefix: string }
  /** base に作業を集め、環境のブランチ（envs）へ並びの順に統合する（base → envs[0] → envs[1] → …） */
  | { mode: "env"; base: string; envs: NonEmptyList<string> };

function isNonEmpty<T>(list: T[]): list is NonEmptyList<T> {
  return list.length > 0;
}

/** 値から読み取った結果。どのモードでも作れない値はカスタム（中の値を持たない） */
export type BranchingReading = BranchingMode | { mode: "custom" };

/**
 * モードが書く config の値。書くのは base の既定と、空でない決まりだけ（空の一覧は既定と同じなので書かない）。
 * 読み取りには、config を読んだ値（空の一覧が入っている）もそのまま渡せる
 */
export interface BranchingValues {
  git: {
    base_branch: string;
    label_bases?: readonly string[];
    label_prefixes?: readonly string[];
    promotions?: readonly string[];
  };
  merge?: {
    base_methods?: readonly string[];
  };
}

/**
 * モードと中の値から、config の 5 つの値を作る。
 * merge.base_methods はチケットの base で方法を選び、統合チケットかどうかを見ない。そのため、普通のチケットも base にする
 * ブランチ（github-flow・long-lived・env の base、git-flow の main と develop）には merge を書かない（書くと、そこを base に
 * するチケットがみなマージコミットになり、review.mode: local の dg merge に拒まれる）。
 * 統合の PR は、--method を省いた dg pr merge が base_methods に関わらずマージコミットで入れる（model/merge-method.ts）
 */
export function branchingValuesOf(mode: BranchingMode): BranchingValues {
  // 型の外から来た空の一覧（JSON など）も受け付けない。作ると github-flow の値になり、読み取りと合わない
  if (
    (mode.mode === "long-lived" && mode.branches.length === 0) ||
    (mode.mode === "env" && mode.envs.length === 0)
  )
    throw new Error(`branching mode ${mode.mode} needs at least one branch`);
  switch (mode.mode) {
    case "github-flow":
      return { git: { base_branch: mode.base } };
    // 長く続くブランチへの統合の流れは、dg が作った Epic の base から勧めるので、promotions は書かない。
    // release/<版> のように base へ戻さないブランチには、もともと統合の流れがない
    case "long-lived":
      return {
        git: { base_branch: mode.base },
        merge: { base_methods: mode.branches.map((pattern) => `${pattern}=squash`) },
      };
    case "git-flow":
      return {
        git: {
          base_branch: mode.develop,
          label_bases: [`${mode.hotfixLabel}=${mode.main}`],
          label_prefixes: [`${mode.hotfixLabel}=${mode.hotfixPrefix}`],
          promotions: [`${mode.develop}=${mode.main}`],
        },
      };
    // review.mode: pr で使う前提。環境のブランチの merge は、PR の形では効き目がない（--method を省いた dg pr merge は
    // 統合チケットをいつもマージコミットで入れる）。それでも書くのは、外すと review.mode: local の dg merge が統合を squash し、
    // to に from にないコミットが残って、2 回目からの統合で毎回 to の取り込みが要るため。書いておけば dg merge が拒み（REJECTED）、
    // その形を始めから避けられる。環境のブランチは統合だけが向かうので、普通のチケットの方法は変わらない
    case "env": {
      const chain = [mode.base, ...mode.envs];
      return {
        git: {
          base_branch: mode.base,
          promotions: mode.envs.map((env, i) => `${chain[i]}=${env}`),
        },
        merge: { base_methods: mode.envs.map((env) => `${env}=merge`) },
      };
    }
  }
}

/**
 * config の 5 つの値から、モードと中の値を読み取る。値から各モードの中の値の候補を取り出し、その候補で作り直した値が
 * 元の値と同じになるモードを返す。どのモードでも作れなければカスタム。
 * 「同じ」は、config が読む形（前後の空白を除き、ラベルを小文字にそろえた項目）で、一覧の並びを問わずに比べる
 * （モードが書く一覧は、項目の並びで意味が変わらない）。long-lived と env の候補は一覧が 1 つ以上のときだけ作るので、
 * 空の一覧の値（書いていないのと同じ）は github-flow と読む
 */
export function readBranchingMode(values: BranchingValues): BranchingReading {
  const wanted = comparable(values);
  for (const candidate of candidatesOf(values))
    if (comparable(branchingValuesOf(candidate)) === wanted) return candidate;
  return { mode: "custom" };
}

/** 値から取り出した、各モードの中の値の候補（そのモードで作った値なら、この中の値のはず）。合うかは作り直して確かめる */
function candidatesOf(values: BranchingValues): BranchingMode[] {
  const base = values.git.base_branch;
  const candidates: BranchingMode[] = [{ mode: "github-flow", base }];

  const branches = (values.merge?.base_methods ?? []).flatMap(
    (entry) => parseBaseMethod(entry)?.pattern ?? [],
  );
  if (isNonEmpty(branches)) candidates.push({ mode: "long-lived", base, branches });

  const labelBase = parseLabelBase(values.git.label_bases?.[0] ?? "");
  const labelPrefix = parseLabelPrefix(values.git.label_prefixes?.[0] ?? "");
  if (labelBase && labelPrefix)
    candidates.push({
      mode: "git-flow",
      develop: base,
      main: labelBase.base,
      hotfixLabel: labelBase.label,
      hotfixPrefix: labelPrefix.prefix,
    });

  // base から統合の流れをたどった先を、環境のブランチの並びにする。枝分かれや輪のある流れは、作り直した値と合わずにカスタムになる
  const next = new Map<string, string>();
  for (const entry of values.git.promotions ?? []) {
    const promotion = parsePromotion(entry);
    if (promotion && !next.has(promotion.from)) next.set(promotion.from, promotion.to);
  }
  const envs: string[] = [];
  const seen = new Set([base]);
  for (let to = next.get(base); to !== undefined && !seen.has(to); to = next.get(to)) {
    envs.push(to);
    seen.add(to);
  }
  if (isNonEmpty(envs)) candidates.push({ mode: "env", base, envs });

  return candidates;
}

/** 5 つの値を比べられる形（文字列）にする。項目は config が読む形にそろえて並べ替え、空の一覧は書いていないのと同じにする */
function comparable(values: BranchingValues): string {
  const list = (entries: readonly string[] | undefined, canonical: (entry: string) => string) =>
    (entries ?? []).map(canonical).sort();
  return JSON.stringify([
    values.git.base_branch,
    list(values.git.label_bases, (entry) => {
      const rule = parseLabelBase(entry);
      return rule ? `${rule.label}=${rule.base}` : entry;
    }),
    list(values.git.label_prefixes, (entry) => {
      const rule = parseLabelPrefix(entry);
      return rule ? `${rule.label}=${rule.prefix}` : entry;
    }),
    list(values.git.promotions, (entry) => {
      const promotion = parsePromotion(entry);
      return promotion ? `${promotion.from}=${promotion.to}` : entry;
    }),
    list(values.merge?.base_methods, (entry) => {
      const rule = parseBaseMethod(entry);
      return rule ? `${rule.pattern}=${rule.method}` : entry;
    }),
  ]);
}

/** dg init --branching が受けるプリセットの名前。先頭が既定（省いたときと同じ設定） */
export const BRANCHING_PRESETS = [
  "github-flow",
  "feature",
  "git-flow",
  "env",
  "trunk-release",
] as const;
export type BranchingPreset = (typeof BRANCHING_PRESETS)[number];

/** 省いたときのプリセット。今までの dg init と同じ設定（base は main だけで、ほかの決まりを書かない） */
export const DEFAULT_BRANCHING: BranchingPreset = "github-flow";

/**
 * プリセットごとのモードと中の値。ブランチの名前は、それぞれの戦略でよく使われるものにする（チームの名前と違えば、書いた後に
 * dg config set で直す）。feature と trunk-release は同じモードで、長く続くブランチの名前と使い方だけが違う
 */
export const BRANCHING_PRESET_MODES: Record<BranchingPreset, BranchingMode> = {
  // 今までの dg init と同じ
  "github-flow": { mode: "github-flow", base: "main" },
  // Epic の base（feature/<名前>）に作業を集め、統合チケットで main へ入れる
  feature: { mode: "long-lived", base: "main", branches: ["feature/*"] },
  "git-flow": {
    mode: "git-flow",
    develop: "develop",
    main: "main",
    hotfixLabel: "hotfix",
    hotfixPrefix: "hotfix",
  },
  // main → staging → production
  env: { mode: "env", base: "main", envs: ["staging", "production"] },
  // main に作業を集め、release/<版> へは backport のチケットで 1 つずつ入れる（release ブランチは main へ戻さない）
  "trunk-release": { mode: "long-lived", base: "main", branches: ["release/*"] },
};

/** プリセットが書く config の値（プリセットのモードと中の値から作ったもの） */
export const BRANCHING_VALUES: Record<BranchingPreset, BranchingValues> = {
  "github-flow": branchingValuesOf(BRANCHING_PRESET_MODES["github-flow"]),
  feature: branchingValuesOf(BRANCHING_PRESET_MODES.feature),
  "git-flow": branchingValuesOf(BRANCHING_PRESET_MODES["git-flow"]),
  env: branchingValuesOf(BRANCHING_PRESET_MODES.env),
  "trunk-release": branchingValuesOf(BRANCHING_PRESET_MODES["trunk-release"]),
};

/** モードの中の、base のほかのブランチ（git-flow の main、env の環境のブランチ）。base と同じ名前にはできない */
function otherBranchesOf(mode: BranchingMode): readonly string[] {
  return mode.mode === "git-flow" ? [mode.main] : mode.mode === "env" ? mode.envs : [];
}

export type BranchingModeName = (typeof BRANCHING_MODES)[number];

/**
 * モードごとの既定の中の値（モードを選んで書くとき、今の値がそのモードでなければここから始める）。
 * プリセットの中の値と同じで、long-lived は feature のもの（パターンは feature/*）
 */
const MODE_DEFAULTS: Record<BranchingModeName, BranchingMode> = {
  "github-flow": BRANCHING_PRESET_MODES["github-flow"],
  "long-lived": BRANCHING_PRESET_MODES.feature,
  "git-flow": BRANCHING_PRESET_MODES["git-flow"],
  env: BRANCHING_PRESET_MODES.env,
};

/**
 * モードを選んで書くときの、入れ始めの中の値（dg config branching set が省いた値に使い、設定画面が欄の初めの値に出す）。
 * 今の値から読み取ったモードが同じならその中の値、違うモードかカスタムならそのモードの既定で、base を今の git.base_branch にする。
 * 今の base が既定のほかのブランチ（git-flow の main、env の staging・production）と同じ名前なら、base を替えると統合の流れの
 * 入れ元と入れ先が同じになるので、既定のままにする
 */
export function branchingStartOf(
  name: BranchingModeName,
  reading: BranchingReading,
  base: string,
): BranchingMode {
  if (reading.mode === name) return reading;
  const defaults = MODE_DEFAULTS[name];
  return otherBranchesOf(defaults).includes(base) ? defaults : withBase(defaults, base);
}

/** 4 つのモードそれぞれの入れ始めの中の値（BRANCHING_MODES の順） */
export function branchingStartsOf(
  reading: BranchingReading,
  base: string,
): Record<BranchingModeName, BranchingMode> {
  return Object.fromEntries(
    BRANCHING_MODES.map((name) => [name, branchingStartOf(name, reading, base)]),
  ) as Record<BranchingModeName, BranchingMode>;
}

/** モードの中の値の名前（BranchingMode の、mode のほかの項目）。モードごとに使う名前は BRANCHING_MODE_VALUES */
export interface BranchingModeValues {
  base?: string | undefined;
  branches?: readonly string[] | undefined;
  develop?: string | undefined;
  main?: string | undefined;
  hotfixLabel?: string | undefined;
  hotfixPrefix?: string | undefined;
  envs?: readonly string[] | undefined;
}

/** モードごとの中の値の名前（ヘルプと、モードが使わない値を渡したときの誤りの正本） */
export const BRANCHING_MODE_VALUES: Record<
  BranchingModeName,
  readonly (keyof BranchingModeValues)[]
> = {
  "github-flow": ["base"],
  "long-lived": ["base", "branches"],
  "git-flow": ["develop", "main", "hotfixLabel", "hotfixPrefix"],
  env: ["base", "envs"],
};

/**
 * 中の値を渡す dg config branching set の入力の名前（中の値の名前 → 入力の名前）。CLI のオプションの名前はここから作り、
 * dg config branching はこれを inputs として返す（設定画面は名前を変換せずに引く）
 */
export const MODE_VALUE_INPUTS = {
  base: "base",
  branches: "branches",
  develop: "develop",
  main: "main",
  hotfixLabel: "hotfix_label",
  hotfixPrefix: "hotfix_prefix",
  envs: "envs",
} as const satisfies Record<keyof Required<BranchingModeValues>, string>;

/** 中の値を渡す入力の名前 */
export type ModeValueInput = (typeof MODE_VALUE_INPUTS)[keyof typeof MODE_VALUE_INPUTS];

/** 渡した中の値のうち、そのモードが使わないものの名前 */
export function unusedModeValues(
  name: BranchingModeName,
  given: BranchingModeValues,
): (keyof BranchingModeValues)[] {
  const used = BRANCHING_MODE_VALUES[name];
  return (Object.keys(given) as (keyof BranchingModeValues)[]).filter(
    (key) => given[key] !== undefined && !used.includes(key),
  );
}

/**
 * 入れ始めの中の値（start）に、渡した中の値を重ねたモード。値は config に書く形にそろえる（前後の空白を除き、ラベルは小文字）。
 * そのモードが使わない値は見ない（呼ぶ側が unusedModeValues で先に断る）
 */
export function branchingModeWith(start: BranchingMode, given: BranchingModeValues): BranchingMode {
  const text = (value: string | undefined, fallback: string) => (value ?? fallback).trim();
  const list = (value: readonly string[] | undefined, fallback: readonly string[]) =>
    (value ?? fallback).map((entry) => entry.trim()) as NonEmptyList<string>;
  switch (start.mode) {
    case "github-flow":
      return { mode: start.mode, base: text(given.base, start.base) };
    case "long-lived":
      return {
        mode: start.mode,
        base: text(given.base, start.base),
        branches: list(given.branches, start.branches),
      };
    case "git-flow":
      return {
        mode: start.mode,
        develop: text(given.develop, start.develop),
        main: text(given.main, start.main),
        hotfixLabel: text(given.hotfixLabel, start.hotfixLabel).toLowerCase(),
        hotfixPrefix: text(given.hotfixPrefix, start.hotfixPrefix),
      };
    case "env":
      return {
        mode: start.mode,
        base: text(given.base, start.base),
        envs: list(given.envs, start.envs),
      };
  }
}

export type BranchingConfigKey = (typeof BRANCHING_CONFIG_KEYS)[number];

/** 5 つの値のうちの 1 つの、書く前と後。一覧は、書いていないとき空（[]） */
export interface BranchingChange {
  key: BranchingConfigKey;
  before: string | readonly string[];
  after: string | readonly string[];
  changed: boolean;
}

/** 5 つの値を、キー（BRANCHING_CONFIG_KEYS の順）ごとの値にする。書いていない一覧は空 */
function valuesByKey(
  values: BranchingValues,
): Record<BranchingConfigKey, string | readonly string[]> {
  return {
    "git.base_branch": values.git.base_branch,
    "git.label_bases": values.git.label_bases ?? [],
    "git.label_prefixes": values.git.label_prefixes ?? [],
    "git.promotions": values.git.promotions ?? [],
    "merge.base_methods": values.merge?.base_methods ?? [],
  };
}

/**
 * モードを選んで書くときの、5 つの値それぞれの書く前（今のチームの値）と後（モードが作る値）。モードが使わないキーは後が空になる。
 * 変わるかは値をそのまま比べる（並びも見る）：書き込みは後の値で置き換えるので、並びだけの違いも書き換えになる
 */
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
    changed: JSON.stringify(from[key]) !== JSON.stringify(to[key]),
  }));
}

/**
 * モードの base（作業ブランチを切るブランチ。git-flow では develop）を替えたモード。
 * dg init --base-branch はこれでプリセットの base を替えてから値を作り直す。base_branch だけを書き換えると、統合の流れ
 * （git-flow の develop=main、env の main=staging）が新しい base とつながらず、値がどのモードでも作れないカスタムになるため
 */
export function withBase(mode: BranchingMode, base: string): BranchingMode {
  return mode.mode === "git-flow" ? { ...mode, develop: base } : { ...mode, base };
}

/**
 * base に渡すとプリセットのほかのブランチ（git-flow の main、env の環境のブランチ）と同じになる名前。なければ null。
 * 同じ名前を base にすると、統合の流れの入れ元と入れ先が同じになり（main=main）、config の検証を通らない。
 * 統合の流れを黙って落とすと頼んだプリセットと違う戦略を書くので、dg init は書く前に断る
 */
export function presetBaseClash(preset: BranchingPreset, base: string): string | null {
  return otherBranchesOf(BRANCHING_PRESET_MODES[preset]).includes(base) ? base : null;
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
  feature:
    "an Epic gathers its work on its base branch (feature/<name>, set with dg epic update --base), which a promote ticket merges into main; tickets based on main are squashed, and dg pr merge merges a promote pull request with a merge commit",
  "git-flow":
    "work branches are cut from develop; tickets labeled hotfix are cut from main as hotfix/<id>-<value>; dg next suggests promoting develop into main; tickets based on main (hotfix ones included) are squashed, and dg pr merge merges a promote pull request with a merge commit",
  env: "for review.mode pr: work branches are cut from main; dg next suggests promoting main into staging and staging into production, and dg pr merge merges those promote pull requests with merge commits; merge.base_methods names merge for staging and production, so with review.mode local dg merge (which only squashes) refuses the promote tickets",
  "trunk-release":
    "work branches are cut from main; a fix reaches a release branch (release/<version>) through a backport ticket (backport_to), squashed",
};
