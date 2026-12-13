// dg init --branching が新しいボードの config に書き出す、よくあるブランチ戦略の設定（プリセット）の表（判断は ADR-039）。
// 戦略は dg に組み込まない：プリセットは config の値の組み合わせを書き出すだけで、戦略の名前は記録せず、書いた後は
// 普通の設定として dg config set で変える。git もファイルも読まない。各プリセットが config の検査を通ることは branching.test.ts が確かめる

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

/** プリセットが書く config の値。書くのは base の既定と、空でない決まりだけ（空の一覧は既定と同じなので書かない） */
export interface BranchingValues {
  git: {
    base_branch: string;
    label_bases?: string[];
    label_prefixes?: string[];
    promotions?: string[];
  };
  merge?: {
    base_methods?: string[];
  };
}

/**
 * プリセットごとの値。ブランチの名前は、それぞれの戦略でよく使われるものにする（チームの名前と違えば、書いた後に dg config set で直す）。
 * merge.base_methods はチケットの base で方法を選び、統合チケットかどうかを見ない。そのため、普通のチケットも base にする
 * main には merge を書かない（書くと main を base にするチケットがみなマージコミットになり、review.mode: local の dg merge に拒まれる）。
 * 統合の PR は、--method を省いた dg pr merge が base_methods に関わらずマージコミットで入れる（model/merge-method.ts）。
 * staging・production のように統合だけが向かうブランチに merge を書く理由は env の項に書く
 */
export const BRANCHING_VALUES: Record<BranchingPreset, BranchingValues> = {
  // 作業ブランチを main から切って main へ squash する。今までの dg init と同じ
  "github-flow": { git: { base_branch: "main" } },
  // Epic の base（feature/<名前>）に作業を集め、統合チケットで main へ入れる。統合の流れは dg が作った Epic の base から勧めるので、promotions は書かない
  feature: {
    git: { base_branch: "main" },
    merge: { base_methods: ["feature/*=squash"] },
  },
  // develop に作業を集めて main へ統合する。hotfix のラベルのチケットは main から hotfix/<id>-<値> で切る
  "git-flow": {
    git: {
      base_branch: "develop",
      label_bases: ["hotfix=main"],
      label_prefixes: ["hotfix=hotfix"],
      promotions: ["develop=main"],
    },
  },
  // main に作業を集め、環境のブランチへ順に統合する（main → staging → production）。review.mode: pr で使う前提。
  // staging=merge・production=merge は、PR の形では効き目がない（--method を省いた dg pr merge は統合チケットをいつもマージコミットで入れる）。
  // それでも書き続けるのは、外すと review.mode: local の dg merge が統合を squash し、to に from にないコミットが残って、
  // 2 回目からの統合で毎回 to の取り込みが要るため。書いておけば dg merge が拒み（REJECTED）、その形を始めから避けられる
  env: {
    git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
    merge: { base_methods: ["staging=merge", "production=merge"] },
  },
  // main に作業を集め、release/<版> へは backport のチケットで 1 つずつ入れる（release ブランチは main へ戻さない）
  "trunk-release": {
    git: { base_branch: "main" },
    merge: { base_methods: ["release/*=squash"] },
  },
};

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
