// 品質ゲートの検証の条件（verify。EX-6）：場面（見直しの前・ready・マージ）に割り当てたコマンドを、作業ブランチの worktree で回す。
// 場面で回すものは model/verify.ts の resolveSceneVerify が決める（Workflow の verify が指す config の verify の名前か、
// 前からの actions.* の形）。ここはその形（SceneVerify）だけを見る。下の「全体の検査（actions.test）」「軽い検査」「見直しの前の検査」は
// actions.* の形の呼び名で、verify の形の場面は、その場面のコマンドが「全体の検査」に当たる（軽い検査と見直しの前の検査はない）。
// コマンドは確認なしで実行する（config.yaml に書ける人の権限をシェルの許可と同等とみなす。ADR-033）。
// 通った結果はコミットとコマンドごとに deguboard-local/checks/ に置き、同じコミットの ready の後の merge で回し直さない。Git には入れない。
// 通らなかった結果は覚えない（確率で落ちる検査を、コミットを足さずに回し直せるように）
// 最後に全体の検査（actions.test）が通ったコミットも別に覚える（full）。その後の差分が actions.light_paths に入るだけなら、
// 軽い検査（actions.light_test）を回す（t632・t741）。軽い検査が通っても full は消さない。
// 全体を回し直すのは、コードを変えた・祖先でない（rebase・force push）・merge を含む（main の取り込み）・コマンドを変えた、のとき（t741）
// dg gate --only verify は、作業ブランチの worktree の HEAD（push の前のコミットも）を検査する（t741）。見直しの前と手直しの後に回すので、
// 軽い検査で済まないときは、全体の代わりに見直しの前の検査（actions.pre_review_test）を回す。未設定なら全体。見直しの前の検査が通っても
// full は動かさず、ready・merge の検査はその結果を使わない（全体の検査は ready の前の 1 回で足りる。選び方は planCheck。t1154）
// 統合チケット（claim が worktree を作らない。TK-16）は、from の先端に一時の worktree を作って回し、終わったら消す（どこで回すかは model/promote.ts の checkRunsIn）
// ready・merge の品質ゲートが全体の検査を実際に回して通ったときは、かかった秒数を結果に載せ、呼び出し側がチケットに記録する
// （TK-18。記録するかは fullCheckToRecord、書くのは advance.ts の passGate）

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { defaultWorktreePath, withTemporaryWorktree } from "../git/branch-worktree.js";
import { baseRefName, localTip, reviewTip } from "../git/facts.js";
import { runGit, runProcess } from "../git/run.js";
import { findBranchWorktree } from "../git/worktree.js";
import { toIsoDateTime } from "../model/common.js";
import { ACTIONS_TEST_TIMEOUT_MS, type Config } from "../model/config.js";
import { workHandlingOf } from "../model/promote.js";
import {
  resolveSceneVerify,
  type SceneResolution,
  type SceneVerify,
  type VerifyScene,
} from "../model/verify.js";
import type { Ticket } from "../model/ticket.js";
import { short } from "../short-sha.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { setupFailureIn } from "./claim-setup.js";
import type { CommandContext } from "./define.js";
import { repoOfTicket } from "./ticket-base.js";

/** 通らなかったときに detail に出す出力の末尾の行数 */
const TAIL_LINES = 30;

const CHECKS_DIR = "checks";

interface StoredCheck {
  sha: string;
  command: string[];
  code: number;
  tail: string;
  at: string;
}

/** 最後に全体の検査（actions.test）が通ったコミットと、そのときのコマンド（t741） */
export interface FullCheck {
  sha: string;
  command: string[];
}

/** deguboard-local/checks/<チケット ID>.json の中身。results は通った結果（コミットとコマンドごと）、full は最後に全体の検査が通ったコミット */
interface CheckRecord {
  results: StoredCheck[];
  full?: FullCheck;
}

export interface CheckOutcome {
  ok: boolean;
  detail: string;
  /** 検査のコマンドをこの判定で回した（覚えた結果を使っていない）。回すと時間がかかるので、その間に動きうる事実を読み直す側が見る（t1152） */
  ran?: true;
  /** チケットに記録する、全体の検査が通ったこの 1 回（fullCheckToRecord が記録すると決めたときだけ） */
  fullCheck?: FullCheckRecord;
}

