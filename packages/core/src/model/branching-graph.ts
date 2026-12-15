// ブランチ戦略の git のグラフのデータ（レーン・分かれ目・合流とその方法）と、値から読み取ったモードを、config の値と
// Epic・Iteration の base から決める（dg config branching の結果。判断は ADR-039）。git もファイルも読まない：グラフは
// ブランチの今の姿ではなく、今の決まりで dg がどこから切ってどこへどう入れるかを表す。モードからではなく値から作るので、
// カスタムの値でも同じに描ける。組み合わせは branching-graph.test.ts が網羅する

import { parseLabelPrefix, withBranchPrefix } from "./branch-prefix.js";
import {
  BRANCHING_CONFIG_KEYS,
  type BranchingMode,
  type BranchingModeName,
  type BranchingReading,
  type BranchingValues,
  branchingStartsOf,
  MODE_VALUE_INPUTS,
  readBranchingMode,
} from "./branching.js";
import {
  decideLocalMergeMethod,
  decideMergeMethod,
  parseBaseMethod,
  type MergeMethod,
} from "./merge-method.js";
import { epicPromoteTargetOf, parsePromotion } from "./promote.js";
import type { ReviewMode } from "./review-mode.js";
import { parseLabelBase } from "./ticket-base.js";

/** 作業ブランチの名前の形（接頭辞のないもの。claim が記録する形と同じ書き方で、ヘルプもこの形で案内している） */
export const WORK_BRANCH_FORM = "<id>-<value>";

/** base を持つまとまり（終わっていない Epic・Iteration）の事実。呼び手が索引から読んで渡す */
export interface BranchingGroupFacts {
  id: string;
  /** まとまりの base（なければ undefined） */
  base?: string | undefined;
  /** dg が作ったと記録したブランチ（base_created の branch。なければ undefined） */
  baseCreated?: string | undefined;
}

/** グラフとモードを決める事実 */
export interface BranchingFacts {
  /** config の 5 つの値（git.base_branch・git.label_bases・git.label_prefixes・git.promotions・merge.base_methods） */
  values: BranchingValues;
  /** config の merge.method（決まりに当たらない base の、dg pr merge の方法） */
  mergeMethod: MergeMethod;
  /** config の review.mode。local は dg merge が squash だけを作り、squash 以外の決まりに当たる base を拒む */
  reviewMode: ReviewMode;
  /** 開いている Epic */
  epics: readonly BranchingGroupFacts[];
  /** 閉じていない Iteration */
  iterations: readonly BranchingGroupFacts[];
}

/**
 * レーン。branch は名前のある長く続くブランチ、pattern は merge.base_methods のパターン（feature/* など。当たるブランチの代表）、
 * work はチケットの作業ブランチ（base ごと・名前の形ごとに 1 本で代表する）。
 * branch と pattern は name で一意。work は name（名前の形）と base の組で一意で、forks に base からの 1 件、merges に base への 1 件を持つ
 */
export interface BranchingLane {
  name: string;
  kind: "branch" | "pattern" | "work";
  /** work のときの、切る元でマージの向き先のレーン（branch か pattern の name）。ほかは null */
  base: string | null;
  /** 既定の base（git.base_branch）か */
  default: boolean;
  /**
   * branch では、ここを base にする決まり（git.label_bases）のラベル。work では、チケットをこのレーンへ導く決まり
   * （git.label_bases・git.label_prefixes）のラベル（空なら、決まりに当たらないチケットの作業ブランチ）
   */
  labels: string[];
  /** ここを base にする開いている Epic の ID */
  epics: string[];
  /** ここを base にする閉じていない Iteration の ID */
  iterations: string[];
}

/**
 * 分かれ目（from から to を切る）。work は claim が base から作業ブランチを切る。base は Epic・Iteration の base で、
 * コードのリモートになければ最初の claim が既定の base から作る（created は dg が作ったと記録したか。work では null）
 */
export interface BranchingFork {
  from: string;
  to: string;
  kind: "work" | "base";
  created: boolean | null;
}

/**
 * 合流（from を to へ入れる）とその方法。work は作業ブランチを base へ、promote は長く続くブランチどうしの統合
 * （git.promotions の宣言と、dg が作った Epic の base）。refused は、review.mode が local で方法が squash でない
 * （dg merge が拒む）とき
 */
