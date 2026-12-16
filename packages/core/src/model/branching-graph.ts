// ブランチ戦略の git のグラフのデータ（レーン・分かれ目・合流とその方法）と、値から読み取ったモードを、config の値と
// Epic・Iteration の base から決める（dg config branching の結果。判断は ADR-039）。git もファイルも読まない：グラフは
// ブランチの今の姿ではなく、今の決まりで dg がどこから切ってどこへどう入れるかを表す。
// 組み合わせは branching-graph.test.ts が網羅する

import {
  BRANCHING_CONFIG_KEYS,
  type BranchingMode,
  type BranchingModeName,
  type BranchingReadValues,
  type BranchingUnit,
  branchingStartsOf,
  MODE_VALUE_CHOICES,
  MODE_VALUE_INPUTS,
  readBranchingMode,
} from "./branching.js";
import { decideMergeMethod, type MergeMethod } from "./merge-method.js";
import { groupPromoteTargetOf } from "./promote.js";
import type { ReviewMode } from "./review-mode.js";
import { featureBranchFormOf } from "./ticket-base.js";

/** 作業ブランチの名前の形（claim が記録する形と同じ書き方で、ヘルプもこの形で案内している） */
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
  /** config のブランチ戦略の値（model/branching.ts の BRANCHING_CONFIG_KEYS） */
  values: BranchingReadValues;
  /** config の merge.method（統合でない dg pr merge の方法） */
  mergeMethod: MergeMethod;
  /** config の review.mode。local は dg merge が squash だけを作る */
  reviewMode: ReviewMode;
  /** 開いている Epic */
  epics: readonly BranchingGroupFacts[];
  /** 閉じていない Iteration */
  iterations: readonly BranchingGroupFacts[];
}

/**
 * レーン。branch は名前のある長く続くブランチ、work はチケットの作業ブランチ（base ごとに 1 本で代表する）。
 * branch は name で一意。work は base で一意で、forks に base からの 1 件、merges に base への 1 件を持つ
 */