/** チケットの full_check（TK-18）：全体の検査が通った 1 回の秒数・コミット・終わった時刻 */
export type FullCheckRecord = NonNullable<Ticket["full_check"]>;

/** 検査を 1 回判定した事実（fullCheckToRecord が読む） */
export interface CheckRunFacts {
  /** 検査を回す場面。gate は ready・merge の品質ゲート、pre_review は dg gate --only verify */
  purpose: CheckPurpose;
  /** 回すと決めた検査 */
  kind: PlannedCheck["kind"];
  /** 検査したコミット */
  sha: string;
  /** コマンドを実際に回した区間と終了コード。覚えた結果を使った回は undefined */
  ran: { startedMs: number; finishedMs: number; code: number } | undefined;
}

/**
 * 検査の 1 回をチケットに記録するかを決め、記録する値を返す（TK-18）。記録するのは、ready・merge の品質ゲートが全体の検査
 * （actions.test）を実際に回して通った回だけ。
 * 全体の検査だけにするのは、Iteration をまたいで同じものを比べるため：軽い検査（actions.light_test）と見直しの前の検査
 * （actions.pre_review_test）は、差分のファイルで回す中身が変わるので、秒数が変わっても検査が重くなったのかを言えない。
 * dg gate --only verify（pre_review）は、見直しの前の検査が未設定で全体を回したときも記録しない（見直しの前と手直しの後に
 * 何度も回す場面で、dg gate はチケットを書かない）。
 * 覚えた結果を使った回は測っていない。落ちた回は途中で止まるので、通った回と比べられない。どちらも前の記録を残す。
 * 測れないものは値に入ったままになる：マシンの違いと、並べて回したほかの検査の負荷（読む側が commit と at から見分ける）
 */
export function fullCheckToRecord(facts: CheckRunFacts): FullCheckRecord | undefined {
  if (facts.purpose !== "gate" || facts.kind !== "full") return undefined;
  if (!facts.ran || facts.ran.code !== 0) return undefined;
  return {
    // 時計が戻っても負にしない
    seconds: Math.max(0, Math.round((facts.ran.finishedMs - facts.ran.startedMs) / 1000)),
    commit: facts.sha,
    at: toIsoDateTime(new Date(facts.ran.finishedMs)),
  };
}

const sameCommand = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) === JSON.stringify(b);

function tailOf(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`.trimEnd().split("\n");
  return lines.slice(-TAIL_LINES).join("\n");
}

/** 書くときに残す、直近の通った結果の数。全体の検査の基準のコミットの結果は、これより古くても残す */
const KEEP_RESULTS = 5;

async function readRecord(file: string): Promise<CheckRecord> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<CheckRecord>;
    const record: CheckRecord = { results: Array.isArray(parsed.results) ? parsed.results : [] };
    if (parsed.full) record.full = parsed.full;
    return record;
  } catch {
    // 読めない・旧形式（1 チケット 1 件のオブジェクト）は results が空になり、初回の検査だけ回し直す（t741）
    return { results: [] };
  }
}

/** 書くときに残す結果：直近 KEEP_RESULTS 件と、全体の検査の基準のコミットの結果（古い結果は捨てる） */
function prunedResults(record: CheckRecord): StoredCheck[] {
  const total = record.results.length;
  const full = record.full?.sha;
  return record.results.filter((r, i) => i >= total - KEEP_RESULTS || r.sha === full);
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

/**
 * glob を正規表現にする。* と ? は / をまたがず、** は階層をまたぐ（`docs/**` は docs の下のすべて、`**\/*.md` はどの階層の md も）。
 * ほかの文字はそのまま比べる（括弧や ! の記法は持たない。対象のパスを足すだけで足りるため）
 */
function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/** ファイル（リポジトリの最上位からの相対パス）が glob のどれかに入るか */
export function matchesAnyGlob(file: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(file));
}

/** 回す検査。light は軽い検査（actions.light_test）か。why は選んだ理由（軽い検査を設定していないときは空） */
export interface CheckChoice {
  command: string[];
  light: boolean;
  why: string;
}

/**
 * base との差分のファイルから回す検査を選ぶ（前回の全体の検査がないとき）。軽い検査とその対象のパスがどちらも設定してあり、
 * 差分のファイルが 1 つ以上あってすべて対象のパスに入るときだけ軽い検査。差分を読めない・空のときは actions.test
 */
