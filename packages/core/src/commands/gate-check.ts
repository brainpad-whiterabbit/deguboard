// 場面の検証（EX-6・EX-9）：Workflow の verify がその場面に割り当てた、config の verify のコマンドを、作業ブランチの worktree で回す。
// 何を回すかは model/verify.ts の resolveScene が決める（割り当てのない場面は何も回さずに通し、設定を読めなければ通さない）。
// コマンドは確認なしで実行する（config.yaml に書ける人の権限をシェルの許可と同等とみなす。ADR-033）。
// 通った結果は、コミットとコマンドごとに deguboard-local/checks/ に、回した場面と名前を添えて置く。同じコミットと同じコマンドの
// 結果は、場面が違っても回し直さない（push の前に通したものを見直しの前に、ready で通したものをマージで使う）。Git には入れない。
// tree が同じでもコミットが違えば使い回さない：base との差分でテストを選ぶコマンドは、同じ tree でも base が違えば回す中身が変わる。
// 通らなかった結果は覚えない（確率で落ちる検証を、コミットを足さずに回し直せるように）。
// push の場面は、作業ブランチの worktree の HEAD（push の前のコミットも）を検証する。ほかの場面は push 済みの先端を検証する。
// 統合チケット（claim が worktree を作らない。TK-16）は、from の先端に一時の worktree を作って回し、終わったら消す
// （どこで回すかは model/promote.ts の checkRunsIn）。
// ready・merge のコマンドが検証を実際に回して通ったときは、その回を結果に載せ、呼び出し側がチケットに記録する
// （TK-18。書くのは advance.ts の passGate）

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { defaultWorktreePath, withTemporaryWorktree } from "../git/branch-worktree.js";
import { localTip, reviewTip } from "../git/facts.js";
import { runGit, runProcess } from "../git/run.js";
import { findBranchWorktree } from "../git/worktree.js";
import { toIsoDateTime } from "../model/common.js";
import { workHandlingOf } from "../model/promote.js";
import type { Ticket } from "../model/ticket.js";
import {
  resolveScene,
  sameCommand,
  VERIFY_TIMEOUT_MS,
  type VerifyCheck,
  type VerifyScene,
} from "../model/verify.js";
import { short } from "../short-sha.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { setupFailureIn } from "./claim-setup.js";
import type { CommandContext } from "./define.js";

/** 通らなかったときに detail に出す出力の末尾の行数 */
const TAIL_LINES = 30;

const CHECKS_DIR = "checks";

/**
 * 覚えた結果の 1 件（通った回だけ）。引くのはコミット（sha）とコマンド。scene と name は回したときの場面と名前で、
 * 前の版が書いた結果にはない（コミットとコマンドが同じなら使う）
 */
export interface StoredResult {
  sha: string;
  command: string[];
  code: number;
  tail: string;
  at: string;
  scene?: string;
  name?: string;
  seconds?: number;
}

/** deguboard-local/checks/<チケット ID>.json の中身：通った結果（コミットとコマンドごと） */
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

/**
 * 場面の検証のうち、覚えた結果を使うものと回すものを分ける。使うのは、同じコミットで同じコマンドが通った結果だけ
 * （場面と名前は問わない：同じコミットで同じコマンドを回せば同じ結果になる。名前が同じでもコマンドが違えば使わない）
 */