export interface BranchingMerge {
  from: string;
  to: string;
  kind: "work" | "promote";
  method: MergeMethod;
  refused: boolean;
}

export interface BranchingGraph {
  lanes: BranchingLane[];
  forks: BranchingFork[];
  merges: BranchingMerge[];
}

/** dg config branching の結果 */
export interface BranchingView {
  /** 値から読み取ったモードと中の値。どのモードでも作れない値は { mode: "custom" } */
  mode: BranchingReading;
  graph: BranchingGraph;
  /** モードを読み取る config のキー（BRANCHING_CONFIG_KEYS）。設定画面はこの並びでブランチ戦略の節に項目を集める */
  keys: readonly string[];
  /**
   * モードを選んで書くとき（dg config branching set）の、モードごとの入れ始めの中の値：読み取ったモードはその中の値、
   * ほかはそのモードの既定で base を今の git.base_branch にしたもの（model/branching.ts の branchingStartOf）。
   * 設定画面はこれを欄の初めの値に出す
   */
  starts: Record<BranchingModeName, BranchingMode>;
  /**
   * 中の値の名前（starts の各モードの、mode のほかの項目）から、dg config branching set の入力の名前（hotfixLabel は hotfix_label）。
   * 設定画面は starts の値をこの名前で config.branching.set に渡す
   */
  inputs: typeof MODE_VALUE_INPUTS;
}

/** 読み取ったモードとグラフ。どちらも同じ値から作る（モードはグラフを変えない） */
export function branchingViewOf(facts: BranchingFacts): BranchingView {
  const mode = readBranchingMode(facts.values);
  return {
    mode,
    graph: branchingGraphOf(facts),
    keys: BRANCHING_CONFIG_KEYS,
    starts: branchingStartsOf(mode, facts.values.git.base_branch),
    inputs: MODE_VALUE_INPUTS,
  };
}

/**
 * グラフのデータを決める。形に合わない決まりは読み飛ばす（スキーマが弾くので、ここに来るのは手で書いたファイルだけ）。
 *
 * 長く続くレーンは、値と Epic・Iteration が名指しするブランチを、既定の base・ラベルの決まりの base・統合の流れの from と to・
 * マージの方法の決まりのパターン・Epic の base・Iteration の base の順に、初めて出たところへ置く。`*` のあるパターンは pattern、
 * ないものは branch。
 *
 * 作業ブランチのレーンは、チケットの base になるレーンごとに置く：既定の base、ラベルの決まりの base（同じラベルに接頭辞の決まりが
 * あればその名前の形）、Epic・Iteration の base、マージの方法の決まりが名指しするレーン。最後のものは、統合の流れの to でも
 * あるときは置かない（環境のブランチのように、統合だけが向かうブランチに決まりを書く使い方があり、そこに作業は向かわない）。
 * base の決まりのないラベルの接頭辞の決まりは、既定の base の上に置く（そのチケットの base は、ほかのチケットと同じに
 * Epic・Iteration・既定から決まるので、代表として既定に描く）。
 *
 * 統合の合流は、git.promotions の宣言と、dg が作ったと記録した Epic の base（宣言があればその to、なければ既定の base へ。
 * dg next が統合を勧めるときと同じ model/promote.ts の epicPromoteTargetOf で決める）。人が用意した Epic の base と Iteration の base は、宣言がなければ
 * 統合の合流を持たない。
 *
 * 方法は、マージするコマンドと同じ関数で決める。review.mode が pr なら dg pr merge の決め方（decideMergeMethod。
 * 統合はマージコミット、ほかは決まり、なければ merge.method）。local なら dg merge の決め方（decideLocalMergeMethod。squash で、
 * 決まりが squash 以外を言う base は拒む）で、統合チケットも同じに扱われる
 */