export function chooseCheck(
  actions: Pick<Config["actions"], "test" | "light_test" | "light_paths">,
  files: readonly string[] | undefined,
): CheckChoice {
  const full = (why: string): CheckChoice => ({ command: actions.test, light: false, why });
  if (actions.light_test.length === 0 || actions.light_paths.length === 0) return full("");
  if (!files) return full("Ran actions.test because the files changed from base could not be read");
  if (files.length === 0)
    return full("Ran actions.test because there are no files changed from base");
  const outside = files.filter((f) => !matchesAnyGlob(f, actions.light_paths));
  if (outside.length > 0) {
    const shown = outside.slice(0, 3).join(", ") + (outside.length > 3 ? " and others" : "");
    return full(
      `Ran actions.test because the diff has files outside actions.light_paths (${shown}; ${outside.length} files)`,
    );
  }
  return {
    command: actions.light_test,
    light: true,
    why: `Ran the light check because all ${files.length} changed files are in actions.light_paths`,
  };
}

/** 前回の全体の検査のコミットから今のコミットまでの変化（Git の事実） */
export interface ChangesSince {
  /** 前回のコミットが今のコミットの祖先か（rebase・force push で false） */
  ancestor: boolean;
  /** 前回から今までに merge のコミットがあるか（main を取り込んだ） */
  merged: boolean;
  /** 前回から今までに変わったファイル。読めなければ undefined */
  files: readonly string[] | undefined;
}

/**
 * 前回の全体の検査（full）からの変化で回す検査を選ぶ（t741）。軽い検査は、コマンドが変わらず、祖先のまま merge がなく、
 * 前回から今までの差分のファイルがすべて actions.light_paths に入るときだけ。ほかは全体（actions.test）を回す
 */
export function chooseCheckSince(
  actions: Pick<Config["actions"], "test" | "light_test" | "light_paths">,
  full: FullCheck,
  since: ChangesSince,
): CheckChoice {
  const at = short(full.sha);
  const whole = (why: string): CheckChoice => ({ command: actions.test, light: false, why });
  if (!sameCommand(full.command, actions.test))
    return whole(
      `Ran actions.test because actions.test changed since commit ${at}, the last commit whose actions.test passed`,
    );
  if (!since.ancestor)
    return whole(
      `Ran actions.test because commit ${at}, the last commit whose actions.test passed, is not an ancestor of the latest commit (rebased or force-pushed)`,
    );
  if (since.merged)
    return whole(
      `Ran actions.test because a merge commit came after commit ${at}, the last commit whose actions.test passed (for example, main was merged in)`,
    );
  if (!since.files)
    return whole(`Ran actions.test because the files changed since commit ${at} could not be read`);
  if (since.files.length === 0)
    return whole(
      `Ran actions.test because there are no files changed since commit ${at}, the last commit whose actions.test passed`,
    );
  const outside = since.files.filter((f) => !matchesAnyGlob(f, actions.light_paths));
  if (outside.length > 0) {
    const shown = outside.slice(0, 3).join(", ") + (outside.length > 3 ? " and others" : "");
    return whole(
      `Ran actions.test because the changes since commit ${at} include files outside actions.light_paths (${shown}; ${outside.length} files)`,
    );
  }
  return {
    command: actions.light_test,
    light: true,
    why: `Ran the light check because all ${since.files.length} changed files since commit ${at}, the last commit whose actions.test passed, are in actions.light_paths`,
  };
}

/** 検査を回す場面。pre_review は dg gate --only verify（見直しの前と手直しの後）、gate は ready・merge の品質ゲート */
export type CheckPurpose = "pre_review" | "gate";

/** 回すと決めた検査。kind は全体（actions.test）・軽い検査（actions.light_test）・見直しの前の検査（actions.pre_review_test） */
export interface PlannedCheck {
  command: string[];
  kind: "full" | "light" | "pre_review";
  why: string;
}

/**
 * 場面に合わせて回す検査を決める（t1154）。choice は差分から選んだ検査（chooseCheck・chooseCheckSince）。
 * 軽い検査はどの場面でもそのまま。全体になったときは、見直しの前（dg gate --only verify）で actions.pre_review_test が設定してあれば
 * それに替える。替えないのは、未設定のとき、actions.test と同じコマンドのとき（全体の検査そのもの）、このコミットで全体の検査が
 * すでに通っているとき（passedFull。覚えた結果を使えるので回さない）。ready・merge（gate）はいつも choice のまま
 */
