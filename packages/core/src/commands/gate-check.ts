// 場面の検証（EX-6・EX-9）：Workflow の verify がその場面に割り当てた、config の verify のコマンドを回す。
// 何を回すかは model/verify.ts の resolveScene が決める（割り当てのない場面は何も回さずに通し、設定を読めなければ通さない）。
// コマンドは確認なしで実行する（config.yaml に書ける人の権限をシェルの許可と同等とみなす。ADR-033）。
// チケットの場面（push・review・ready・merge・release）は作業ブランチの worktree で回し、Iteration の場面（audit・publish）は
// base の先端の一時の worktree で回す。
// 通った結果は deguboard-local/checks/ に、回した場面と名前を添えて覚える（Git には入れない）。使い回し方は検証ごとに決まる
// （model/verify.ts の VerifyReuse）：commit は同じコミットと同じコマンドの結果を、場面が違っても回し直さない（push の前に通したものを
// 見直しの前に、ready で通したものをマージで使う）。tree は tree が同じなら、コミットも対象も違っても回し直さない（リリースの PR の
// 先端で通したものを、マージ後の base で使う）。never は毎回回す。
// 既定が commit なのは、base との差分でテストを選ぶコマンドは、同じ tree でも base が違えば回す中身が変わるため。
// 通らなかった結果は覚えない（確率で落ちる検証を、コミットを足さずに回し直せるように）。
// 結果のファイルは、1 件ずつ、ロックの中で読み直して差分だけを当てて書く（updateRecord）：同じ対象で並行に回る dg gate が、
// 互いの結果を消したり、捨てた結果を書き戻したりしないように。
// 流れの関所（dg checkpoint）は検証を回さず、覚えた結果があるかだけを見る（rememberedScene）。
// push の場面は、作業ブランチの worktree の HEAD（push の前のコミットも）を検証する。チケットのほかの場面は push 済みの先端を検証する。
// release の場面で見る先端は readReleaseTip が決め、dg gate release と release の関所（checkpoint.ts）が同じものを使う：
// 終わっていないチケットは取り込んだ作業ブランチの先端、done のチケット（リリースの PR がもうマージされた）は base の今の先端。
// 統合チケット（claim が worktree を作らない。TK-16）は、from の先端に一時の worktree を作って回し、終わったら消す
// （どこで回すかは model/promote.ts の checkRunsIn）。
// ready・merge のコマンドが検証を実際に回して通ったときは、その回を結果に載せ、呼び出し側がチケットに記録する
// （TK-18。書くのは advance.ts の passGate）

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { defaultWorktreePath, withTemporaryWorktree } from "../git/branch-worktree.js";
import { baseRef, fetchBase, localTip, reviewTip, trackedBaseTip } from "../git/facts.js";
import { withLock } from "../git/lock.js";
import { onBase } from "../git/repo.js";
import { runGit, runProcess } from "../git/run.js";
import { findBranchWorktree } from "../git/worktree.js";
import { toIsoDateTime } from "../model/common.js";
import { workHandlingOf } from "../model/promote.js";
import type { Iteration } from "../model/iteration.js";
import type { Ticket } from "../model/ticket.js";
import {
  resolveScene,
  reuseOf,
  sameCommand,
  VERIFY_TIMEOUT_MS,
  type IterationScene,
  type TicketScene,
  type VerifyCheck,
  type VerifyScene,
} from "../model/verify.js";
import { short } from "../short-sha.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { setupFailureIn } from "./claim-setup.js";
import type { CommandContext } from "./define.js";
import { baseOfTicket } from "./ticket-base.js";

/** 通らなかったときに detail に出す出力の末尾の行数 */
const TAIL_LINES = 30;

const CHECKS_DIR = "checks";

/** tree が同じなら使い回す結果の置き場所（対象をまたいで引くので 1 つ。チケットと Iteration の ID とぶつからない名前） */
const TREE_RESULTS = "by-tree";

/**
 * 覚えた結果の 1 件（通った回だけ）。引くのはコミット（sha）か tree と、コマンド。scene と name は回したときの場面と名前。
 * tree・scene・name は前の版が書いた結果にはない（コミットとコマンドが同じなら使う）
 */
export interface StoredResult {
  sha: string;
  tree?: string;
  command: string[];
  code: number;
  tail: string;
  at: string;
  scene?: string;
  name?: string;
  seconds?: number;
}

/** deguboard-local/checks/<対象の ID か by-tree>.json の中身：通った結果 */
interface CheckRecord {
  results: StoredResult[];
}

/** チケットの verify_runs の 1 件（TK-18）：実際に回して通った検証の場面・名前・コマンド・コミット・秒数・終わった時刻 */
export type VerifyRun = NonNullable<Ticket["verify_runs"]>[number];