export function branchingGraphOf(facts: BranchingFacts): BranchingGraph {
  const { values } = facts;
  const defaultBase = values.git.base_branch;
  const labelBases = (values.git.label_bases ?? []).flatMap((e) => parseLabelBase(e) ?? []);
  const labelPrefixes = (values.git.label_prefixes ?? []).flatMap((e) => parseLabelPrefix(e) ?? []);
  const promotions = (values.git.promotions ?? []).flatMap((e) => parsePromotion(e) ?? []);
  const baseMethods = values.merge?.base_methods ?? [];
  const patterns = baseMethods.flatMap((e) => parseBaseMethod(e)?.pattern ?? []);
  const epics = facts.epics.filter(hasBase);
  const iterations = facts.iterations.filter(hasBase);

  const lanes: BranchingLane[] = [];
  const longLived = new Map<string, BranchingLane>();
  const lane = (name: string): BranchingLane => {
    let found = longLived.get(name);
    if (!found) {
      found = {
        name,
        kind: name.includes("*") ? "pattern" : "branch",
        base: null,
        default: name === defaultBase,
        labels: [],
        epics: [],
        iterations: [],
      };
      longLived.set(name, found);
      lanes.push(found);
    }
    return found;
  };
  lane(defaultBase);
  for (const rule of labelBases) add(lane(rule.base).labels, rule.label);
  for (const promotion of promotions) {
    lane(promotion.from);
    lane(promotion.to);
  }
  for (const pattern of patterns) lane(pattern);
  for (const epic of epics) add(lane(epic.base).epics, epic.id);
  for (const iteration of iterations) add(lane(iteration.base).iterations, iteration.id);

  const mergeInto = (to: string, promote: boolean): Pick<BranchingMerge, "method" | "refused"> => {
    if (facts.reviewMode === "local") {
      const { method, refused } = decideLocalMergeMethod({ base: to, baseMethods });
      return { method, refused };
    }
    const { method } = decideMergeMethod({
      base: to,
      baseMethods,
      fallback: facts.mergeMethod,
      promote,
    });
    return { method, refused: false };
  };

  const forks: BranchingFork[] = [];
  const merges: BranchingMerge[] = [];

  // Epic・Iteration の base の分かれ目（既定の base そのものは切らない）
  const createdByDg = new Set(
    [...epics, ...iterations].flatMap((g) => (g.baseCreated === g.base ? g.base : [])),
  );
  for (const group of [...epics, ...iterations]) {
    if (group.base === defaultBase || forks.some((f) => f.to === group.base)) continue;
    forks.push({
      from: defaultBase,
      to: group.base,
      kind: "base",
      created: createdByDg.has(group.base),
    });
  }

  // 作業ブランチのレーン。同じ base と名前の形は 1 本にまとめ、導くラベルを集める
  const work = new Map<string, BranchingLane>();
  const workLane = (base: string, prefix: string | undefined, label?: string): void => {
    const name = withBranchPrefix(prefix, WORK_BRANCH_FORM);
    const key = JSON.stringify([base, name]);
    let found = work.get(key);
    if (!found) {
      found = { name, kind: "work", base, default: false, labels: [], epics: [], iterations: [] };
      work.set(key, found);
      lanes.push(found);
      forks.push({ from: base, to: name, kind: "work", created: null });
      merges.push({ from: name, to: base, kind: "work", ...mergeInto(base, false) });
    }
    if (label !== undefined) add(found.labels, label);
  };
  const prefixOf = (label: string) => labelPrefixes.find((p) => p.label === label)?.prefix;
  workLane(defaultBase, undefined);
  for (const rule of labelBases) workLane(rule.base, prefixOf(rule.label), rule.label);
  for (const rule of labelPrefixes)
    if (!labelBases.some((b) => b.label === rule.label))
      workLane(defaultBase, rule.prefix, rule.label);
  for (const group of [...epics, ...iterations]) workLane(group.base, undefined);
  for (const pattern of patterns)
    if (!promotions.some((p) => p.to === pattern)) workLane(pattern, undefined);

  // 統合の合流。宣言を先に置き、dg が作った Epic の base は、宣言のないものだけを既定の base へ向ける
  for (const promotion of promotions)
    merges.push({ ...promotion, kind: "promote", ...mergeInto(promotion.to, true) });
  for (const epic of epics) {
    const to = epicPromoteTargetOf(epic, promotions, defaultBase);
    if (to === undefined) continue;
    if (merges.some((m) => m.kind === "promote" && m.from === epic.base)) continue;
    merges.push({ from: epic.base, to, kind: "promote", ...mergeInto(to, true) });
  }

  return { lanes, forks, merges };
}

function hasBase(group: BranchingGroupFacts): group is BranchingGroupFacts & { base: string } {
  return group.base !== undefined;
}

function add(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}
