// claim に付く準備（ST-3）：Iteration への追加と開始、リモートにない Epic・Iteration の base の作成（EP-6・IT-5）、
// 作業ブランチの worktree の作成と、その worktree での準備のコマンド（worktree.setup）。
// 親のエージェントが claim の前後に文で打っていた手を claim の中に入れ、規則を毎回同じに守る（ADR-031）。
// Iteration への追加と worktree は claim の排他（push）の成否とは別の都合なので、できなくても claim は失敗させず warnings で伝える。
// 例外は、チケットの Iteration を active にできないとき：作業中のチケットの Iteration は active、という固定の規則で claim を拒否する
// （規則を行うのは work-iteration.ts の startIterationForWork で、ticket move も同じ関数で同じ規則を守る。Iteration への追加の
// 入れ先も、todo からの ticket move が chooseIterationForWork で同じに決める）と、
// Epic・Iteration の base を作れないとき：切る元もマージの向き先もない作業を始めさせない（決定は base-create-judge.ts）

import path from "node:path";
import { errorLine, OperationError } from "../errors.js";
import { defaultWorktreePath, ensureBranchWorktree } from "../git/branch-worktree.js";
import { readHead } from "../git/default-branch.js";
import { baseTip, createBase, localTip, probeBase } from "../git/facts.js";
import { onBase } from "../git/repo.js";
import { runProcess } from "../git/run.js";
import { compareIds } from "../model/id.js";
import type { Iteration } from "../model/iteration.js";
import type { TicketBase } from "../model/ticket-base.js";
import type { Ticket } from "../model/ticket.js";
import type { Doc } from "../storage/documents.js";
import {
  baseCreationHow,
  createsBaseFor,
  decideBaseCreation,
  type BaseCreationFacts,
  type FallbackBranch,
} from "./base-create-judge.js";
import { worktreeFailureWarning } from "./base-missing-judge.js";
import type { CommandContext } from "./define.js";
import { startIterationForWork, workIterationDecision } from "./work-iteration.js";

/**
 * Iteration の空いたチケットを入れる先：active の Iteration、なければ planned がただ 1 つのときのそれ。
 * planned が複数なら、どれを先にするかは予定の期間を持たないので決めず、候補を ID の順に返す。閉じた Iteration には入れない
 */
export function iterationTargetFor(
  iterations: Iterable<Doc<Iteration>>,
): { target: Doc<Iteration> } | { candidates: Doc<Iteration>[] } {
  const all = [...iterations];
  const active = all.find((i) => i.data.status === "active");
  if (active) return { target: active };
  const planned = all
    .filter((i) => i.data.status === "planned")
    .sort((a, b) => compareIds(a.id, b.id));
  const [only] = planned;
  return planned.length === 1 && only ? { target: only } : { candidates: planned };
}

/** 着手（claim・todo からの ticket move）でチケットを入れる Iteration の決定に要る事実 */
export interface IterationToJoinFacts {
  ticket: string;
  /** チケットが今入っている Iteration */
  iteration: Ticket["iteration"];
  /** config の lint.require_iteration */
  requireIteration: boolean;
  iterations: Iterable<Doc<Iteration>>;
}

/**
 * 着手でチケットを入れる Iteration を、事実だけから決める（IT-1・IT-4）。git・ファイルを読まない。
 * require_iteration が false か、もう Iteration に入っているなら、今の Iteration をそのまま返す（warning なし）。
 * 入れ先がない・planned が複数で決まらないときは入れず、人への頼みを warning に返す
 */
export function decideIterationToJoin(facts: IterationToJoinFacts): {
  iteration: Ticket["iteration"];
  warning?: string;
} {
  const { ticket, iteration } = facts;
  if (iteration || !facts.requireIteration) return { iteration };
  const found = iterationTargetFor(facts.iterations);
  if ("target" in found)
    return {
      iteration: found.target.id as NonNullable<Ticket["iteration"]>,
      warning: `Added ${ticket} to ${found.target.id}`,
    };
  if (found.candidates.length > 0)
    return {
      iteration,
      warning: `There is no active Iteration, and ${found.candidates.length} are planned (${found.candidates.map((i) => i.id).join(", ")}), so ${ticket} was not added to any. Ask the human which Iteration to add it to (going on without adding it gives lint_iteration_missing)`,
    };
  return {
    iteration,
    warning: `There is no Iteration (active or planned) to add ${ticket} to. Ask the human to create an Iteration and add it (going on without adding it gives lint_iteration_missing)`,
  };
}

/**
 * 着手（claim と todo からの ticket move）がチケットを入れる Iteration を、索引の今の Iteration と config で決めて返す
 * （決定は decideIterationToJoin）。decideIterationToJoin への事実はここでだけ組み立て、claim と ticket move（書き込みの前の
 * 見込みも）が同じ入力で決める。何も書かない：claim は、この Iteration でチケットの base を決め、ブランチ名が使えるかを
 * 確かめた後に、startIterationForClaim で開始する。ticket move は startIterationForWork で開始する。warning は warnings に書く
 * （見込みのように warnings を渡さなければ捨てる）
 */
