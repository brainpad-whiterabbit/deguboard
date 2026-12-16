// チケットの base（作業ブランチの元で、マージの向き先になるブランチ）を決める（TK-15。判断は ADR-039）。
// git もファイルも読まない：事実（チケットの指定・Epic と Iteration の base・feature モードが導いた base・既定）を受けて結果を返すだけで、
// claim・update・config set はここを呼ぶ。優先順の組み合わせは ticket-base.test.ts が網羅する

import type { BranchingModeName, BranchingUnit } from "./branching.js";

/**
 * base を決めた出どころ（チケットの `base_from`）。claim が決める優先順は DECIDED_BASE_SOURCES。
 * label（前の版の config の git.label_bases から決めたもの）は、記録済みのチケットを読むためだけに残す。今の claim は記録しない
 */
export const BASE_SOURCES = ["promote", "ticket", "label", "epic", "iteration", "default"] as const;
export type BaseSource = (typeof BASE_SOURCES)[number];

/**
 * claim が base を決める出どころ。優先順はこの並びで、前のものほど強い：
 * promote（統合チケットの `promote.to`。model/promote.ts）＞ ticket（チケットの指定 `ticket update --base`）＞
 * epic（Epic の base）＞ iteration（Iteration の base）＞ default（config の git.base_branch）。
 * feature モードが導いた base（derivedBaseOf）は、書いてある base のどれよりも後、default の前に見て、出どころは単位（epic か iteration）になる
 */
export const DECIDED_BASE_SOURCES = [
  "promote",
  "ticket",
  "epic",
  "iteration",
  "default",
] as const satisfies readonly BaseSource[];
export type DecidedBaseSource = (typeof DECIDED_BASE_SOURCES)[number];

/** `--base` のブランチ名に使えない値のときの案内（ヘルプとエラーで同じ文を使う） */
export const BASE_VALUE_FORM = "a branch name without the remote name (such as release/1.x)";

/** base を決める事実。どれも呼び手が読んで渡す */
export interface TicketBaseFacts {
  /** 統合チケットの統合する先（`promote.to`。普通のチケットは undefined） */
  promote?: string | undefined;
  /** チケットの指定（designatedBase。なければ undefined） */
  ticket?: string | undefined;
  /** チケットの Epic の base（Epic がないか、Epic に base がなければ undefined） */
  epic?: string | undefined;
  /** チケットの Iteration の base（同上） */
  iteration?: string | undefined;
  /** feature モードが単位から導いた base（derivedBaseOf。導かないときは undefined） */
  derived?: DerivedBase | undefined;
  /** config の git.base_branch */
  fallback: string;
}

/** 決めた base と出どころ */
export interface TicketBase {
  base: string;
  from: DecidedBaseSource;
  /**
   * 単位から導いた base か（導いたときだけ true を持つ）。claim は、この名前を単位の Epic・Iteration の base に書く。
   * Epic・Iteration に書いてある base から決めたときは持たない
   */
  derived?: true;
  /**
   * 導いた名前が、dg が前に作った記録（単位の Epic・Iteration の base_created の branch）のものか（そのときだけ true を持つ）。
   * 名前は決まっているので、claim の `--feature-branch` の値は使わない
   */
  recorded?: true;
}

/**
 * チケットの base を優先順（DECIDED_BASE_SOURCES）で決める。チケットのラベルは見ない。
 * 導いた base は、書いてある base（統合する先・チケットの指定・Epic・Iteration）がどれもないときだけ使う：人が書いた値は
 * そのまとまりの向き先を名指しした意図で、導いた名前はモードの既定なので、単位が epic で Epic に base がなく Iteration に人が書いた
 * base があるときも、Iteration の base が勝つ（単位が iteration で Epic に base があるときも同じ）
 */
export function decideTicketBase(facts: TicketBaseFacts): TicketBase {
  if (facts.promote !== undefined) return { base: facts.promote, from: "promote" };
  if (facts.ticket !== undefined) return { base: facts.ticket, from: "ticket" };
  if (facts.epic !== undefined) return { base: facts.epic, from: "epic" };
  if (facts.iteration !== undefined) return { base: facts.iteration, from: "iteration" };
  if (facts.derived !== undefined)
    return {
      base: facts.derived.base,
      from: facts.derived.from,
      derived: true,
      ...(facts.derived.recorded ? { recorded: true as const } : {}),
    };
  return { base: facts.fallback, from: "default" };
}

/**
 * feature モードの、単位（Epic・Iteration）の feature ブランチの名前。チケットの作業ブランチ（`t12-fix-login`）と同じ `<ID>-<値>` の形で、
 * ブランチからまとまりを ID で引ける（`e3-login`・`s5-search`）。値はブランチを作る最初の claim が渡し（`--feature-branch`）、
 * 省くと ID だけ（`e3`）。自分の ID と `-` で始まる値（と ID だけの値）はそのまま使う。値に書けるものを確かめるのは
 * commands/claim-judge.ts の requireFeatureBranchValue で、ここは組み立てるだけ
 */
export function featureBranchOf(id: string, value?: string): string {
  if (value === undefined || value === id || value.startsWith(`${id}-`)) return value ?? id;
  return `${id}-${value}`;
}

/**
 * まだ名前の決まっていない feature ブランチを表す形（`e3-<value>`）。ブランチ戦略のグラフが、base も dg が作った記録もない
 * 単位のまとまりのレーンに使う。作業ブランチの形（branching-graph.ts の WORK_BRANCH_FORM）と同じ書き方で、`<value>` が実在のブランチ名でないことを示す
 */