export interface VerifyOutcome {
  ok: boolean;
  detail: string;
  /** 検証のコマンドをこの判定で回した（覚えた結果だけで決めていない）。回すと時間がかかるので、その間に動きうる事実を読み直す側が見る（t1152） */
  ran?: true;
  /** その場面に何も割り当てていないので、何も回さずに通した */
  unassigned?: true;
  /** 検証したコミット。回すものがない・コミットを読めなかったときはない */
  commit?: string;
  /** この判定で実際に回して通った検証（覚えた結果を使ったものと落ちたものは入らない）。ready・merge の入口がチケットに記録する */
  passedRuns: VerifyRun[];
}

/** 場面の検証の 1 つが、この判定でどうなったか */
export type VerifyStep =
  | { check: VerifyCheck; status: "reused"; from: Pick<StoredResult, "scene"> }
  | { check: VerifyCheck; status: "passed"; seconds: number }
  | { check: VerifyCheck; status: "failed"; code: number; tail: string }
  | { check: VerifyCheck; status: "error"; reason: string }
  | { check: VerifyCheck; status: "not_run" };

/** 検証する先：コミットと、その tree（読めなければない。tree で使い回す検証は、そのとき回し直す） */
export interface VerifyPoint {
  sha: string;
  tree?: string | undefined;
}

/** 覚えた結果：対象（チケットか Iteration）ごとのもの（own）と、tree で引くもの（byTree。対象をまたぐ） */
export interface Remembered {
  own: readonly StoredResult[];
  byTree: readonly StoredResult[];
}

/**
 * 検証の覚えた結果を引く。引き方は検証の使い回し方で決まる：tree は、同じ tree で同じコマンドが通った結果
 * （コミットも対象も問わない）。commit と never は、同じ対象の同じコミットで同じコマンドが通った結果
 * （場面と名前は問わない。名前が同じでもコマンドが違えば使わない）。
 * never の結果は回すときには使わない（planVerify）。覚えるのは、関所が「この先端で、最後に終わった回が通った」ことを見るため
 * （起動の前と、落ちた・回せなかった後に、前の結果をファイルから除く。runScene）
 */
export function rememberedOf(
  check: VerifyCheck,
  remembered: Remembered,
  at: VerifyPoint,
): StoredResult | undefined {
  const same = (r: StoredResult) => r.code === 0 && sameCommand(r.command, check.command);
  return reuseOf(check) === "tree"
    ? at.tree === undefined
      ? undefined
      : remembered.byTree.find((r) => r.tree === at.tree && same(r))
    : remembered.own.find((r) => r.sha === at.sha && same(r));
}

/** 場面の検証のうち、覚えた結果を使うものと回すものを分ける（dg gate が回すとき）。never の検証はいつも回す */
export function planVerify(
  checks: readonly VerifyCheck[],
  remembered: Remembered,
  at: VerifyPoint,
): Array<{ check: VerifyCheck; found: StoredResult | undefined }> {
  return checks.map((check) => ({
    check,
    found: reuseOf(check) === "never" ? undefined : rememberedOf(check, remembered, at),
  }));
}

/** 場面の検証のうち、その先端で通った結果を覚えていないもの（関所が見る。回さない） */
export function notRemembered(
  checks: readonly VerifyCheck[],
  remembered: Remembered,
  at: VerifyPoint,
): VerifyCheck[] {
  return checks.filter((check) => rememberedOf(check, remembered, at) === undefined);
}

/** コマンドを 1 回回した区間から、記録する秒数を出す（時計が戻っても負にしない） */
export function secondsOf(startedMs: number, finishedMs: number): number {
  return Math.max(0, Math.round((finishedMs - startedMs) / 1000));
}

/**
 * チケットの verify_runs に、実際に回して通った回（fresh）を入れる。名前ごとに最後の 1 回を持つので、同じ名前の前の記録は
 * 置き換え、ほかの名前の記録は残す（ready で通した fast と、マージで通した別の名前の両方が読める）。
 * 落ちた回と、覚えた結果を使った回は fresh に入らないので、前の記録を変えない
 */
export function mergedVerifyRuns(
  previous: readonly VerifyRun[] | undefined,
  fresh: readonly VerifyRun[],
): VerifyRun[] {
  const names = new Set(fresh.map((r) => r.name));
  return [...(previous ?? []).filter((r) => !names.has(r.name)), ...fresh];
}

/** detail に出す検証の呼び名：名前とコマンド */
const shown = (check: VerifyCheck) => `${check.name} (${check.command.join(" ")})`;