export function chooseIterationForWork(
  ctx: CommandContext,
  ticket: Pick<Ticket, "id" | "iteration">,
  warnings?: string[],
): Ticket["iteration"] {
  const decided = decideIterationToJoin({
    ticket: ticket.id,
    iteration: ticket.iteration,
    requireIteration: ctx.config.lint.require_iteration,
    iterations: ctx.store.iterations.values(),
  });
  if (decided.warning) warnings?.push(decided.warning);
  return decided.iteration;
}

/**
 * claim の書き込みの中で、チケットの Iteration（chooseIterationForWork が決めたもの）が planned なら開始する。
 * active にできないとき（planned でほかに active がある・closed）は REJECTED を投げる
 */
export async function startIterationForClaim(
  ctx: CommandContext,
  ticket: Doc<Ticket>,
  iteration: Ticket["iteration"],
  warnings: string[],
): Promise<void> {
  await startIterationForWork(ctx, "claim", ticket.id, iteration, warnings);
}

/**
 * チケットの Iteration を active にできないとき（startIterationForClaim が拒む場合）に、何も書かずに REJECTED を投げる。
 * claim は base を作る前にこれを呼ぶ：拒まれる claim で base のブランチを作らない。開始を書くのは、base を作った後の
 * startIterationForClaim（base を作れずに止まる claim が、開始だけを作業ツリーに書き残さないように）
 */
export function requireIterationForClaim(
  ctx: CommandContext,
  ticket: Doc<Ticket>,
  iteration: Ticket["iteration"],
): void {
  const decision = workIterationDecision(ctx, "claim", ticket.id, iteration);
  if (decision.kind === "reject") throw new OperationError("REJECTED", decision.message);
}

/** base の出どころの Epic・Iteration（出どころがほかなら undefined）。iteration は、この claim が入れた後のもの */
export function baseGroupOf(
  base: TicketBase,
  ticket: Pick<Ticket, "epic" | "iteration">,
): BaseCreationFacts["group"] | undefined {
  if (base.from === "epic" && ticket.epic) return { kind: "epic", id: ticket.epic };
  if (base.from === "iteration" && ticket.iteration)
    return { kind: "iteration", id: ticket.iteration };
  return undefined;
}

/** claim が作る base：ブランチ名・元にする先端（既定の base の先端）・作れなかったときの案内に要る事実 */
export interface BasePlan {
  start: string;
  facts: BaseCreationFacts;
}

/**
 * Epic・Iteration の base を claim が作るかを決める（EP-6・IT-5）。決めるのは何も読まない base-create-judge.ts の decideBaseCreation で、
 * ここは事実（base がリモートにあるか・既定の base のブランチ）を読んで渡す。作るなら、その元の先端を返す（まだ作らない。作るのは
 * createBaseForClaim）。既にあるか、作る対象でなければ null。作れないときは REJECTED で claim を止め、理由と直し方を示す
 */
export async function planBaseForClaim(
  ctx: CommandContext,
  base: TicketBase,
  group: BaseCreationFacts["group"] | undefined,
  withBranch: boolean,
): Promise<BasePlan | null> {
  if (!group || !createsBaseFor({ from: base.from, withBranch })) return null;
  const fallback = ctx.store.config.git.base_branch;
  const probe = await probeBase(onBase(ctx.repo, base.base));
  const facts: BaseCreationFacts = {
    base: base.base,
    group,
    fallback,
    remote: ctx.repo.codeRemote ?? undefined,
    ...probe,
    fallbackBranch:
      probe.presence === "absent"
        ? await readFallbackBranch(ctx, fallback, base.base === fallback ? probe : undefined)
        : undefined,
  };
  const decision = decideBaseCreation(facts);
  if (decision.kind === "cannot")
    throw new OperationError("REJECTED", decision.reason, decision.how);
  return decision.kind === "create" ? { start: decision.start, facts } : null;
}

/**
 * 作る base の元になる既定の base（fallback）を読む。リモートから取り込めなければ、手元の古い追跡ブランチを今の先端とせず、原因を返す。
 * known は、作る base が既定の base と同じ名前のときの、もう読んだ結果（リモートに 2 度聞かない）
 */
async function readFallbackBranch(
  ctx: CommandContext,
  fallback: string,
  known: Awaited<ReturnType<typeof probeBase>> | undefined,
): Promise<FallbackBranch> {
  const repo = onBase(ctx.repo, fallback);
  const probe = known ?? (await probeBase(repo));
  if (probe.presence === "absent")
    return {
      kind: "absent",
      local: (await localTip(ctx.repo, fallback)) !== undefined,
      ...(await readHead(ctx.repo)),
    };
  const tip = probe.presence === "present" ? await baseTip(repo) : undefined;
  return tip === undefined
    ? { kind: "unknown", reason: probe.unknownReason }
    : { kind: "tip", tip };
}