export function planVerify(
  checks: readonly VerifyCheck[],
  results: readonly StoredResult[],
  sha: string,
): Array<{ check: VerifyCheck; found: StoredResult | undefined }> {
  return checks.map((check) => ({
    check,
    found: results.find(
      (r) => r.sha === sha && r.code === 0 && sameCommand(r.command, check.command),
    ),
  }));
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
      return `${name} passed (reused the result remembered for this commit and command${step.from.scene ? `, run at the ${step.from.scene} scene` : ""})`;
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
 * 落ちたときは、落ちた検証の出力の末尾を添える。where は、回した場所の補足（統合チケットの一時の worktree）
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

async function hasUncommittedChanges(dir: string): Promise<boolean> {
  return (await runGit(dir, ["status", "--porcelain"])).stdout.trim() !== "";
}

/**
 * 場面の検証を判定する。回すものは resolveScene が決める：割り当てのない場面は何も回さずに通し（unassigned）、config.yaml か
 * workflow.yaml を読めない・Workflow が config にない名前を指すときは、何も回さずに通さない。
 * push の場面は、作業ブランチの worktree の HEAD を、未コミットの変更がないことを確かめて検証する（push の前でもよい）。
 * ほかの場面は、作業ブランチの最新のコミット（リモートの先端）を checkout した、未コミットの変更のない worktree で回す
 * （review の場面は先に作業ブランチを取り込む。ready・merge は品質ゲートがほかの事実を読むときに取り込む）。
 * 場面に 2 つ以上の検証があれば書いた順に回し、落ちたところで止める（後の検証は回さない）。結果はコミットとコマンドごとに覚える。
 * 統合チケット（作業ブランチの worktree がない）は、どの場面も from の先端に一時の worktree を作って回し、終わったら消す
 */
export async function judgeVerify(
  ctx: CommandContext,
  ticket: Ticket,
  scene: VerifyScene,
): Promise<VerifyOutcome> {
  const resolution = resolveScene(ctx.store.verifySettings(), scene);
  if (resolution.kind === "blocked")
    return { ok: false, detail: resolution.detail, passedRuns: [] };
  if (resolution.kind === "unassigned")
    return { ok: true, detail: resolution.detail, unassigned: true, passedRuns: [] };
  const unmet = (detail: string, extra: Partial<VerifyOutcome> = {}): VerifyOutcome => ({
    ok: false,
    detail,
    passedRuns: [],
    ...extra,
  });
  const what = `the verification of the ${scene} scene`;
  if (!ticket.branch) return unmet(`There is no work branch, so ${what} cannot be run`);
  const local = scene === "push";
  let dir: string | undefined;
  let sha: string | undefined;
  // 統合チケットは claim が worktree を作らないので、from の先端の一時の worktree で回す（どこで回すかは model/promote.ts の checkRunsIn）
  const temporary = workHandlingOf(ticket).checkRunsIn === "temporary_worktree";
  if (temporary) {
    // push と review の場面は、取り込んだリモートの先端を、リモートにない from は手元の先端を検証する（claim が起点を読む順と同じ）
    sha =
      scene === "push" || scene === "review"
        ? ((await reviewTip(ctx.repo, ticket.branch, { fetch: true }))?.sha ??
          (await localTip(ctx.repo, ticket.branch)))
        : await latestCommit(ctx, ticket.branch);
    if (!sha) return unmet(`Cannot read the latest commit of branch ${ticket.branch}`);
  } else if (local) {
    dir = (await findBranchWorktree(ctx.repo, ticket.branch)) ?? undefined;
    if (!dir)
      return unmet(
        `Work branch ${ticket.branch} has no worktree, so ${what} cannot be run (claim creates the worktree)`,
      );
    if (await hasUncommittedChanges(dir))
      return unmet(`Worktree ${dir} has uncommitted changes, so ${what} is not run (commit first)`);
    sha = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
  } else {
    // 見直しの前は、ほかの clone が push した先端も見る（ready・merge は品質ゲートが先に取り込んでいる）
    if (scene === "review")
      await reviewTip(ctx.repo, ticket.branch, { fetch: true }).catch(() => undefined);
    sha = await latestCommit(ctx, ticket.branch);
    if (!sha) return unmet(`Cannot read the latest commit of work branch ${ticket.branch}`);
  }
  const commit = sha;
  const file = path.join(ctx.repo.localDir, CHECKS_DIR, `${ticket.id}.json`);
  const record = await readRecord(file);
  const steps: Array<VerifyStep | { check: VerifyCheck; status: "pending" }> = planVerify(
    resolution.checks,
    record.results,
    commit,
  ).map(({ check, found }) =>
    found ? { check, status: "reused", from: found } : { check, status: "pending" },
  );
  const passedRuns: VerifyRun[] = [];
  const settled = () =>
    steps.map((s): VerifyStep => (s.status === "pending" ? { ...s, status: "not_run" } : s));
  let ran = false;
  if (steps.some((s) => s.status === "pending")) {
    if (!temporary) {
      dir ??= (await findBranchWorktree(ctx.repo, ticket.branch)) ?? undefined;
      if (!dir)
        return unmet(
          `Work branch ${ticket.branch} has no worktree and no remembered result for commit ${short(commit)}, so ${what} cannot be run (claim creates the worktree. dg pr merge deletes the worktree after the verification passes, so do not delete it earlier)`,
          { commit },
        );
      const head = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
      if (head !== commit)
        return unmet(
          `The worktree HEAD (${short(head)}) is not the latest commit of the work branch (${short(commit)}), so ${what} is not run. Align them with push or pull first`,
          { commit },
        );
      if (await hasUncommittedChanges(dir))
        return unmet(
          `Worktree ${dir} has uncommitted changes, so ${what} is not run (commit and push first)`,
          { commit },
        );
    }
    // 書いた順に回し、落ちた・回せなかったところで止める。測るのはコマンドの区間だけ（一時の worktree の用意と worktree.setup は
    // 入れない）。時計は ctx.now（記録の時刻と同じ時計）
    const runPending = async (cwd: string): Promise<void> => {
      for (const [i, step] of steps.entries()) {
        if (step.status !== "pending") continue;
        const { check } = step;
        const [program, ...args] = check.command;
        ran = true;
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
          return;
        }
        const seconds = secondsOf(startedMs, finishedMs);
        const at = toIsoDateTime(new Date(finishedMs));
        steps[i] = { check, status: "passed", seconds };
        record.results.push({
          sha: commit,
          command: check.command,
          code: 0,
          tail: tailOf(out.stdout, out.stderr),
          at,
          scene,
          name: check.name,
          seconds,
        });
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
            prefix: `.dg-check-${ticket.id}-`,
          },
          async (tmp) => (await setupFailureIn(ctx, tmp)) ?? (await runPending(tmp)),
        );
        if (typeof stopped === "string") failure = stopped;
      }
    } catch (error) {
      // 一時の worktree を作れない
      failure = error instanceof Error ? error.message : String(error);
    }
    if (passedRuns.length > 0) {
      record.results = record.results.slice(-KEEP_RESULTS);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
    }
    if (failure !== undefined)
      return unmet(
        `Cannot run ${what} in a temporary worktree at commit ${short(commit)} of ${ticket.branch}: ${failure}`,
        { ran: true, commit, passedRuns },
      );
  }
  // 統合チケットで回したときは、どこで回したかを添える（作業ブランチの worktree がないのに検証が回る理由）
  const where =
    temporary && ran
      ? ` (ran in a temporary worktree at the tip of ${ticket.branch}, which dg removed afterwards: a promote ticket has no worktree)`
      : "";
  return {
    ...verifyDetail(scene, commit, settled(), where),
    ...(ran ? { ran: true as const } : {}),
    commit,
    passedRuns,
  };
}