/** 検証の 1 つの結果を 1 句にする */
function stepText(step: VerifyStep): string {
  const name = shown(step.check);
  switch (step.status) {
    case "reused":
      return `${name} passed (reused the result remembered for this ${reuseOf(step.check) === "tree" ? "tree" : "commit"} and command${step.from.scene ? `, run at the ${step.from.scene} scene` : ""})`;
    case "passed":
      return `${name} passed in ${step.seconds} s`;
    case "failed":
      return `${name} failed (exit ${step.code})`;
    case "error":
      return `${name} could not be run (${step.reason})`;
    case "not_run":
      return `${name} was not run`;
  }
}

/**
 * 場面の検証の結果の文。どの場面で、どのコミットを、どの名前とコマンドで検証したかと、回したか覚えた結果を使ったかを言う。
 * 落ちたときは、落ちた検証の出力の末尾を添える。where は、回した場所の補足（一時の worktree）
 */
export function verifyDetail(
  scene: VerifyScene,
  sha: string,
  steps: readonly VerifyStep[],
  where = "",
): { ok: boolean; detail: string } {
  const ok = steps.every((s) => s.status === "reused" || s.status === "passed");
  const list = steps.map(stepText).join("; ");
  const failed = steps.find((s) => s.status === "failed");
  return {
    ok,
    detail: `The verification of the ${scene} scene ${ok ? "passed" : "did not pass"} on commit ${short(sha)}: ${list}${where}${failed?.status === "failed" ? `. End of output:\n${failed.tail}` : ""}`,
  };
}

function tailOf(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`.trimEnd().split("\n");
  return lines.slice(-TAIL_LINES).join("\n");
}

/** 書くときに残す、直近の通った結果の数（1 つのコミットに、場面ごとの検証の数だけ結果が付く） */
const KEEP_RESULTS = 12;
/** tree で引く結果は、対象をまたいで 1 つのファイルに置くので多めに残す */
const KEEP_TREE_RESULTS = 48;

const recordFile = (ctx: CommandContext, key: string) =>
  path.join(ctx.repo.localDir, CHECKS_DIR, `${key}.json`);

/** 結果のファイルの読み書きの間を守るロックの名前（deguboard-local/locks/。対象をまたいで 1 つ。持つのは読んで書く間だけ） */
const CHECKS_LOCK = "checks";

/** 覚えた結果から、コマンド command の結果を除く（never の検証の前の結果を捨てる）。除くものがなければ同じ配列を返す */
export function withoutCommand(
  results: readonly StoredResult[],
  command: readonly string[],
): readonly StoredResult[] {
  const kept = results.filter((r) => !sameCommand(r.command, command));
  return kept.length === results.length ? results : kept;
}

/**
 * 覚えた結果に、通った結果を 1 件足す。同じ先（by が sha なら同じコミット、tree なら同じ tree）の同じコマンドの前の結果は
 * 置き換える（並行の回が同じ結果を 2 つ足さない）。ほかの結果は残す
 */
export function withResult(
  results: readonly StoredResult[],
  result: StoredResult,
  by: "sha" | "tree",
): StoredResult[] {
  return [
    ...results.filter((r) => !(r[by] === result[by] && sameCommand(r.command, result.command))),
    result,
  ];
}

/**
 * 結果のファイル（key は対象の ID か by-tree）を、ロックの中で読み直し、change の差分だけを当てて書く。
 * 始めに読んだ写しを書き戻さない：回している間にほかの dg gate が足した結果を消さず、除いた結果を復活させない。
 * change が同じ配列を返せば書かない
 */
async function updateRecord(
  ctx: CommandContext,
  key: string,
  keep: number,
  change: (results: readonly StoredResult[]) => readonly StoredResult[],
): Promise<void> {
  const file = recordFile(ctx, key);
  await mkdir(path.join(ctx.repo.localDir, "locks"), { recursive: true });
  await withLock(ctx.repo.localDir, CHECKS_LOCK, async () => {
    const before = (await readRecord(file)).results;
    const after = change(before);
    if (after === before) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify({ results: after.slice(-keep) }, null, 2)}\n`);
  });
}

