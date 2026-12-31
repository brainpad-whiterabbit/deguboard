// Epic・Iteration の base（feature/pay や release/1.2 のような長く続くブランチ。feature モードが導いた e3-login も同じ）を、
// claim が作るかと、Epic・Iteration に何を書くかの決定（EP-6・IT-5。判断は ADR-039）。
// 事実を受け取って決めるだけで、git・ファイルを読まない。事実を集めるのは claim-setup.ts の planBaseForClaim、git で作るのは
// createBaseForClaim。決定の組み合わせは base-create-judge.test.ts が git なしで確かめ、git を通すテスト（ticket-claim-setup.test.ts）は
// 経路の代表だけを見る

import type { BasePresence } from "../git/facts.js";
import type { BaseSource } from "../model/ticket-base.js";
import { shellQuote as q } from "../shell-quote.js";
import { setBaseBranch } from "./base-missing-judge.js";

/**
 * claim が base を作る対象か（git を読む前に決める）。対象は、作業ブランチを持つ claim の、出どころが Epic・Iteration の base だけ。
 * チケットの指定・既定の base（と、前の版がラベルの決まりから記録した label）は、チームが先に用意するブランチなので作らない。作業ブランチを持たない claim
 * （--without-branch）は、切る元もマージの向き先も要らない
 */
export function createsBaseFor(scope: { from: BaseSource; withBranch: boolean }): boolean {
  return scope.withBranch && (scope.from === "epic" || scope.from === "iteration");
}

/** 既定の base（作る base の元）のブランチを読んだ結果。読めない原因ごとに直し方が違うので分ける */
export type FallbackBranch =
  /** 今の先端が読めた（リモートがあれば取り込んだ先端） */
  | { kind: "tip"; tip: string }
  /** ブランチがない（リモートがあればリモートに、なければ手元に） */
  | {
      kind: "absent";
      /** 同じ名前のローカルのブランチはある（リモートがあるときだけ。まだ push していない） */
      local: boolean;
      /** メインの作業ツリーが今いるブランチ。HEAD を外していれば undefined */
      current: string | undefined;
      /** メインの作業ツリーの HEAD にコミットがない（最初のコミットの前） */
      unborn: boolean;
    }
  /** リモートに届かないなどで、あるかを確かめられない */
  | { kind: "unknown"; reason: string | undefined };

/** decideBaseCreation に要る事実（対象の base について読んだもの。createsBaseFor が真のときだけ集める） */
export interface BaseCreationFacts {
  /** claim が決めた base（model/ticket-base.ts の decideTicketBase） */
  base: string;
  /** base を持つ Epic か Iteration（案内に出す） */
  group: { kind: "epic" | "iteration"; id: string };
  /** 既定の base（config の git.base_branch）。作る base の元 */
  fallback: string;
  /** コードのリモートの名前（なければ undefined。base はローカルのブランチ） */
  remote: string | undefined;
  /** base がリモートにあるか（リモートがなければ、ローカルにあるか） */
  presence: BasePresence;
  /** presence が unknown のときの、確かめられなかった理由 */
  unknownReason?: string | undefined;
  /** 手元に base の ref（リモートの追跡ブランチかローカルのブランチ）があるか */
  tracked: boolean;
  /** 既定の base のブランチ。presence が absent のときだけ読む（ほかは undefined） */
  fallbackBranch: FallbackBranch | undefined;
}

/** claim が base について行うこと */
export type BaseCreation =
  /** 既にある（か、届かないが手元の ref で進められる）。作らない */
  | { kind: "exists" }
  /** start（既定の base の先端）から作る。リモートがあれば push する */
  | { kind: "create"; start: string }
  /** 作れない。claim を止め、理由（reason）と直し方（how）を示す */
  | { kind: "cannot"; reason: string; how: string };

const updateBase = (group: BaseCreationFacts["group"]) =>
  `dg ${group.kind} update ${group.id} --base <branch>`;

/** 手で base を作る方法と、base を変える逃げ道の案内（既定の base は読めたのに、作る git が拒まれたとき） */
export function baseCreationHow(
  f: Pick<BaseCreationFacts, "base" | "group" | "fallback" | "remote">,
): string {
  const command = f.remote
    ? `git push ${q(f.remote)} ${q(`${f.remote}/${f.fallback}:refs/heads/${f.base}`)}`
    : `git branch ${q(f.base)} ${q(f.fallback)}`;
  return `Create the branch yourself (${command}), or give ${f.group.id} another base (${updateBase(f.group)}), then claim again`;
}

/** リモートに届かなかったときの案内（base を確かめられないときと、既定の base を読めないときに同じ文を使う） */
const whenReachable = (remote: string | undefined) =>
  `Claim again when ${remote ?? "the remote"} is reachable: dg creates the branch if it is still missing then`;