export function featureBranchFormOf(id: string): string {
  return `${id}-<value>`;
}

/** 単位から base を導く事実。どれも呼び手が読んで渡す */
export interface DerivedBaseFacts {
  /** config の git.branching.mode と git.branching.unit */
  mode: BranchingModeName;
  unit: BranchingUnit;
  /** 作業ブランチを切る着手か（--without-branch の claim と、claim でない操作は false） */
  cutsBranch: boolean;
  /**
   * チケットの Epic（なければ undefined）。open は、閉じていないか。created は、dg が作ったと記録したブランチ
   * （base_created の branch。記録がなければ undefined）
   */
  epic?: { id: string; open: boolean; created?: string | undefined } | undefined;
  /** チケットの Iteration（この claim が入れた後のもの。なければ undefined）。open と created は Epic と同じ */
  iteration?: { id: string; open: boolean; created?: string | undefined } | undefined;
  /** feature ブランチの名前の値（claim の `--feature-branch`。省いたら undefined で、名前は ID だけ） */
  value?: string | undefined;
}

/** 単位から導いた base と、その単位の Epic・Iteration */
export interface DerivedBase {
  from: "epic" | "iteration";
  id: string;
  base: string;
  /** 名前が、dg が前に作った記録（base_created の branch）のものか。そのときだけ true を持ち、値（value）は使っていない */
  recorded?: true;
}

/**
 * feature モードが、チケットの単位（Epic か Iteration）から導く base。導かないときは undefined で、上から順に：
 *   - モードが github-flow（unit は読まない）
 *   - 作業ブランチを切らない：導いた名前は claim がブランチを作って単位に書くときだけ使う。切らない claim（--without-branch）と
 *     claim でない操作（ticket update --base none）はブランチを作れないので、ないブランチを base に記録しない
 *   - チケットが単位に入っていない（単位が epic で Epic の外のチケットは、既定の base を使う）。単位でないほうは見ない
 *   - 単位の Epic・Iteration が閉じている：終わったまとまりに、新しい長く続くブランチを作らない
 *
 * 導く名前は、単位の Epic・Iteration に dg が作った記録（base_created）があれば、その記録のブランチ（値は使わない）。ここに来るのは
 * base が書いていないときなので、記録があるのは人が base を外した後で、そのブランチには統合していない変更が残りうる。値から
 * 別の名前を作ると、claim が記録を新しい名前で上書きし、統合の勧め・close の拒否・片付けが前のブランチを見なくなる。
 * 記録がなければ、値から組み立てる（featureBranchOf）
 */
export function derivedBaseOf(facts: DerivedBaseFacts): DerivedBase | undefined {
  if (facts.mode !== "feature" || !facts.cutsBranch) return undefined;
  const group = facts.unit === "epic" ? facts.epic : facts.iteration;
  if (!group || !group.open) return undefined;
  if (group.created !== undefined)
    return { from: facts.unit, id: group.id, base: group.created, recorded: true };
  return { from: facts.unit, id: group.id, base: featureBranchOf(group.id, facts.value) };
}

type BaseFields = { base?: string | undefined; base_from?: string | undefined };

/**
 * チケットの指定した base（`ticket create`・`ticket update` の `--base` で付けたもの）。claim が決まりから記録した base は指定ではない。
 * `base_from` のない `base`（手で書いたファイル）は指定として読む
 */
export function designatedBase(ticket: BaseFields): string | undefined {
  if (ticket.base === undefined) return undefined;
  return (ticket.base_from ?? "ticket") === "ticket" ? ticket.base : undefined;
}

/**
 * 作業をやめて todo に戻すときの base の扱い（unclaim と ticket move の todo）。チケットの指定は残し、
 * claim が決まりから記録した base は消す（次の claim が、そのときの決まりで決め直す）
 */
export function releasedBasePatch(ticket: BaseFields): {
  base: string | undefined;
  base_from: string | undefined;
} {
  const base = designatedBase(ticket);
  return { base, base_from: base === undefined ? undefined : "ticket" };
}

/**
 * チケットが使う base：記録した base、なければ既定（config の git.base_branch。base を記録する前の版で claim したチケットと、
 * まだ claim していないチケット）。作業ブランチを切る元・品質ゲート・マージ・照合・片付けは、どれもこの値で判定する
 */
export function ticketBaseOf(ticket: { base?: string | undefined }, fallback: string): string {
  return ticket.base ?? fallback;
}

/**
 * 照合の前に取り込む base：作業ブランチを持つ終わっていないチケットが使う base を、重複なく名前の順に並べる。
 * sync はこの一覧を 1 回でまとめて取り込む（チケットごとに取り込まない）
 */
export function basesInUse(
  tickets: Iterable<{ status: string; branch?: string | undefined; base?: string | undefined }>,
  fallback: string,
): string[] {
  const bases = new Set<string>();
  for (const t of tickets) {
    if (t.branch === undefined || t.status === "done" || t.status === "abandoned") continue;
    bases.add(ticketBaseOf(t, fallback));
  }
  return [...bases].sort();
}

/**
 * 既定の base（git.base_branch）を変える前に、前の値を書き込むチケットか：作業中（in_progress・review）で base の記録がないもの
 * （base を記録する前の版で claim したチケットと、ticket move で着手したチケット）。書かないと、変えた後の既定を base として読んでしまう
 */
export function needsBasePin(ticket: { status: string; base?: string | undefined }): boolean {
  return (
    (ticket.status === "in_progress" || ticket.status === "review") && ticket.base === undefined
  );
}