/** コミットの tree。読めなければ undefined（tree で使い回す検証は、覚えた結果を使わずに回す） */
async function treeOf(ctx: CommandContext, sha: string): Promise<string | undefined> {
  const out = await runGit(
    ctx.repo.topLevel,
    ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`],
    {
      allowFailure: true,
    },
  );
  return out.code === 0 ? out.stdout.trim() : undefined;
}

/** 対象（key はチケットか Iteration の ID）の覚えた結果と、tree で引く結果を読む */
async function readRemembered(ctx: CommandContext, key: string): Promise<Remembered> {
  return {
    own: (await readRecord(recordFile(ctx, key))).results,
    byTree: (await readRecord(recordFile(ctx, TREE_RESULTS))).results,
  };
}

async function readRecord(file: string): Promise<CheckRecord> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<CheckRecord>;
    return { results: Array.isArray(parsed.results) ? parsed.results : [] };
  } catch {
    // 読めないファイルは結果なしとして、回し直す
    return { results: [] };
  }
}

/** 作業ブランチの最新のコミット（リモートがあればリモートの先端、なければローカルの先端）。読めなければ undefined */
export async function latestCommit(
  ctx: CommandContext,
  branch: string,
): Promise<string | undefined> {
  const ref = ctx.repo.codeRemote
    ? `refs/remotes/${ctx.repo.codeRemote}/${branch}`
    : `refs/heads/${branch}`;
  const out = await runGit(ctx.repo.topLevel, ["rev-parse", "--verify", "--quiet", ref], {
    allowFailure: true,
  });
  return out.code === 0 ? out.stdout.trim() : undefined;
}

/** release の場面で見る先端を決める事実（releaseTipOf に渡す。読むのは readReleaseTip） */
export interface ReleaseTipFacts {
  /** チケットが done か（リリースの PR がもうマージされた） */
  done: boolean;
  /** 統合チケットか */
  promote: boolean;
  /** 見るブランチ：done のチケットは base、ほかは作業ブランチ（なければ undefined） */
  branch: string | undefined;
  /** コードのリモートがあるか */
  remote: boolean;
  /** branch をリモートから取り込んだ結果。missing はリモートに届いたがブランチがない、failed は取り込めなかった理由 */
  fetch: "ok" | "missing" | { failed: string };
  /** 取り込んだ後の追跡 ref の先端（リモートがない・ref がないときは undefined） */
  tracked: string | undefined;
  /** 手元のブランチの先端（なければ undefined） */
  local: string | undefined;
}

/** release の場面で見る先端：コミットと、そのブランチ（on は作業ブランチか base か）。決められなければ理由 */
export type ReleaseTip = { sha: string; branch: string; on: "work" | "base" } | { reason: string };

/**
 * release の場面で見る先端を、事実から決める（読まない関数）。dg gate release と release の関所が同じ先端を見るよう、ここにだけ置く。
 * 終わっていないチケットは作業ブランチ、done のチケットは base（マージ後の先端。リリースの PR が関所より先にマージされても、
 * dg gate release <そのチケット> で確かめられる）。
 * リモートがあれば、取り込んだ追跡 ref の先端だけを今の先端とする：取り込めなかったとき（リモートに届かない・時間切れ）は、
 * 手元の古い追跡 ref を今の先端とみなさずに理由を返す（audit の場面の base と同じ扱い）。リモートにないとわかったブランチは、
 * 統合チケットの from だけ手元の先端を見る（claim が起点を読む順と同じ）。残った追跡 ref は古い名残なので見ない
 */
export function releaseTipOf(facts: ReleaseTipFacts): ReleaseTip {
  const { branch } = facts;
  const on = facts.done ? "base" : "work";
  if (branch === undefined) return { reason: "The ticket has no work branch" };
  const found = (sha: string | undefined): ReleaseTip =>
    sha === undefined
      ? {
          reason: `Cannot read the latest commit of ${on === "base" ? "base branch" : "branch"} ${branch}`,
        }
      : { sha, branch, on };
  if (!facts.remote) return found(facts.local);
  if (facts.fetch === "ok") return found(facts.tracked);
  if (facts.fetch === "missing") {
    if (on === "work" && facts.promote) return found(facts.local);
    return {
      reason:
        on === "base"
          ? `Base branch ${branch} is not on the remote`
          : `Work branch ${branch} is not on the remote (push it first)`,
    };
  }
  return {
    reason: `Cannot fetch ${branch}, so its current tip is unknown (${facts.fetch.failed})`,
  };
}

/** release の場面で見る先端を読む：見るブランチをリモートから取り込み（リモートがあれば）、releaseTipOf で決める */
export async function readReleaseTip(
  ctx: CommandContext,
  ticket: Pick<Ticket, "status" | "branch" | "base" | "promote">,
): Promise<ReleaseTip> {
  const done = ticket.status === "done";
  const branch = done ? baseOfTicket(ctx, ticket) : ticket.branch;
  const remote = Boolean(ctx.repo.codeRemote);
  let fetch: ReleaseTipFacts["fetch"] = "ok";
  let tracked: string | undefined;
  let local: string | undefined;
  if (branch !== undefined) {
    const repo = onBase(ctx.repo, branch);
    try {
      const failed = await fetchBase(repo);
      if (failed) fetch = failed.missing ? "missing" : { failed: failed.reason };
    } catch (error) {
      // git が見つからない・時間切れ。取り込めていないので、今の先端はわからない
      fetch = { failed: error instanceof Error ? error.message : String(error) };
    }
    tracked = remote ? await trackedBaseTip(repo) : undefined;
    local = await localTip(ctx.repo, branch);
  }
  return releaseTipOf({
    done,
    promote: ticket.promote !== undefined,
    branch,
    remote,
    fetch,
    tracked,
    local,
  });
}

async function hasUncommittedChanges(dir: string): Promise<boolean> {
  return (await runGit(dir, ["status", "--porcelain"])).stdout.trim() !== "";
}

/**
 * チケットの場面の検証を判定する。回すものは resolveScene が決める：割り当てのない場面は何も回さずに通し（unassigned）、config.yaml か
 * workflow.yaml を読めない・Workflow が config にない名前を指すときは、何も回さずに通さない。
 * push の場面は、作業ブランチの worktree の HEAD を、未コミットの変更がないことを確かめて検証する（push の前でもよい）。
 * ほかの場面は、作業ブランチの最新のコミット（リモートの先端）を checkout した、未コミットの変更のない worktree で回す
 * （review の場面は先に作業ブランチを取り込む。ready・merge は品質ゲートがほかの事実を読むときに取り込む）。
 * release の場面は readReleaseTip の先端を検証する：done のチケットは、base の今の先端を一時の worktree で回す。
 * 場面に 2 つ以上の検証があれば書いた順に回し、落ちたところで止める（後の検証は回さない）。
 * 統合チケット（作業ブランチの worktree がない）は、どの場面も from の先端に一時の worktree を作って回し、終わったら消す
 */
export async function judgeVerify(
  ctx: CommandContext,
  ticket: Ticket,
  scene: TicketScene,
): Promise<VerifyOutcome> {
  const resolution = resolveScene(ctx.store.verifySettings(), scene);
  if (resolution.kind === "blocked")
    return { ok: false, detail: resolution.detail, passedRuns: [] };
  if (resolution.kind === "unassigned")
    return { ok: true, detail: resolution.detail, unassigned: true, passedRuns: [] };
  const what = `the verification of the ${scene} scene`;
  // release の場面の先端（done のチケットは base の先端。作業ブランチがなくても見られる）
  const releaseTip = scene === "release" ? await readReleaseTip(ctx, ticket) : undefined;
  if (releaseTip && "reason" in releaseTip)
    return unmet(`The verification of the release scene cannot be run: ${releaseTip.reason}`);
  const branch = releaseTip?.branch ?? ticket.branch;
  if (!branch) return unmet(`There is no work branch, so ${what} cannot be run`);
  const local = scene === "push";
  // 手元の HEAD でなく、取り込んだ先端を見る場面（ready・merge は品質ゲートが先に取り込んでいる）
  const fetches = scene === "push" || scene === "review";
  let dir: string | undefined;
  let sha: string | undefined;
  const onBaseTip = releaseTip?.on === "base";
  // 統合チケットは claim が worktree を作らないので、from の先端の一時の worktree で回す（どこで回すかは model/promote.ts の checkRunsIn）。
  // done のチケットの release の場面は、base の先端を見るので、同じに一時の worktree で回す
  const temporary = onBaseTip || workHandlingOf(ticket).checkRunsIn === "temporary_worktree";
  if (releaseTip) sha = releaseTip.sha;
  else if (temporary) {
    // 取り込む場面は、取り込んだリモートの先端を、リモートにない from は手元の先端を検証する（claim が起点を読む順と同じ）
    sha = fetches
      ? ((await reviewTip(ctx.repo, branch, { fetch: true }))?.sha ??
        (await localTip(ctx.repo, branch)))
      : await latestCommit(ctx, branch);
    if (!sha) return unmet(`Cannot read the latest commit of branch ${branch}`);
  } else if (local) {
    dir = (await findBranchWorktree(ctx.repo, branch)) ?? undefined;
    if (!dir)
      return unmet(
        `Work branch ${branch} has no worktree, so ${what} cannot be run (claim creates the worktree)`,
      );
    if (await hasUncommittedChanges(dir))
      return unmet(`Worktree ${dir} has uncommitted changes, so ${what} is not run (commit first)`);
    sha = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
  } else {
    // ほかの clone が push した先端も見る
    if (fetches) await reviewTip(ctx.repo, branch, { fetch: true }).catch(() => undefined);
    sha = await latestCommit(ctx, branch);
    if (!sha) return unmet(`Cannot read the latest commit of work branch ${branch}`);
  }
  const commit = sha;
  return runScene(ctx, {
    scene,
    key: ticket.id,
    commit,
    checks: resolution.checks,
    place: temporary
      ? {
          kind: "temporary",
          of: `commit ${short(commit)} of ${branch}`,
          note: ` (ran in a temporary worktree at the tip of ${branch}, which dg removed afterwards: ${onBaseTip ? `${ticket.id} is done, so the release scene looks at the tip of its base` : "a promote ticket has no worktree"})`,
        }
      : {
          kind: "worktree",
          // 作業ブランチの worktree が検証するコミットにあって、未コミットの変更がないことを確かめて、その場所を返す
          find: async () => {
            dir ??= (await findBranchWorktree(ctx.repo, branch)) ?? undefined;
            if (!dir)
              return {
                reason: `Work branch ${branch} has no worktree and no remembered result for commit ${short(commit)}, so ${what} cannot be run (claim creates the worktree. dg pr merge deletes the worktree after the verification passes, so do not delete it earlier)`,
              };
            const head = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
            if (head !== commit)
              return {
                reason: `The worktree HEAD (${short(head)}) is not the latest commit of the work branch (${short(commit)}), so ${what} is not run. Align them with push or pull first`,
              };
            if (await hasUncommittedChanges(dir))
              return {
                reason: `Worktree ${dir} has uncommitted changes, so ${what} is not run (commit and push first)`,
              };
            return { dir };
          },
        },
  });
}

const unmet = (detail: string, extra: Partial<VerifyOutcome> = {}): VerifyOutcome => ({
  ok: false,
  detail,
  passedRuns: [],
  ...extra,
});

/**
 * Iteration の場面（audit・publish）で見る base のブランチを決める（読まない関数）。recorded は Iteration の base、created は dg が作った
 * base のブランチ（base_created）、fallback は config の git.base_branch。state は recorded のブランチの今：
 * missing はない（リモートか手元に）、merged は fallback にない自分のコミットを持たない。
 * audit は Iteration の作業が入るブランチを見る：Iteration の base があればそれ（dg が作ったものも）。ただし、もうないブランチと、
 * dg が作って fallback に入れ終えたブランチは見ず、fallback を見る（古い先端を検証しない）。
 * publish はリリースが入るブランチを見る：人が用意した base があればそれ、なければ fallback
 * （dg が作った base は、リリースの前に fallback へ統合する）
 */
export function sceneBaseOf(input: {
  scene: IterationScene;
  recorded: string | undefined;
  created: string | undefined;
  fallback: string;
  state: "missing" | "merged" | "ahead";
}): string {
  const { scene, recorded, created, fallback, state } = input;
  if (recorded === undefined || recorded === fallback || state === "missing") return fallback;
  const dgCreated = recorded === created;
  if (scene === "publish") return dgCreated ? fallback : recorded;
  return dgCreated && state === "merged" ? fallback : recorded;
}

/** Iteration の場面で検証する先：base のブランチ名とその先端。読めなければ理由 */
export type SceneBase = { branch: string; sha: string } | { reason: string };

/**
 * Iteration の場面で検証する先（base のブランチと、取り込んだ今の先端）を読む。ブランチは sceneBaseOf が決める。
 * リモートがあれば取り込んでから読む：手元の古い追跡 ref を検証して、base が進んでいても通ったと答えないため
 */
export async function readSceneBase(
  ctx: CommandContext,
  iteration: Pick<Iteration, "base" | "base_created">,
  scene: IterationScene,
): Promise<SceneBase> {
  const fallback = ctx.config.git.base_branch;
  const tipOf = async (branch: string): Promise<SceneBase> => {
    const repo = onBase(ctx.repo, branch);
    const failed = await fetchBase(repo);
    if (failed) return { reason: failed.reason };
    const ref = await baseRef(repo);
    if (!ref) return { reason: `base branch ${branch} is not found` };
    return { branch, sha: (await runGit(ctx.repo.topLevel, ["rev-parse", ref])).stdout.trim() };
  };
  const main = await tipOf(fallback);
  const recorded = iteration.base;
  if ("reason" in main || recorded === undefined || recorded === fallback) return main;
  const repo = onBase(ctx.repo, recorded);
  const failed = await fetchBase(repo);
  // リモートに届かないときは、ブランチがあるかを知れないので決めない（ないとわかったときだけ fallback を見る）
  if (failed && !failed.missing) return { reason: failed.reason };
  const ref = failed ? undefined : await baseRef(repo);
  let state: "missing" | "merged" | "ahead" = "missing";
  if (ref) {
    const own = await runGit(ctx.repo.topLevel, ["rev-list", "--count", `${main.sha}..${ref}`], {
      allowFailure: true,
    });
    if (own.code !== 0) return { reason: `Cannot compare ${recorded} with ${fallback}` };
    state = own.stdout.trim() === "0" ? "merged" : "ahead";
  }
  const branch = sceneBaseOf({
    scene,
    recorded,
    created: iteration.base_created?.branch,
    fallback,
    state,
  });
  return branch === fallback ? main : tipOf(branch);
}

/** Iteration の場面の判定の結果。base は検証した base のブランチ（読めなかった・回すものがないときはない） */
export type IterationVerifyOutcome = VerifyOutcome & { base?: string };

/**
 * Iteration の場面（audit・publish）の検証を判定する。base の今の先端（readSceneBase）を HEAD を外して checkout した一時の worktree を
 * 作り、config の worktree.setup を回してから検証を回して、終わったら消す（統合チケットと同じ回し方）。
 * 結果は Iteration の ID で覚える（tree で使い回す検証は、チケットの場面の結果も使う）
 */
export async function judgeIterationVerify(
  ctx: CommandContext,
  iteration: Pick<Iteration, "id" | "base" | "base_created">,
  scene: IterationScene,
): Promise<IterationVerifyOutcome> {
  const resolution = resolveScene(ctx.store.verifySettings(), scene);
  if (resolution.kind === "blocked")
    return { ok: false, detail: resolution.detail, passedRuns: [] };
  if (resolution.kind === "unassigned")
    return { ok: true, detail: resolution.detail, unassigned: true, passedRuns: [] };
  const base = await readSceneBase(ctx, iteration, scene);
  if ("reason" in base)
    return unmet(
      `Cannot read the tip of the base branch, so the verification of the ${scene} scene cannot be run: ${base.reason}`,
    );
  const outcome = await runScene(ctx, {
    scene,
    key: iteration.id,
    commit: base.sha,
    checks: resolution.checks,
    place: {
      kind: "temporary",
      of: `commit ${short(base.sha)} of ${base.branch}`,
      note: ` (ran in a temporary worktree at the tip of ${base.branch}, which dg removed afterwards)`,
    },
  });
  return { ...outcome, base: base.branch };
}

/** 関所が見た、場面の検証の覚えた結果 */
export type RememberedScene =
  | { kind: "unassigned" }
  | { kind: "blocked"; detail: string }
  | { kind: "assigned"; missing: VerifyCheck[] };

/**
 * 場面の検証が、コミット commit で通ったと覚えているかを見る（回さない。流れの関所が使う）。key は結果を覚えた対象の ID
 * （チケットか Iteration）。割り当てのない場面は見るものがなく（unassigned）、設定を読めなければ決められない（blocked）
 */
export async function rememberedScene(
  ctx: CommandContext,
  scene: VerifyScene,
  key: string,
  commit: string,
): Promise<RememberedScene> {
  const resolution = resolveScene(ctx.store.verifySettings(), scene);
  if (resolution.kind === "unassigned") return { kind: "unassigned" };
  if (resolution.kind === "blocked") return { kind: "blocked", detail: resolution.detail };
  return {
    kind: "assigned",
    missing: notRemembered(resolution.checks, await readRemembered(ctx, key), {
      sha: commit,
      tree: await treeOf(ctx, commit),
    }),
  };
}

interface SceneRun {
  scene: VerifyScene;
  /** 結果を覚える対象の ID（チケットか Iteration） */
  key: string;
  commit: string;
  checks: readonly VerifyCheck[];
  /**
   * どこで回すか。worktree は作業ブランチの worktree（find が、回してよい状態かを確かめて場所を返す。回すものがあるときだけ呼ぶ）。
   * temporary はコミットの一時の worktree（of は失敗の文に出す呼び名、note は回したときに detail に足す補足）
   */
  place:
    | { kind: "worktree"; find: () => Promise<{ dir: string } | { reason: string }> }
    | { kind: "temporary"; of: string; note: string };
}

/**
 * 場面の検証を、コミットに対して判定する：覚えた結果を使うものと回すものを分け（planVerify）、回すものを書いた順に回して、
 * 落ちた・回せなかったところで止め、通った結果を覚える。チケットの場面と Iteration の場面が同じ回し方を使う
 */
async function runScene(ctx: CommandContext, run: SceneRun): Promise<VerifyOutcome> {
  const { scene, key, commit, place } = run;
  const what = `the verification of the ${scene} scene`;
  const tree = await treeOf(ctx, commit);
  const remembered = await readRemembered(ctx, key);
  const steps: Array<VerifyStep | { check: VerifyCheck; status: "pending" }> = planVerify(
    run.checks,
    remembered,
    { sha: commit, tree },
  ).map(({ check, found }) =>
    found ? { check, status: "reused", from: found } : { check, status: "pending" },
  );
  const passedRuns: VerifyRun[] = [];
  // never の検証の覚えた結果を、ファイルから除く
  const forget = (check: VerifyCheck) =>
    updateRecord(ctx, key, KEEP_RESULTS, (results) => withoutCommand(results, check.command));
  const settled = () =>
    steps.map((s): VerifyStep => (s.status === "pending" ? { ...s, status: "not_run" } : s));
  let ran = false;
  if (steps.some((s) => s.status === "pending")) {
    let dir: string | undefined;
    if (place.kind === "worktree") {
      const found = await place.find();
      if ("reason" in found) return unmet(found.reason, { commit });
      dir = found.dir;
    }
    // 書いた順に回し、落ちた・回せなかったところで止める。測るのはコマンドの区間だけ（一時の worktree の用意と worktree.setup は
    // 入れない）。時計は ctx.now（記録の時刻と同じ時計）
    const runPending = async (cwd: string): Promise<void> => {
      for (const [i, step] of steps.entries()) {
        if (step.status !== "pending") continue;
        const { check } = step;
        const [program, ...args] = check.command;
        ran = true;
        const never = reuseOf(check) === "never";
        // never の検証は、起動の前に前の結果をファイルから除く：落ちた後にも、回している途中で dg が止められた後にも、
        // 古い「通った」が関所に見えないように
        if (never) await forget(check);
        const startedMs = ctx.now().getTime();
        let out: Awaited<ReturnType<typeof runProcess>>;
        try {
          out = await runProcess(cwd, program!, args, {
            allowFailure: true,
            timeoutMs: VERIFY_TIMEOUT_MS,
          });
        } catch (error) {
          // コマンドが見つからない・時間内に終わらない。回し直せば変わりうるので覚えない
          steps[i] = {
            check,
            status: "error",
            reason: error instanceof Error ? error.message : String(error),
          };
          if (never) await forget(check);
          return;
        }
        const finishedMs = ctx.now().getTime();
        if (out.code !== 0) {
          steps[i] = {
            check,
            status: "failed",
            code: out.code,
            tail: tailOf(out.stdout, out.stderr),
          };
          // 回している間に並行の回が足した「通った」も除く：関所が見るのは、最後に終わった回の結果
          if (never) await forget(check);
          return;
        }
        const seconds = secondsOf(startedMs, finishedMs);
        const at = toIsoDateTime(new Date(finishedMs));
        steps[i] = { check, status: "passed", seconds };
        const result: StoredResult = {
          sha: commit,
          ...(tree === undefined ? {} : { tree }),
          command: check.command,
          code: 0,
          tail: tailOf(out.stdout, out.stderr),
          at,
          scene,
          name: check.name,
          seconds,
        };
        // 通るたびに書く（後の検証が落ちても、dg が止められても、通った結果は残る）。tree で引く結果は対象をまたぐファイルに置く
        if (reuseOf(check) === "tree")
          await updateRecord(ctx, TREE_RESULTS, KEEP_TREE_RESULTS, (results) =>
            withResult(results, result, "tree"),
          );
        else
          await updateRecord(ctx, key, KEEP_RESULTS, (results) =>
            withResult(results, result, "sha"),
          );
        passedRuns.push({ scene, name: check.name, command: check.command, commit, seconds, at });
      }
    };
    let failure: string | undefined;
    try {
      if (dir) await runPending(dir);
      else {
        // claim の worktree と同じ準備（worktree.setup）をしてから回す。準備が止まったら検証は回さず、覚えない
        const stopped = await withTemporaryWorktree(
          ctx.repo,
          {
            sha: commit,
            // worktree.root そのもの（ブランチ名をつながない）
            root: defaultWorktreePath(ctx.repo, ctx.config.worktree.root, ""),
            prefix: `.dg-check-${key}-`,
          },
          async (tmp) => (await setupFailureIn(ctx, tmp)) ?? (await runPending(tmp)),
        );
        if (typeof stopped === "string") failure = stopped;
      }
    } catch (error) {
      // 一時の worktree を作れない
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== undefined)
      return unmet(
        `Cannot run ${what} in a temporary worktree at ${place.kind === "temporary" ? place.of : `commit ${short(commit)}`}: ${failure}`,
        { ran: true, commit, passedRuns },
      );
  }
  // 一時の worktree で回したときは、どこで回したかを添える（作業ブランチの worktree がないのに検証が回る理由）
  const where = place.kind === "temporary" && ran ? place.note : "";
  return {
    ...verifyDetail(scene, commit, settled(), where),
    ...(ran ? { ran: true as const } : {}),
    commit,
    passedRuns,
  };
}