/**
 * 既定の base（git.base_branch）のブランチがないときの直し方。既定の base から base を作るコマンドは必ず失敗するので示さず、
 * ない原因に合う手を先に示す：手元にだけあるなら push、最初のコミットの前ならコミット、ほかは git.base_branch の変更。
 * 逃げ道の Epic・Iteration の base は、作る元がないので、もうあるブランチに限る。
 * 最初のコミットの前は、今いるブランチもまだないので、git.base_branch をそれに変える前にコミット（リモートがあれば push も）が要ると示す
 */
function missingFallbackHow(
  f: BaseCreationFacts,
  missing: Extract<FallbackBranch, { kind: "absent" }>,
): string {
  const { current } = missing;
  // 今いるブランチが、git.base_branch の新しい値の候補になるか（作る base と同じなら、候補として示さない）
  const candidate = current !== f.fallback && current !== f.base ? current : undefined;
  const commitFirst =
    missing.unborn && f.remote
      ? `, which has no commits yet: unless ${f.remote} already has ${candidate}, commit there and push it to ${f.remote} first`
      : "";
  const here = candidate !== undefined ? `; this checkout is on ${candidate}${commitFirst}` : "";
  const existing = f.remote
    ? `a branch that is on ${f.remote}`
    : "a branch that this repository has";
  const set = `config's git.base_branch to the branch that work starts from, ${existing} (${setBaseBranch()}${here})`;
  const fixes: string[] = [];
  if (f.remote && missing.local)
    fixes.push(
      `Push ${f.fallback} to ${f.remote} (git push ${q(f.remote)} ${q(f.fallback)})`,
      `set ${set}`,
    );
  else if (missing.unborn) {
    fixes.push(
      `Make the first commit on ${f.fallback}${f.remote ? ` and push it to ${f.remote}` : ""}`,
    );
    if (f.remote) fixes.push(`set ${set}`);
    else if (candidate !== undefined)
      fixes.push(
        `commit on ${candidate}, which this checkout is on, and set config's git.base_branch to it (${setBaseBranch(q(candidate))})`,
      );
  } else fixes.push(`Set ${set}`);
  // 最初のコミットの前の、リモートのないリポジトリには、base にできるブランチがない
  if (f.remote || !missing.unborn)
    fixes.push(`give ${f.group.id} ${existing} as its base (${updateBase(f.group)})`);
  return `${fixes.join(", or ")}, then claim again: dg creates the base if it is still missing then`;
}

/**
 * Epic・Iteration の base を claim が作るかを決める。上から順に：
 *   - base があれば作らない
 *   - リモートに届かず確かめられないとき：手元に base の ref があれば、それで進める（前に取り込んだ base なので、リモートにあった。
 *     届かないリモートで claim を止めない）。なければ作れない（あるかわからないブランチを、届かないリモートに作れない）
 *   - base がないとき：既定の base の先端が読めれば、その先端から作る。読めなければ作れず、原因に合う直し方を示す（ブランチが
 *     ない：missingFallbackHow。確かめられない：届いてから claim し直す）。既定の base と同じ名前の base は、既定の base もない
 */
export function decideBaseCreation(f: BaseCreationFacts): BaseCreation {
  if (f.presence === "present") return { kind: "exists" };
  const where = f.remote ? `on ${f.remote}` : "in this repository";
  const named = `Branch ${f.base} (the base of ${f.group.id})`;
  if (f.presence === "unknown") {
    if (f.tracked) return { kind: "exists" };
    return {
      kind: "cannot",
      reason: `Could not check whether branch ${f.base} (the base of ${f.group.id}) is ${where}${f.unknownReason ? ` (${f.unknownReason})` : ""}, so it was not created`,
      how: whenReachable(f.remote),
    };
  }
  const from = f.fallbackBranch;
  if (from?.kind === "tip") return { kind: "create", start: from.tip };
  if (from?.kind !== "absent")
    return {
      kind: "cannot",
      reason: `${named} is not ${where}, and dg could not create it, because config's git.base_branch (${f.fallback}), which it would start from, could not be read ${where}${from?.reason ? ` (${from.reason})` : ""}`,
      how: whenReachable(f.remote),
    };
  return {
    kind: "cannot",
    reason:
      f.base === f.fallback
        ? `${named} is not ${where}, and it is also config's git.base_branch, so there is no branch to create it from`
        : `${named} is not ${where}, and dg could not create it, because the branch of config's git.base_branch (${f.fallback}), which it would start from, is not ${where} either`,
    how: missingFallbackHow(f, from),
  };
}