export function planCheck(
  actions: Pick<Config["actions"], "test" | "pre_review_test">,
  purpose: CheckPurpose,
  choice: CheckChoice,
  passedFull: boolean,
): PlannedCheck {
  if (choice.light) return { command: choice.command, kind: "light", why: choice.why };
  const full: PlannedCheck = { command: choice.command, kind: "full", why: choice.why };
  if (purpose !== "pre_review" || actions.pre_review_test.length === 0) return full;
  if (sameCommand(actions.pre_review_test, actions.test) || passedFull) return full;
  return {
    command: actions.pre_review_test,
    kind: "pre_review",
    why: "Ran actions.pre_review_test instead of actions.test because dg gate --only verify is the check before the review and after a fix; the check of dg pr ready and dg pr merge (dg ready and dg merge when review.mode is local) runs actions.test, and this result does not count for it",
  };
}

/** detail に出す検査の呼び名。全体は場面の検証の呼び名（verify.<名前> か actions.test）、ほかの 2 つは actions.* の形だけ */
function kindLabel(kind: PlannedCheck["kind"], verify: SceneVerify): string {
  if (kind === "light") return "light check actions.light_test";
  if (kind === "pre_review") return "pre-review check actions.pre_review_test";
  return verify.label;
}

/** 場面で回すもの（今の config と Workflow から）。Workflow を読めないボードは、verify を書いていないものとして actions.* で決める */
export function sceneVerifyOf(ctx: CommandContext, scene: VerifyScene): SceneResolution {
  return resolveSceneVerify(ctx.config, ctx.store.workflow?.resolved.verify ?? {}, scene);
}

/** チケットの base（リモートがあればリモートの追跡ブランチ）と sha の分岐点からの差分のファイル。改名は元と先の両方を数える。読めなければ undefined */
async function changedFiles(
  ctx: CommandContext,
  ticket: Pick<Ticket, "base">,
  sha: string,
): Promise<string[] | undefined> {
  const base = baseRefName(repoOfTicket(ctx, ticket));
  const out = await runGit(
    ctx.repo.topLevel,
    ["diff", "--name-only", "--no-renames", "-z", `${base}...${sha}`],
    { allowFailure: true },
  );
  return out.code === 0 ? out.stdout.split("\0").filter(Boolean) : undefined;
}

/** 前回の全体の検査のコミット（from）から sha までの変化。祖先でない・読めないものは、ほかの条件を見ずに全体へ回すように false・undefined にする */
async function changesSince(ctx: CommandContext, from: string, sha: string): Promise<ChangesSince> {
  const top = ctx.repo.topLevel;
  const ancestor =
    (await runGit(top, ["merge-base", "--is-ancestor", from, sha], { allowFailure: true })).code ===
    0;
  if (!ancestor) return { ancestor, merged: false, files: undefined };
  // merge のコミットを数える（読めなければ merge があったものとして全体を回す）
  const merges = await runGit(top, ["rev-list", "--merges", "--count", `${from}..${sha}`], {
    allowFailure: true,
  });
  const merged = merges.code !== 0 || Number(merges.stdout.trim()) > 0;
  const diff = await runGit(top, ["diff", "--name-only", "--no-renames", "-z", from, sha], {
    allowFailure: true,
  });
  return {
    ancestor,
    merged,
    files: diff.code === 0 ? diff.stdout.split("\0").filter(Boolean) : undefined,
  };
}

/** 回す検査を選ぶ。前回の全体の検査（full）があれば、そこからの変化で選ぶ（t741）。なければチケットの base との差分で選ぶ（t632） */
async function chooseFor(
  ctx: CommandContext,
  ticket: Pick<Ticket, "base">,
  sha: string,
  full: FullCheck | undefined,
  verify: SceneVerify,
): Promise<CheckChoice> {
  // 軽い検査を持つのは actions.* の形だけ。持たない場面は、差分を読まずにその場面のコマンドを回す
  if (!verify.light) return { command: verify.command, light: false, why: "" };
  const actions = {
    test: verify.command,
    light_test: verify.light.command,
    light_paths: verify.light.paths,
  };
  if (full) return chooseCheckSince(actions, full, await changesSince(ctx, full.sha, sha));
  return chooseCheck(actions, await changedFiles(ctx, ticket, sha));
}