/**
 * planBaseForClaim が作ると決めた base を作る（リモートがあれば push する。git の手順は git/facts.ts の createBase）。
 * 作ったら true。決めた後に別の claim が同じ base を作っていたら、あるものとして進み false（作った記録は先に作った側が書く）。
 * ほかの失敗（push を拒まれた など）は REJECTED で claim を止め、理由と作り方を示す
 */
export async function createBaseForClaim(ctx: CommandContext, plan: BasePlan): Promise<boolean> {
  const repo = onBase(ctx.repo, plan.facts.base);
  const failed = await createBase(repo, plan.start);
  if (!failed) return true;
  if ((await probeBase(repo)).presence === "present") return false;
  throw new OperationError(
    "REJECTED",
    `Could not create branch ${plan.facts.base} (the base of ${plan.facts.group.id}) from ${plan.facts.fallback} (${failed.reason})`,
    baseCreationHow(plan.facts),
  );
}

/** 準備のコマンドの上限。pnpm install と build が入るので、普通の検査より長く待つ */
const SETUP_TIMEOUT_MS = 10 * 60_000;

/** 警告に添える stderr の末尾（空でない最後の 3 行を 1 行にまとめる） */
function stderrTail(stderr: string): string {
  return stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(-3)
    .join(" / ");
}

/**
 * dir で config の worktree.setup を回す（t621）。空なら回さず null。成功も null。
 * 失敗（終了コード・起動できない・上限）は、何が起きたかの文を返す（手で回す案内は呼ぶ側が書く）。
 * claim（runSetupInWorktree）と、マージの失敗で戻した worktree（pr.ts）が同じ規則で回す
 */
export async function setupFailureIn(ctx: CommandContext, dir: string): Promise<string | null> {
  const [file, ...args] = ctx.config.worktree.setup;
  if (!file) return null;
  // 手で回すときの書き方。引数に空白があってもそのまま読めるように、引数は引用せず並べる
  const command = ctx.config.worktree.setup.join(" ");
  try {
    const result = await runProcess(dir, file, args, {
      allowFailure: true,
      timeoutMs: SETUP_TIMEOUT_MS,
    });
    if (result.code === 0) return null;
    const tail = stderrTail(result.stderr);
    return `the worktree setup command (${command}) stopped with exit code ${result.code}${tail ? ` (end of stderr: ${tail})` : ""}`;
  } catch (error) {
    const reason = errorLine(error);
    return `the worktree setup command (${command}) could not be run (${reason})`;
  }
}

/**
 * claim が作った worktree で config の worktree.setup を回す（t621）。空なら回さない。
 * 失敗は claim を失敗させず、warnings に失敗と手で回すコマンドを書く。
 * 準備は pnpm install などで長くかかるので、呼ぶ側は実装の Run を開いた後に回す（ticket-claim.ts の ticketClaim）
 */
export async function runSetupInWorktree(
  ctx: CommandContext,
  dir: string,
  warnings: string[],
): Promise<void> {
  const failure = await setupFailureIn(ctx, dir);
  if (failure === null) return;
  const command = ctx.config.worktree.setup.join(" ");
  warnings.push(`The claim is done, but ${failure}. Run ${command} by hand in ${dir}`);
}

/**
 * claim したブランチの worktree を用意して場所を返す（手順は git の層の ensureBranchWorktree。ST-3）。
 * created は今作ったかどうか（既存のものは false）。worktree.setup はここでは回さず、呼ぶ側が Run を開いた後に runSetupInWorktree で回す。
 * 作れなければ warnings に理由を書いて null。base のブランチがなくて作れなかったとき（既定のブランチが main でないリポジトリ・
 * コミットのないリポジトリ）は、原因と直し方を書く（文は base-missing-judge.ts の worktreeFailureWarning。事実は失敗した後にだけ読む）
 */
export async function prepareWorktreeForClaim(
  ctx: CommandContext,
  branch: string,
  requestedPath: string | undefined,
  warnings: string[],
  from: {
    ticket: string;
    base: string;
    baseFrom?: string | undefined;
    start?: string | undefined;
  },
): Promise<{ path: string; created: boolean } | null> {
  const repo = ctx.repo;
  // 作れなかったときの警告に場所を出すので、try の外で決める（依頼の path か既定の場所。t617）
  const dir = path.resolve(
    repo.topLevel,
    requestedPath ?? defaultWorktreePath(repo, ctx.config.worktree.root, branch),
  );
  try {
    return await ensureBranchWorktree(repo, { branch, base: from.base, dir, start: from.start });
  } catch (error) {
    // 起点を記録できた claim（start がある）は base があったので、base がないかは読まない
    const baseAbsent =
      from.start === undefined &&
      (await probeBase(onBase(repo, from.base)).catch(() => undefined))?.presence === "absent";
    const head = baseAbsent ? await readHead(repo) : { current: undefined, unborn: false };
    warnings.push(
      worktreeFailureWarning({
        ticket: from.ticket,
        branch,
        dir,
        reason: errorLine(error),
        base: from.base,
        baseFrom: from.baseFrom,
        baseAbsent,
        remote: repo.codeRemote ?? undefined,
        ...head,
      }),
    );
    return null;
  }
}