export interface BranchingLane {
  name: string;
  kind: "branch" | "work";
  /** work のときの、切る元でマージの向き先のレーン（branch の name）。branch は null */
  base: string | null;
  /** 既定の base（git.base_branch）か */
  default: boolean;
  /** ここを base にする開いている Epic の ID */
  epics: string[];
  /** ここを base にする閉じていない Iteration の ID */
  iterations: string[];
  /**
   * feature モードの例のレーンなら、その単位。単位のまとまりが開いていないなどで、dg が作るブランチが 1 本もないときだけ置き、
   * 実在のまとまりを指さない。ほかのレーンは null
   */
  example: BranchingUnit | null;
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
 * 合流（from を to へ入れる）とその方法。work は作業ブランチを base へ、promote は dg が作った（feature モードでは、これから作る
 * ものと例も）Epic・Iteration の base を既定の base へ入れる統合
 */
export interface BranchingMerge {
  from: string;
  to: string;
  kind: "work" | "promote";
  method: MergeMethod;
}

export interface BranchingGraph {
  lanes: BranchingLane[];
  forks: BranchingFork[];
  merges: BranchingMerge[];
}

/** dg config branching の結果 */
export interface BranchingView {
  /** 値から読み取ったモードと中の値 */
  mode: BranchingMode;
  graph: BranchingGraph;
  /** モードを読み取る config のキー（BRANCHING_CONFIG_KEYS）。設定画面はこの並びでブランチ戦略の節に項目を集める */
  keys: readonly string[];
  /**
   * モードを選んで書くとき（dg config branching set）の、モードごとの入れ始めの中の値：どれも今の config の値
   * （model/branching.ts の branchingStartOf）。設定画面はこれを欄の初めの値に出す
   */
  starts: Record<BranchingModeName, BranchingMode>;
  /**
   * 中の値の名前（starts の各モードの、mode のほかの項目）から、dg config branching set の入力の名前。
   * 設定画面は starts の値をこの名前で config.branching.set に渡す
   */
  inputs: typeof MODE_VALUE_INPUTS;
  /** 決まった選択肢から選ぶ中の値の、選べる値（MODE_VALUE_CHOICES）。設定画面はその欄を選択欄にする */
  choices: typeof MODE_VALUE_CHOICES;
}

/** 読み取ったモードとグラフ。どちらも同じ値から作る */
export function branchingViewOf(facts: BranchingFacts): BranchingView {
  return {
    mode: readBranchingMode(facts.values),
    graph: branchingGraphOf(facts),
    keys: BRANCHING_CONFIG_KEYS,
    starts: branchingStartsOf(facts.values),
    inputs: MODE_VALUE_INPUTS,
    choices: MODE_VALUE_CHOICES,
  };
}

/** レーンを持つまとまり。例（example）は ID を持たない */
interface LaneGroup {
  base: string;
  /** dg がこの base を作ったと記録したか */
  created: boolean;
  /** 統合する先（統合の合流を持たないなら undefined） */
  promoteTo: string | undefined;
}

/**
 * グラフのデータを決める。
 *
 * 長く続くレーンは、既定の base・Epic の base・Iteration の base の順に、初めて出たところへ置く。feature モードでは、単位
 * （git.branching.unit）のまとまりで base を書いていないものも並べる。dg が作った記録（baseCreated）があれば、その記録のブランチ名
 * （`e3-login`）を base とする：次の claim がそのブランチに戻るため。base も記録もないものは、`e3-<value>`（model/ticket-base.ts の
 * featureBranchFormOf）を base とする：作業ブランチを切る最初の claim が名前を付けて base に書くブランチで、名前はまだ決まって
 * いないので形で表す（`<value>` は claim が渡す値。省くと ID だけ）。単位でないほうに人が書いた base が先に使われるチケットは表さない。
 *
 * 作業ブランチのレーンは、チケットの base になるレーンごとに置く：既定の base と、Epic・Iteration の base。
 *
 * 統合の合流は、dg が作ったと記録した Epic・Iteration の base から既定の base へ（dg next が統合を勧めるときと同じ
 * model/promote.ts の groupPromoteTargetOf で決める）。人が用意した base は、統合の合流を持たない。名前の形で表すものは、最初の claim が
 * 作って記録するので、作る前から持たせる。
 *
 * feature モードで、単位のまとまりに統合の合流が 1 つもない（開いているものがない・どれも人が用意した base を持つ）ときは、例のレーン
 * （`<ID>-<value>`）を 1 本足す：足さないと github-flow と同じ図になり、モードが何を変えるかが図からわからない。
 *
 * 方法は、review.mode が pr なら dg pr merge と同じ関数で決める（decideMergeMethod。統合はマージコミット、ほかは merge.method）。
 * local なら、dg merge は統合チケットも含めていつも squash する
 */
export function branchingGraphOf(facts: BranchingFacts): BranchingGraph {
  const { values } = facts;
  const defaultBase = values.git.base_branch;
  // feature モードは、単位のまとまりのうち base を書いていないものに、claim が base に書くことになる feature ブランチを重ねる
  const mode = readBranchingMode(values);
  const unit = mode.mode === "feature" ? mode.unit : undefined;
  /** まだない feature ブランチ（名前は形）。作るのは claim なので、統合する先は dg が作ったものと同じ */
  const planned = (id: string): LaneGroup => ({
    base: featureBranchFormOf(id),
    created: false,
    promoteTo: defaultBase,
  });
  const laneGroups = (kind: BranchingUnit, groups: readonly BranchingGroupFacts[]) =>
    groups.flatMap((g): (LaneGroup & { id: string })[] => {
      // dg が作った記録のあるまとまりは、claim がその記録のブランチに戻る（ticket-base.ts の derivedBaseOf）ので、その名前で表す
      const base = g.base ?? (kind === unit ? g.baseCreated : undefined);
      if (base === undefined) return kind === unit ? [{ id: g.id, ...planned(g.id) }] : [];
      const promoteTo = groupPromoteTargetOf({ base, baseCreated: g.baseCreated }, defaultBase);
      return [{ id: g.id, base, created: base === g.baseCreated, promoteTo }];
    });
  const epics = laneGroups("epic", facts.epics);
  const iterations = laneGroups("iteration", facts.iterations);

  const lanes: BranchingLane[] = [];
  const longLived = new Map<string, BranchingLane>();
  const lane = (name: string): BranchingLane => {
    let found = longLived.get(name);
    if (!found) {
      found = {
        name,
        kind: "branch",
        base: null,
        default: name === defaultBase,
        epics: [],
        iterations: [],
        example: null,
      };
      longLived.set(name, found);
      lanes.push(found);
    }
    return found;
  };
  lane(defaultBase);
  for (const epic of epics) add(lane(epic.base).epics, epic.id);
  for (const iteration of iterations) add(lane(iteration.base).iterations, iteration.id);
  const groups: LaneGroup[] = [...epics, ...iterations];
  if (
    unit !== undefined &&
    !(unit === "epic" ? epics : iterations).some((g) => g.promoteTo !== undefined)
  ) {
    const example = planned("<ID>");
    lane(example.base).example = unit;
    groups.push(example);
  }

  const methodOf = (promote: boolean): MergeMethod =>
    facts.reviewMode === "local"
      ? "squash"
      : decideMergeMethod({ fallback: facts.mergeMethod, promote });

  const forks: BranchingFork[] = [];
  const merges: BranchingMerge[] = [];

  // Epic・Iteration の base の分かれ目（既定の base そのものは切らない）
  const createdByDg = new Set(groups.flatMap((g) => (g.created ? g.base : [])));
  for (const group of groups) {
    if (group.base === defaultBase || forks.some((f) => f.to === group.base)) continue;
    forks.push({
      from: defaultBase,
      to: group.base,
      kind: "base",
      created: createdByDg.has(group.base),
    });
  }

  // 作業ブランチのレーン。同じ base は 1 本にまとめる
  const workBases = new Set<string>();
  const workLane = (base: string): void => {
    if (workBases.has(base)) return;
    workBases.add(base);
    const name = WORK_BRANCH_FORM;
    lanes.push({
      name,
      kind: "work",
      base,
      default: false,
      epics: [],
      iterations: [],
      example: null,
    });
    forks.push({ from: base, to: name, kind: "work", created: null });
    merges.push({ from: name, to: base, kind: "work", method: methodOf(false) });
  };
  workLane(defaultBase);
  for (const group of groups) workLane(group.base);

  // 統合の合流。同じ base の Epic・Iteration がいくつあっても 1 つにまとめる
  for (const group of groups) {
    if (group.promoteTo === undefined) continue;
    if (merges.some((m) => m.kind === "promote" && m.from === group.base)) continue;
    merges.push({ from: group.base, to: group.promoteTo, kind: "promote", method: methodOf(true) });
  }

  return { lanes, forks, merges };
}

function add(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}