/** 作った base の記録（Epic・Iteration の base_created）を書く先を決める事実 */
export interface BaseRecordFacts {
  /** この claim が（やり直しの前の回を含めて）作った base のブランチ名。作っていなければ undefined */
  created: string | undefined;
  /** 今の回で決めた base と、その出どころの Epic・Iteration（対象でなければ undefined） */
  base: string;
  group: { kind: "epic" | "iteration"; id: string } | undefined;
}

/**
 * 作った base を記録する Epic・Iteration。作っていなければ記録しない。書き込みのやり直し（push の競合）の間に base の出どころが
 * 変わり、今の回の base が作ったブランチでなくなったときも記録しない（そのブランチは作った記録を持たず、dg は消さない）
 */
export function baseRecordTarget(f: BaseRecordFacts): BaseRecordFacts["group"] {
  return f.created !== undefined && f.created === f.base ? f.group : undefined;
}

/** この claim が作った base が、まとまりの base にならなかったかを決める事実 */
export interface CreatedBaseFacts {
  /**
   * この claim が（やり直しの前の回に）作った base と、名前を付けた Epic・Iteration。derived は、feature モードが単位から導いた
   * 名前で作ったか（人が書いた base を作ったときは false）。作っていなければ undefined
   */
  created:
    | { branch: string; group: { kind: "epic" | "iteration"; id: string }; derived: boolean }
    | undefined;
  /** 今の回で決めた base と、その出どころの Epic・Iteration（Epic・Iteration でなければ undefined）、導いたか */
  base: string;
  group: { kind: "epic" | "iteration"; id: string } | undefined;
  derived: boolean;
}

/**
 * この claim が作った feature ブランチが、同時の claim に負けて、まとまりの base にならなかったか（真なら claim が警告で知らせる）。
 * feature ブランチの名前は claim が渡す値で決まる（model/ticket-base.ts の featureBranchOf）ので、同じ Epic を同時に claim した 2 人が
 * 別の値を渡すと、2 人とも自分の名前のブランチを作って push できる。base に残るのは先に書き込みを push した側の名前で、
 * 後の側はやり直しでそれを読む。そのとき後の側が作ったブランチは、作った記録のないまま残る。
 *
 * 真になるのは、同じまとまりに別の名前の base が書いてあるときだけ。dg はそのブランチを消さない：先に push した別の claim が、
 * そのブランチを既にあるものとして base に記録しているかもしれず、使われていないことを claim は確かめられない。残したことを知らせ、
 * 片付けは人に任せる。人が書いた base を作ったとき（derived が false）と、まとまりに base がないときは、base が変わった一般の警告に任せる
 */
export function supersededCreatedBase(f: CreatedBaseFacts): boolean {
  if (!f.created?.derived || f.derived || !f.group) return false;
  return (
    f.group.kind === f.created.group.kind &&
    f.group.id === f.created.group.id &&
    f.base !== f.created.branch
  );
}

/** claim が、base の出どころの Epic・Iteration に同じ書き込みで書くもの */
export interface GroupBaseWrite {
  group: NonNullable<BaseRecordFacts["group"]>;
  /** base に書く名前（feature モードが単位から導いた base。書いてある base から決めたときは undefined で、base を書かない） */
  base: string | undefined;
  /** 作った記録（base_created）を書くか（baseRecordTarget） */
  created: boolean;
}

/**
 * claim が Epic・Iteration に書くものを決める。書くものがなければ undefined。
 *   - 導いた base（derived）は、ブランチを今作ったか・既にあったかに関わらず、その名前を base に書く。書いておけば、後のチケットは
 *     書いてある base として読み、モードを github-flow に戻しても同じブランチに集まる
 *   - 作った記録は、この claim が作ったブランチが今の回の base のときだけ書く（既にあったブランチは人が用意したものとして扱い、
 *     記録しない。dg は記録のないブランチを消さない）
 * 書いてある base から決めた回（同じ Epic の 2 枚目から後と、同時の claim の後に push した側のやり直し）は base を書かないので、
 * 先に書かれた base を上書きしない
 */
export function decideGroupBaseWrite(
  f: BaseRecordFacts & { derived: boolean },
): GroupBaseWrite | undefined {
  if (!f.group) return undefined;
  const created = baseRecordTarget(f) !== undefined;
  if (!created && !f.derived) return undefined;
  return { group: f.group, base: f.derived ? f.base : undefined, created };
}

/**
 * 導いた base を書いた後も、その Epic・Iteration に「dg が作った」記録がないか（統合の勧めと片付けの対象にならないことを知らせる条件）。
 * recorded は、書く前の Epic・Iteration の base_created の branch。この claim が作っていなくても、前の claim が作った記録は、
 * 人が base を none にした後も残るので、ブランチが前からあったことだけでは決められない
 */
export function leavesBaseUnrecorded(
  write: GroupBaseWrite | undefined,
  recorded: string | undefined,
): boolean {
  return write?.base !== undefined && !write.created && recorded !== write.base;
}