async function hasUncommittedChanges(dir: string): Promise<boolean> {
  return (await runGit(dir, ["status", "--porcelain"])).stdout.trim() !== "";
}

/**
 * 検証の条件を判定する。場面に何も割り当てていなければ判定しない（通す）。Workflow が config にない名前を指していれば、
 * 回すものがないので満たさない（黙って通さず、別のコマンドにも替えない）。ready と merge の場面は、作業ブランチの最新のコミット
 * （リモートの先端）を checkout した、未コミットの変更のない作業ブランチの worktree で回す。見直しの前の場面（pre_review。
 * dg gate --only verify）は worktree の HEAD を、未コミットの変更がないことを確かめて検査する（push の前でもよい）。
 * どの場面も結果はコミットとコマンドごとに覚えるので、同じコマンドを指す場面どうし（ready と merge など）は同じコミットの結果を
 * 使い回し、違うコマンドを指す場面は、名前や場面が何であっても使い回さない。
 * actions.* の形の見直しの前の場面は、全体の代わりに actions.pre_review_test を回す（planCheck）。
 * 統合チケット（作業ブランチの worktree がない）は、どの場面も from の先端に一時の worktree を作って回し、終わったら消す
 */
export async function judgeCheck(
  ctx: CommandContext,
  ticket: Ticket,
  scene: VerifyScene,
): Promise<CheckOutcome> {
  const resolution = sceneVerifyOf(ctx, scene);
  if (resolution.kind === "unassigned") return { ok: true, detail: resolution.detail };
  if (resolution.kind === "unknown_name") return { ok: false, detail: resolution.detail };
  const verify = resolution.verify;
  const options = { local: scene === "pre_review" };
  if (!ticket.branch)
    return { ok: false, detail: "There is no work branch, so the check cannot be run" };
  let dir: string | undefined;
  let sha: string | undefined;
  // 統合チケットは claim が worktree を作らないので、from の先端の一時の worktree で回す（どこで回すかは model/promote.ts の checkRunsIn）
  const temporary = workHandlingOf(ticket).checkRunsIn === "temporary_worktree";
  if (temporary) {
    // local（push の前の検査）は、取り込んだリモートの先端を、リモートにない from は手元の先端を検査する（claim が起点を読む順と同じ）
    sha = options.local
      ? ((await reviewTip(ctx.repo, ticket.branch, { fetch: true }))?.sha ??
        (await localTip(ctx.repo, ticket.branch)))
      : await latestCommit(ctx, ticket.branch);
    if (!sha)
      return { ok: false, detail: `Cannot read the latest commit of branch ${ticket.branch}` };
  } else if (options.local) {
    dir = (await findBranchWorktree(ctx.repo, ticket.branch)) ?? undefined;
    if (!dir)
      return {
        ok: false,
        detail: `Work branch ${ticket.branch} has no worktree, so the check cannot be run (claim creates the worktree)`,
      };
    if (await hasUncommittedChanges(dir))
      return {
        ok: false,
        detail: `Worktree ${dir} has uncommitted changes, so the check is not run (commit first)`,
      };
    sha = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
  } else {
    sha = await latestCommit(ctx, ticket.branch);
    if (!sha)
      return { ok: false, detail: `Cannot read the latest commit of work branch ${ticket.branch}` };
  }
  const file = path.join(ctx.repo.localDir, CHECKS_DIR, `${ticket.id}.json`);
  const record = await readRecord(file);
  const choice = planCheck(
    { test: verify.command, pre_review_test: verify.instead ?? [] },
    options.local ? "pre_review" : "gate",
    await chooseFor(ctx, ticket, sha, record.full, verify),
    record.results.some((r) => r.sha === sha && sameCommand(r.command, verify.command)),
  );
  const command = choice.command;
  // detail には、どの検査を回したか（verify.<名前>・actions.test・actions.light_test・actions.pre_review_test）と、選んだ理由を出す
  const shown = `${kindLabel(choice.kind, verify)}: ${command.join(" ")}`;
  const why = choice.why ? ` (${choice.why})` : "";
  const found = record.results.find((r) => r.sha === sha && sameCommand(r.command, command));
  let result: { code: number; tail: string };
  // コマンドを回した区間（覚えた結果を使った回・回せなかった回にはない）
  let span: { startedMs: number; finishedMs: number } | undefined;
  if (found) result = found;
  else {
    const [file0, ...args] = command;
    // 測るのはコマンドの区間だけ（一時の worktree の用意と worktree.setup は入れない）。時計は ctx.now（記録の時刻と同じ時計）
    const runIn = async (cwd: string) => {
      const startedMs = ctx.now().getTime();
      const out = await runProcess(cwd, file0!, args, {
        allowFailure: true,
        timeoutMs: ACTIONS_TEST_TIMEOUT_MS,
      });
      return {
        code: out.code,
        tail: tailOf(out.stdout, out.stderr),
        span: { startedMs, finishedMs: ctx.now().getTime() },
      };
    };
    if (!temporary) {
      dir ??= (await findBranchWorktree(ctx.repo, ticket.branch)) ?? undefined;
      if (!dir)
        return {
          ok: false,
          detail: `Work branch ${ticket.branch} has no worktree and no check result for the latest commit ${short(sha)}, so the check cannot be run (claim creates the worktree. dg pr merge deletes the worktree after the check passes, so do not delete it earlier)`,
        };
      const head = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
      if (head !== sha)
        return {
          ok: false,
          detail: `The worktree HEAD (${short(head)}) is not the latest commit of the work branch (${short(sha)}). Align them with push or pull first`,
        };
      if (await hasUncommittedChanges(dir))
        return {
          ok: false,
          detail: `Worktree ${dir} has uncommitted changes, so the check is not run (commit and push first)`,
        };
    }
    try {
      if (dir) ({ span, ...result } = await runIn(dir));
      else {
        // claim の worktree と同じ準備（worktree.setup）をしてから回す。準備が止まったら検査は回さず、覚えない
        const ran = await withTemporaryWorktree(
          ctx.repo,
          {
            sha,
            // worktree.root そのもの（ブランチ名をつながない）
            root: defaultWorktreePath(ctx.repo, ctx.config.worktree.root, ""),
            prefix: `.dg-check-${ticket.id}-`,
          },
          async (tmp) => (await setupFailureIn(ctx, tmp)) ?? (await runIn(tmp)),
        );
        if (typeof ran === "string")
          return {
            ok: false,
            detail: `Cannot run the check (${shown}) in a temporary worktree at commit ${short(sha)} of ${ticket.branch}: ${ran}`,
            ran: true,
          };
        ({ span, ...result } = ran);
      }
    } catch (error) {
      // コマンドが見つからない・時間内に終わらない・一時の worktree を作れない。どれも回し直せば変わりうるので覚えない
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, detail: `Cannot run the check (${shown}): ${reason}`, ran: true };
    }
    if (result.code === 0) {
      record.results.push({
        sha,
        command,
        code: result.code,
        tail: result.tail,
        at: new Date(span.finishedMs).toISOString(),
      });
      // 全体の検査が通ったときだけ、その基準のコミットを動かす。軽い検査と見直しの前の検査では動かさない（t741・t1154）
      if (choice.kind === "full") record.full = { sha, command };
      record.results = prunedResults(record);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
    }
  }
  const ran = found ? {} : { ran: true as const };
  const fullCheck = fullCheckToRecord({
    purpose: options.local ? "pre_review" : "gate",
    kind: choice.kind,
    sha,
    ran: span && { ...span, code: result.code },
  });
  // 統合チケットで回したときは、どこで回したかを添える（作業ブランチの worktree がないのに検査が回る理由）
  const where =
    temporary && !found
      ? ` (ran in a temporary worktree at the tip of ${ticket.branch}, which dg removed afterwards: a promote ticket has no worktree)`
      : "";
  return result.code === 0
    ? {
        ok: true,
        detail: `The check (${shown}) passed on the latest commit ${short(sha)}${why}${where}${found ? " (reused the remembered result for this commit)" : ""}`,
        ...ran,
        ...(fullCheck ? { fullCheck } : {}),
      }
    : {
        ok: false,
        detail: `The check (${shown}) failed on the latest commit ${short(sha)} (exit ${result.code})${why}${where}. End of output:\n${result.tail}`,
        ...ran,
      };
}
