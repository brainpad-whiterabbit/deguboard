// 品質ゲートの判定（EX-3・TK-9、ADR-011）。事実（GateFacts）と判定の結果（GateView）を受け取って決めるだけで、
// git・gh・ファイルを読まない（import は型と定数と純粋な関数だけ）。事実を集めて検証を回すのは gate.ts、gh を呼ぶのは pr.ts。
// 判定の組み合わせ（段 × 場面 × 事実）は gate-judge.test.ts が git なしで確かめ、git を通すテストは経路の代表だけを見る。
// ここが決めるのは ready と merge の場面（検証のほかの条件も判定する場面）。push と review の場面は検証だけを判定する（gate.ts）
//
// 場面の検証（条件 verify。Workflow の verify が割り当てたコマンド）は遅いので、決める処理は 2 段に分ける：
//   1. judgeBeforeCheck：検証のほかの条件を決め、検証を回すか（verify）を返す
//   2. concludeGate：回した検証の結果を入れて、結論（GateView）を出す
// dg pr ready・dg pr merge・dg ready・dg merge（後の 2 つは PR を使わない形）は、その結論から越えた条件と止める条件を gatePassage で出す

import { mergedBaseOnto } from "../git/facts-judge.js";
import type { BranchTip, PrGateFacts } from "../git/facts.js";
import type { PromoteBaseRead } from "../git/promotion.js";
import { REVIEW_STEP, type Run } from "../model/run.js";
import { gateScopeOf, type GateLevel } from "../model/ticket.js";
import { type GateScene, type IterationScene, type TicketScene } from "../model/verify.js";
import { short } from "../short-sha.js";
import type { VerifyOutcome } from "./gate-check.js";
import { APPROVAL_OVERRIDES, NEVER_OVERRIDDEN, NEVER_OVERRIDDEN_LOCAL } from "./pr-approval.js";

/** 重い指摘を直す回数の上限（見直しは最初を含めて 3 回まで。the "Limit" section of `dg guide review`） */
export const FIX_ROUNDS_LIMIT = 2;

/** 品質ゲートのほかの条件も判定する場面（ready と merge。model/verify.ts の GATE_SCENES） */
export type GateStage = GateScene;

const GATE_CONDITIONS = [
  "pr",
  "acceptance",
  "review",
  "fix_rounds",
  "mergeable",
  "head",
  "base",
  "verify",
] as const;
export type GateConditionId = (typeof GATE_CONDITIONS)[number];

interface GateCondition {
  id: GateConditionId;
  ok: boolean;
  /** 判定の材料か、満たさない理由（1 文） */
  detail: string;
  /** ほかの条件が満たされず検証を回さなかった印。理由の文を判定に使わない */
  not_run?: true;
  /** その場面に検証を何も割り当てていないので、何も回さずに通した印（verify だけ） */
  unassigned?: true;
}

/** 場面の検証の結果を、条件 verify にする（push・review の場面の dg gate と、concludeGate が同じ形で出す） */
export function verifyCondition(outcome: VerifyOutcome): GateCondition {
  return {
    id: "verify",
    ok: outcome.ok,
    detail: outcome.detail,
    ...(outcome.unassigned ? { unassigned: true as const } : {}),
  };
}

export interface GateView {
  ticket: string;
  /** 判定した場面。push は push の前、review は見直しの前、ready は PR を出す前（gh pr ready）、merge はマージの前（gh pr merge）、release はリリースの PR の先端 */
  scene: TicketScene;
  /** 判定した段（チケットの gate。ないときは high。TK-9） */
  gate: GateLevel;
  pr: number | null;
  /**
   * 判定した PR の先端のコミット（gh の headRefOid）。PR を読めなければ null。dg pr merge はこの SHA を --match-head-commit で渡す（t750）。
   * PR を使わない形では、判定した作業ブランチの最新のコミット（読まなかった・読めなければ null）。
   * push と review の場面では、検証したコミット（回すものがない・読めなければ null）
   */
  sha: string | null;
  passed: boolean;
  conditions: GateCondition[];
}

/** Iteration の場面（audit・publish）の dg gate の出力。検証の条件だけを持つ */
export interface IterationGateView {
  iteration: string;
  scene: IterationScene;
  /** 検証した base のブランチ（読めなかった・回すものがないときは null） */
  base: string | null;
  /** 検証した base の先端のコミット（回すものがない・読めなければ null） */
  sha: string | null;
  passed: boolean;
  conditions: GateCondition[];
}

/** ready か merge の場面の結論（concludeGate が出す。止める文と進め方の案内は、この 2 つの場面にだけある） */
export type StageGateView = GateView & { scene: GateStage };

/**
 * PR の事実（gh pr view の結果）。読めなかったときも値で持つ：
 * no_selector はチケットに PR の番号も作業ブランチもない（gh を呼んでいない）、missing は PR がない、
 * unreadable は gh がない・読めない（reason は理由の文）。
 * not_used は PR を使わない形（config の review.mode が local。gh を呼んでいない）：PR が開いていること（pr）と PR の先端（head）を
 * 判定せず、作業ブランチの最新のコミット（latest）を判定した先端（sha）にする。衝突（mergeable）は gh の代わりに手元で判定する
 * （LocalMergeFact）
 */
export type PrFact =
  | { kind: "not_used" }
  | { kind: "no_selector" }
  | { kind: "missing"; selector: string }
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; pr: PrGateFacts };

/**
 * base（マージ先のブランチ）の今の先端と、作業ブランチの最新のコミットがそれを含むか。unreadable は base を取り込めない・
 * 読めない（reason は理由の文）。promote は、統合チケットの作業ブランチ（from）が base（to）の先端を含まないときにだけ読む、
 * to の側の事実（git/promotion.ts の readPromoteBase）。普通のチケットと、含むときは持たない
 */
export type BaseFact =
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; sha: string; contained: boolean; promote?: PromoteBaseRead | undefined };

/**
 * PR を使わない形で、作業ブランチの最新のコミットを base の今の先端（base）に手元でマージできるか（git/squash.ts の readSquash）。
 * clean は衝突なしにマージできる（base を含んでいれば、マージするまでもなく真）。unreadable は base を取り込めない・読めない
 */
export type LocalMergeFact =
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; base: string; clean: boolean };

/** 見直しの判定に使う Run の項目（閉じた Run・実行中の Run・持ち主のない保留を同じ形で受ける） */
export type ReviewRun = Pick<
  Run,
  "id" | "step" | "head" | "started_at" | "finished_at" | "result" | "review"
>;

/**
 * 見直しの事実。tip は作業ブランチのリモートの先端（読めなければ null）、runs はチケットの見直しの Run を開始の順に。
 * local はコードのリモートがなく、tip がローカルの先端であること（git/facts.ts の reviewTip。条件の文の言い方だけを変える）
 */
export interface ReviewFacts {
  tip: BranchTip | null;
  runs: readonly ReviewRun[];
  local?: boolean;
}

/**
 * 品質ゲートの判定に使う事実。段と場面が判定しない条件の事実は読まず（gateReads）、空の値（acceptance は []、
 * review は tip: null と runs: []、latest と base は null）で渡す。判定はその事実を見ない
 */
export interface GateFacts {
  ticket: string;
  /** チケットの段（gate。ないときは high） */
  level: GateLevel;
  scene: GateStage;
  /** チケットに記録した PR の番号（gh で読めなかったときに、結果の pr に出す） */
  recordedPr: number | null;
  /** 作業ブランチを切った時刻（修正ループの回数を数え始める時刻） */
  branchAt: string | undefined;
  pr: PrFact;
  /** mergeable が UNKNOWN の間に待って読み直した時間の合計（ミリ秒。mergeableRereadDelay）。待たなければ 0 か省略 */
  mergeableWaitedMs?: number;
  /** 受け入れ条件の項目（チケットの本文から） */
  acceptance: ReadonlyArray<{ index: number; checked: boolean }>;
  review: ReviewFacts;
  /** 作業ブランチの最新のコミット（リモートがあればリモートの先端）。読めなければ null */
  latest: string | null;
  /** base の今の先端を latest が含むか。latest を読めないときは読まない（null） */
  base: BaseFact | null;
  /** PR を使わない形のマージの前だけ：latest を base に手元でマージできるか。ほかの形・latest を読めないときは読まない（null か省略） */
  localMerge?: LocalMergeFact | null;
  /**
   * この場面の検証が、コマンドを回すものか（model/verify.ts の resolveScene が assigned）。回さない（割り当てがないので通す・
   * 設定を読めないので通さない）なら時間がかからないので、ほかの条件によらず判定する
   */
  verifyRuns: boolean;
}

/** 検証のほかの条件を決めた結果（1 段目） */
export interface GateDraft {
  ticket: string;
  scene: GateStage;
  gate: GateLevel;
  pr: number | null;
  sha: string | null;
  /** 検証のほかの条件（判定する順） */
  conditions: GateCondition[];
  /**
   * 検証の扱い。out_of_scope は段が判定しない（free）、judge は判定する（回すか、覚えた結果を使う）、
   * not_run はほかの条件を満たさないので回さない
   */
  verify: "out_of_scope" | "judge" | "not_run";
}

/**
 * 段と場面が判定に使う事実（どれを読むか）。集める側（gate.ts）と決める側が同じ表を使う。
 * 受け入れ条件は、PR を出す前は付けられない項目の理由を PR の本文に書けばよいので見ない。
 * 最新のコミット（latest）は head と base の条件に使い、見直しも検証も判定しない free では比べない。
 * base の今の先端（base）は、検証が見るのを base に入る形にするための条件なので、検証を判定する段のマージの前だけ読む。
 * PR を使わない形（local）のマージの前は、段によらず最新のコミットを読み、手元でマージできるか（localMerge）も読む：
 * dg merge がそのコミットを base に squash するので、free でも固定する先端と衝突の判定が要る（PR を使う形は gh が両方を持つ）
 */
export function gateReads(
  level: GateLevel,
  stage: GateStage,
  local = false,
): { acceptance: boolean; review: boolean; latest: boolean; base: boolean; localMerge: boolean } {
  const scope = gateScopeOf(level);
  const localMerge = local && stage === "merge";
  return {
    acceptance: stage === "merge" && scope.acceptance,
    review: scope.review,
    latest: stage === "merge" && (scope.review || scope.verify || localMerge),
    base: stage === "merge" && scope.verify,
    localMerge,
  };
}

/**
 * 見直しが作業ブランチのリモートの先端（tip）を見直したか（t763）。見直した SHA（Run の head）があれば先端の SHA と同じか、
 * なければ（この項目より前の Run・読めなかった Run）見直しの開始が先端のコミットの時刻より後か（push した時刻は Git に残らないので近似）。
 * SHA で比べるのは、見直しの前に作って後で push したコミット・時計のずれ・古いコミットへの force-push を時刻では見分けられないため。
 * 先端が base を取り込んだだけのマージコミット（2 回以上の取り込みの連なりも。tip.merge から mergedBaseOnto が決める）なら、取り込む前の先端の見直しも数える：
 * 取り込んだのは base に入った変更だけで、見直した変更は変わっていないため（RN-10）。
 * dg gate の review と dg next の段階が同じ関数で判定する
 */
export function reviewedTip(run: Pick<Run, "head" | "started_at">, tip: BranchTip): boolean {
  if (run.head === undefined) return run.started_at >= tip.at;
  return run.head === tip.sha || run.head === mergedBaseOnto(tip.merge);
}

/**
 * 修正ループの回数：このブランチ（branch_at より後）の見直しのうち、結果に重い指摘が出た回の数。
 * 実行中でも結果を記録した見直しは数える（dg gate の fix_rounds と dg next の段階が同じ数を使う）
 */
export function heavyReviewRounds(
  runs: ReadonlyArray<Pick<Run, "step" | "started_at" | "review">>,
  branchAt: string | undefined,
): number {
  const since = branchAt ?? "";
  return runs.filter(
    (r) =>
      r.step === REVIEW_STEP && r.started_at >= since && r.review !== null && r.review.heavy > 0,
  ).length;
}

/** PR の条件（pr）。マージの前は draft も満たさない。PR を使わない形（not_used）では呼ばない */
function prCondition(pr: Exclude<PrFact, { kind: "not_used" }>, stage: GateStage): GateCondition {
  const unmet = (detail: string): GateCondition => ({ id: "pr", ok: false, detail });
  if (pr.kind === "no_selector") return unmet("The ticket has neither a PR nor a work branch");
  if (pr.kind === "unreadable") return unmet(`Cannot check the PR: ${pr.reason}`);
  if (pr.kind === "missing") return unmet(`No PR (${pr.selector})`);
  const { number, state, isDraft } = pr.pr;
  if (state !== "OPEN") return unmet(`PR #${number} is not open (${state})`);
  if (stage === "merge" && isDraft) return unmet(`PR #${number} is still a draft`);
  return { id: "pr", ok: true, detail: `PR #${number} is open${isDraft ? " (draft)" : ""}` };
}

function acceptanceCondition(items: GateFacts["acceptance"]): GateCondition {
  const unchecked = items.filter((i) => !i.checked).map((i) => i.index);
  return {
    id: "acceptance",
    ok: unchecked.length === 0,
    detail:
      unchecked.length === 0
        ? `All ${items.length} acceptance criteria are marked`
        : `Acceptance criteria ${unchecked.join(", ")} are not marked`,
  };
}

/**
 * 見直しの条件（review）：リモートの先端を見直した最後の見直しが、閉じていて通っている。
 * コードのリモートがない（local）ときはローカルの先端と比べ、文は push の代わりに最新のコミットと言う
 */
function reviewCondition({ tip, runs, local = false }: ReviewFacts): GateCondition {
  const unmet = (detail: string): GateCondition => ({ id: "review", ok: false, detail });
  const what = local ? "the latest commit" : "the last push";
  const tipName = local ? "local tip" : "remote tip";
  if (tip === null) return unmet(`Cannot read the ${tipName} of the work branch (${what})`);
  // 先端と比べる（見直した SHA があれば SHA、なければ先端のコミットの時刻。base を取り込んだだけの先端なら
  // 取り込む前の先端の見直しも。reviewedTip）
  const latest = runs.filter((r) => reviewedTip(r, tip)).at(-1);
  if (!latest)
    return unmet(`No review of ${what} (${tipName} ${short(tip.sha)}, committed at ${tip.at})`);
  if (latest.finished_at === null) return unmet(`Review ${latest.id} of ${what} has not finished`);
  if (latest.result !== "success")
    return unmet(`Review ${latest.id} of ${what} closed as ${latest.result}`);
  if (latest.review === null)
    return unmet(`The result of review ${latest.id} is not recorded (dg run review-result)`);
  if (!latest.review.passed)
    return unmet(`Review ${latest.id} did not pass (${latest.review.heavy} heavy findings)`);
  // 取り込む前の先端の見直しを数えたときは、どのコミットの見直しかを出す
  const head = latest.head;
  return {
    id: "review",
    ok: true,
    detail:
      head !== undefined && head !== tip.sha
        ? `Review ${latest.id} of ${short(head)} passed, and ${what} (${tipName} ${short(tip.sha)}) only merged base into it`
        : `Review ${latest.id} of ${what} passed`,
  };
}

function fixRoundsCondition(runs: readonly ReviewRun[], branchAt: string | undefined) {
  const rounds = heavyReviewRounds(runs, branchAt);
  const ok = rounds <= FIX_ROUNDS_LIMIT;
  const condition: GateCondition = {
    id: "fix_rounds",
    ok,
    detail: ok
      ? `${rounds} review rounds found heavy findings (limit ${FIX_ROUNDS_LIMIT})`
      : `${rounds} review rounds found heavy findings, which exceeds the limit of ${FIX_ROUNDS_LIMIT}. Ask the human whether to continue`,
  };
  return condition;
}

/**
 * mergeable が UNKNOWN の間、PR を読み直す前に待つ時間（ミリ秒）。長さが読み直しの回数の上限で、合計が待つ上限。
 * push の直後は GitHub が mergeable を計算中で UNKNOWN を返し、base を取り込んで push した直後の dg pr merge が止まっていた（t1192）
 */
export const MERGEABLE_REREAD_DELAYS_MS: readonly number[] = [1000, 2000, 3000, 4000];

/**
 * 読んだ PR の事実を、待ってから読み直すか。読み直すなら待つ時間（ミリ秒）を、読み直さないなら null を返す。
 * 読み直すのは、mergeable を判定する（for merge）・開いていて draft でない PR の mergeable が UNKNOWN で、
 * 読み直した回数（rereads）が上限（delays の長さ）に届かない間だけ。PR を読めない・閉じた・draft の PR は、
 * 待っても pr の条件で落ちるので待たない。上限まで UNKNOWN のままなら、mergeable はその値のまま満たさない
 */
export function mergeableRereadDelay(
  stage: GateStage,
  pr: PrFact,
  rereads: number,
  delays: readonly number[] = MERGEABLE_REREAD_DELAYS_MS,
): number | null {
  if (stage !== "merge" || pr.kind !== "read") return null;
  const { state, isDraft, mergeable } = pr.pr;
  if (mergeable !== "UNKNOWN" || state !== "OPEN" || isDraft) return null;
  return delays[rereads] ?? null;
}

/** base と衝突しない（mergeable）。PR を読めなければ満たさない。waitedMs は UNKNOWN の間に待った時間 */
function mergeableCondition(pr: PrFact, waitedMs = 0): GateCondition {
  if (pr.kind !== "read")
    return {
      id: "mergeable",
      ok: false,
      detail: "Cannot read the PR, so conflicts cannot be checked",
    };
  const { mergeable } = pr.pr;
  // 待ったことを書くのは UNKNOWN のままのときだけ。待つ間に CONFLICTING などに決まったなら「まだ」は誤り
  const waited =
    waitedMs > 0 && mergeable === "UNKNOWN"
      ? `; it was still ${mergeable} after waiting ${waitedMs / 1000} s and reading again`
      : "";
  return {
    id: "mergeable",
    ok: mergeable === "MERGEABLE",
    detail:
      mergeable === "MERGEABLE"
        ? "No conflict with base"
        : `mergeable is ${mergeable} (there is a conflict, or it is still being computed${waited}. Wait a moment and check again)`,
  };
}

/**
 * PR を使わない形の mergeable：作業ブランチの最新のコミットを、base の今の先端に手元で衝突なしにマージできる（t1242）。
 * gh の mergeable の代わりで、dg merge が同じマージの結果を squash のコミットにする。最新のコミットか base を読めなければ満たさない
 */
function localMergeableCondition(
  latest: string | null,
  merge: LocalMergeFact | null,
): GateCondition {
  const unmet = (detail: string): GateCondition => ({ id: "mergeable", ok: false, detail });
  if (latest === null)
    return unmet(
      "Cannot read the latest commit of the work branch, so conflicts cannot be checked",
    );
  if (merge === null || merge.kind === "unreadable")
    return unmet(
      `Cannot read the current tip of base, so conflicts cannot be checked${merge ? ` (${merge.reason})` : ""}`,
    );
  return merge.clean
    ? {
        id: "mergeable",
        ok: true,
        detail: `The latest commit of the work branch (${short(latest)}) merges into the current tip of base (${short(merge.base)}) with no conflict`,
      }
    : unmet(
        `The latest commit of the work branch (${short(latest)}) conflicts with the current tip of base (${short(merge.base)}). Merge base into the work branch, resolve the conflict, commit, and judge again`,
      );
}

/**
 * PR の先端は、見直しと検証が判定したブランチの最新のコミット（リモートの先端）と同じでなければならない（t750）。
 * 違えば判定していないコミットをマージすることになるので通さない
 */
function headCondition(pr: PrGateFacts, latest: string): GateCondition {
  const same = pr.head === latest;
  return {
    id: "head",
    ok: same,
    detail: same
      ? `PR #${pr.number}'s head ${short(latest)} is the latest commit of the work branch`
      : pr.head === undefined
        ? `Cannot read the head commit of PR #${pr.number} from gh, so it cannot be compared with the work branch`
        : `PR #${pr.number}'s head ${short(pr.head)} is not the latest commit of the work branch (${short(latest)}). Push or fetch so they match, then judge again`,
  };
}

/**
 * 作業ブランチの最新のコミットは、base の今の先端を含まなければならない（t1152）。検証（verify）が見るのは作業ブランチの先端だけで、
 * 先端を切った後に base に入った変更との組み合わせ（マージして base に入る形）は見ていない。含んでいれば、先端で通った検証は
 * base に入る形で通っている。含まないときの次の手は base を取り込んで push し直すことで、取り込んだ先端で検証を回し直す
 * （取り込んだだけのマージコミットなら、前の見直しは数えたまま。reviewedTip）。マージした後の検証はしない。
 * 統合チケットは、含まなくても満たす場合がある（promoteBaseMet）
 */
function baseCondition(base: BaseFact | null, latest: string, afterCheck = false): GateCondition {
  if (base === null || base.kind === "unreadable")
    return {
      id: "base",
      ok: false,
      detail: `Cannot read the current tip of base, so it cannot be compared with the work branch${base ? ` (${base.reason})` : ""}`,
    };
  const lacks = `The latest commit of the work branch (${short(latest)}) does not contain the current tip of base (${short(base.sha)}${afterCheck ? "; base moved while the verification ran" : ""})`;
  if (base.contained)
    return {
      id: "base",
      ok: true,
      detail: `The latest commit of the work branch (${short(latest)}) contains the current tip of base (${short(base.sha)})`,
    };
  if (base.promote === undefined)
    return {
      id: "base",
      ok: false,
      detail: `${lacks}, so the verification has not seen what the merge would put on base. Merge base into the work branch, push, and judge again (the verification runs on the new tip; a merge commit that only brings base in keeps the review)`,
    };
  const { promote } = base;
  // 統合チケットの作業ブランチ（from）には直に merge も push もしない（model/promote.ts）ので、次の手は dg next の手順に任せる
  const bring =
    "Bring base into the branch through a pull request into it (dg next of the ticket gives the steps), and judge again";
  if (promoteBaseMet(promote))
    return {
      id: "base",
      ok: true,
      detail: `${lacks}, but base has no commit of its own that the branch lacks (only merge commits), and merging the branch into base gives the tree of ${short(latest)}, so the verification of that commit has seen what the merge puts on base (a promote ticket)`,
    };
  return {
    id: "base",
    ok: false,
    detail:
      promote.kind === "unreadable"
        ? `${lacks}, and what base has that the branch lacks cannot be read (${promote.reason}), so the verification cannot be said to have seen what the merge would put on base. ${bring}`
        : promote.ownCommits > 0
          ? `${lacks}, and base has ${promote.ownCommits} commit(s) of its own that the branch lacks (merge commits not counted), so the verification has not seen what the merge would put on base. ${bring}`
          : `${lacks}. Base has only merge commits that the branch lacks, but merging the branch into base ${promote.merge === "differs" ? `does not give the tree of ${short(latest)} (a merge commit on base carries changes of its own)` : "conflicts or could not be made"}, so the verification has not seen what the merge would put on base. ${bring}`,
  };
}

/**
 * 統合チケットの作業ブランチ（from）が base（to）の今の先端を含まなくても、base の条件を満たすか（t1346）。満たすのは次の 2 つが
 * どちらも成り立つとき：
 * - to に、from にないマージコミットでないコミットがない（ownCommits が 0）。前の統合がマージコミットで入った後の to は、from に
 *   ないコミットがそのマージコミットだけなので、2 回目からの統合で from が to の先端を含むことはない。to に自分の変更（hotfix など）が
 *   あれば、今までどおり to を from に入れる（dg next の手順）
 * - from を to にマージした結果の tree が、from の先端の tree と同じ（merge が same）。検証が見たのは from の先端なので、マージで
 *   to に入るものがそれと同じ中身なら、検証は to に入る形を見ている
 * コミットの種類だけで決めないのは、マージコミットが自分の変更を持てるため：競合を手で解いたマージ・手で変更を足したマージ・
 * from でないブランチのマージ（そのブランチのコミットが from から届けば、マージコミットしか残らない）は、どれも ownCommits が 0 の
 * まま to を from と違う中身にする。tree を比べれば、マージコミットの親を 1 つずつ調べなくても、そのどれも落とせる。
 * tree だけで決めないのは、to に自分のコミット（hotfix など）が残っていても、同じ変更が別の形（cherry-pick・squash）で from に
 * あれば通ってしまうため：to の自分のコミットが from に戻らないままになり、統合のマージコミットで残す to と from の履歴の
 * 対応がずれていく。to の自分のコミットは、先に from に入れる（人の決定）。読めない事実は満たさない
 */
export function promoteBaseMet(read: PromoteBaseRead): boolean {
  return read.kind === "read" && read.ownCommits === 0 && read.merge === "same";
}

/**
 * 作業ブランチの先端が base の条件を満たすか：base の今の先端を含むか、統合チケットで promoteBaseMet が真。
 * 品質ゲートの base の条件と、dg next の ready の前の取り込みの手（next.ts の mergesBaseBeforeReady）が同じ関数で決める
 */
export function baseMet(base: {
  contained: boolean;
  promote?: PromoteBaseRead | undefined;
}): boolean {
  return base.contained || (base.promote !== undefined && promoteBaseMet(base.promote));
}

/** PR を使わない形で、作業ブランチの最新のコミットを読めなかったときの base の条件（比べる相手がないので満たさない） */
function unreadLatestCondition(): GateCondition {
  return {
    id: "base",
    ok: false,
    detail:
      "Cannot read the latest commit of the work branch, so it cannot be compared with the current tip of base",
  };
}

/**
 * 検証の後に base の今の先端を読み直すか。検証を回すと分単位の時間がかかり、その間に別の PR が base に入ると、
 * 1 段目が検証の前に読んだ base の事実は古くなる（並行のチケット・--auto）。この判定で検証を回し、1 段目が base を満たすとしたときだけ
 * 読み直す（覚えた結果を使ったときは時間が空いていないので読み直さず、fetch を増やさない）
 */
export function rereadsBase(draft: GateDraft, check: VerifyOutcome): boolean {
  return check.ran === true && draft.conditions.some((c) => c.id === "base" && c.ok);
}

/**
 * 検証のほかの条件を決め、検証を回すかを返す（1 段目）。gh・Git が読めなかった事実の条件は満たさないとする（判定できないものを通さない）。
 * 判定する条件はチケットの段（TK-9）で決まる。high はすべて、low は見直し（review・fix_rounds）を除き、
 * free は pr と（マージの前の）mergeable だけ。判定しない条件は conditions に出さない。
 * PR を使わない形は、pr と head を判定せず、マージの前の mergeable を手元のマージで判定する（段によらない）。
 * waived は、人の承認で越える条件（dg pr merge --approved-by だけが渡す。t884）。判定は変えず（満たさない条件は ok: false のまま返す）、
 * 検証を回すかだけに使う：ほかの満たさない条件がすべて越えられるなら、検証を「回さなかった」で落とさずに回す
 * （検証が一覧になければ、検証は実際に通らなければならないため。一覧にあっても、通ったかどうかを PR に残す記録を事実にするため）
 */
export function judgeBeforeCheck(
  facts: GateFacts,
  waived: ReadonlySet<GateConditionId> = new Set(),
): GateDraft {
  const stage = facts.scene;
  // PR を使わない形では、PR が開いていること（pr）と PR の先端（head）を判定せず、衝突（mergeable）は手元で判定する。
  // ほかの条件は同じ事実で同じに決める
  const pr = facts.pr.kind === "not_used" ? null : facts.pr;
  const reads = gateReads(facts.level, stage, pr === null);
  const conditions: GateCondition[] = pr ? [prCondition(pr, stage)] : [];
  if (reads.acceptance) conditions.push(acceptanceCondition(facts.acceptance));
  // 見直しは段が判定するときだけ（high）
  if (reads.review)
    conditions.push(
      reviewCondition(facts.review),
      fixRoundsCondition(facts.review.runs, facts.branchAt),
    );
  if (stage === "merge") {
    conditions.push(
      pr
        ? mergeableCondition(pr, facts.mergeableWaitedMs)
        : localMergeableCondition(facts.latest, facts.localMerge ?? null),
    );
    // 最新のコミットを読めないときは、見直し（review）と検証（verify）が別の条件で落ちるので比べない。
    // free は見直しも検証も判定しないので比べず、マージは判定した PR の先端（sha）に固定する
    if (reads.latest && pr?.kind === "read" && facts.latest !== null)
      conditions.push(headCondition(pr.pr, facts.latest));
    // base の今の先端を含むか。最新のコミットを読めないときは head と同じく比べない。
    // PR を使わない形では、PR の事実がなくても最新のコミットを読むので、読めなければここで満たさないとする
    // （PR のある形は pr の条件が落とすが、この形には落とす条件がほかにない）
    if (reads.base && (facts.latest !== null || !pr))
      conditions.push(
        facts.latest !== null ? baseCondition(facts.base, facts.latest) : unreadLatestCondition(),
      );
  }
  // 場面の検証。free は回さない。時間がかかるので、ほかの条件をすべて満たしたときだけ回す
  // （コマンドを回さない場面は時間がかからないので、いつでも判定する）
  const verify = !gateScopeOf(facts.level).verify
    ? "out_of_scope"
    : !facts.verifyRuns || conditions.every((c) => c.ok || waived.has(c.id))
      ? "judge"
      : "not_run";
  const read = pr?.kind === "read" ? pr.pr : undefined;
  return {
    ticket: facts.ticket,
    scene: stage,
    gate: facts.level,
    pr: read?.number ?? facts.recordedPr,
    // PR を使わない形の先端は、判定した作業ブランチの最新のコミット
    sha: pr ? (read?.head ?? null) : facts.latest,
    conditions,
    verify,
  };
}

/**
 * 1 段目の結果に検証の結果を入れて結論を出す（2 段目）。check は、1 段目が judge を返したときに回した検証の結果
 * （ほかのときは渡さない）。baseAfterCheck は、検証の後に読み直した base の事実と比べた最新のコミット（rereadsBase が真のときだけ渡す）で、
 * 1 段目の base の条件をこれで決め直す：検証の間に base が進んでいれば満たさない（通った検証の結果は、そのコミットの結果として残す）
 */
export function concludeGate(
  draft: GateDraft,
  check?: VerifyOutcome,
  baseAfterCheck?: { latest: string; base: BaseFact },
): StageGateView {
  const conditions = draft.conditions.map((c) =>
    c.id === "base" && baseAfterCheck
      ? baseCondition(baseAfterCheck.base, baseAfterCheck.latest, true)
      : c,
  );
  if (draft.verify === "judge") {
    if (!check) throw new Error("The verification was to be judged, but no result was given");
    conditions.push(verifyCondition(check));
  } else if (draft.verify === "not_run")
    conditions.push({
      id: "verify",
      ok: false,
      detail: `The other conditions are not met, so the verification of the ${draft.scene} scene was not run`,
      not_run: true,
    });
  return {
    ticket: draft.ticket,
    scene: draft.scene,
    gate: draft.gate,
    pr: draft.pr,
    sha: draft.sha,
    passed: conditions.every((c) => c.ok),
    conditions,
  };
}

/**
 * 人の承認で越える条件。承認（approved。dg pr merge --approved-by の人）があるマージだけが APPROVAL_OVERRIDES の条件を越え、
 * 承認がなければ何も越えない（--auto でも越えない）。ready は越えない（満たさないまま出すのは人が gh を打つ）
 */
export function waivedBy(stage: GateStage, approved: boolean): ReadonlySet<GateConditionId> {
  return new Set<GateConditionId>(stage === "merge" && approved ? APPROVAL_OVERRIDES : []);
}

/**
 * dg pr ready・dg pr merge がゲートの結果から進むか止めるか。進むときは越えた条件（overridden）、
 * 止めるときは満たさない条件と理由の行（failed）と、承認があっても越えられない条件（blocking）
 */
type GatePassage =
  | {
      proceed: true;
      /** 進める PR の番号。PR を使わない形（local）では記録した番号か null */
      pr: number | null;
      /** 判定した PR の先端。merge で進むときは null にならない */
      sha: string | null;
      overridden: GateConditionId[];
    }
  | { proceed: false; failed: string[]; blocking: string[] };

/**
 * ゲートの結果から、越えた条件と止める条件を出す。waived（waivedBy）の条件は満たさなくても越え、ほかの満たさない条件が
 * 1 つでもあれば止める。PR（pr）・衝突（mergeable）・先端（head と sha）・base の取り込み（base）は、承認があっても越えない（t884）。
 * マージは判定した先端に固定するので、先端が読めなければ止める（ready は固定しないので先端は要らない。t750）。
 * PR を使わない形（opts.local）は PR の番号を要らない：ゲートが pr の条件を作業ブランチの有無で判定し、進めるのは gh でなく
 * チケット（dg ready）と手元のマージ（dg merge。判定した作業ブランチの先端 sha を squash する）
 */
export function gatePassage(
  gate: GateView,
  waived: ReadonlySet<GateConditionId>,
  opts: { local?: boolean } = {},
): GatePassage {
  const unmet = gate.conditions.filter((c) => !c.ok);
  const overridden = unmet.filter((c) => waived.has(c.id)).map((c) => c.id);
  const unpinned = gate.scene === "merge" && gate.sha === null;
  if (overridden.length === unmet.length && (gate.pr !== null || opts.local === true) && !unpinned)
    return { proceed: true, pr: gate.pr, sha: gate.sha, overridden };
  const failed = unmet.map((c) => `${c.id}: ${c.detail}`);
  // 承認があっても越えられない条件（承認がないときは、承認を得ても残る条件を案内に出す）
  const overridable = new Set<GateConditionId>(APPROVAL_OVERRIDES);
  const blocking: string[] = unmet.filter((c) => !overridable.has(c.id)).map((c) => c.id);
  // free は head の条件を判定しないので、先端が読めなかったときは理由を足す（落とした理由が空にならないように）。
  // PR を使わない形は、先端を読めなければ mergeable の条件が満たさないので足さない
  if (unpinned && opts.local !== true && !gate.conditions.some((c) => c.id === "head")) {
    failed.push(
      "head: cannot read the PR head commit from gh, so the merge cannot be pinned to the judged commit",
    );
    blocking.push("head");
  }
  return { proceed: false, failed, blocking };
}

/**
 * GATE_FAILED の detail の、満たさないまま進める道の案内。ready は人が gh を打つ。merge は人に聞き、承認されたら agent が
 * --approved-by でマージする（越えられるのは APPROVAL_OVERRIDES の条件。t884）。
 * blocking は、承認があっても越えられない満たさない条件。
 * PR を使わない形（local）の ready は gh の代わりにチケットを進めるので、満たさないまま進めるのは人が ticket move で review にする
 */
function proceedHint(
  ticketId: string,
  stage: GateStage,
  blocking: readonly string[],
  local: boolean,
): string {
  const command = local ? `dg ${stage}` : `dg pr ${stage}`;
  const outside = local ? "merge it with git outside dg" : "run gh pr merge";
  if (stage === "ready")
    return `Proceeding without meeting it (the review cannot be started, the fix loop went past its limit, or a human set the count) is a human decision, so ask a human to ${local ? `move the ticket with dg ticket move ${ticketId} review` : "run gh pr ready"} (dg guide review)`;
  if (blocking.length > 0)
    return `A person's approval does not override ${blocking.join(", ")} (${local ? NEVER_OVERRIDDEN_LOCAL : NEVER_OVERRIDDEN}), so resolve them first. Do not ask a person to ${outside}`;
  return `Merging without meeting it is a human decision, and it always needs a person's approval (fixed in Core; neither the config nor workflow.yaml changes it, and a flow that goes ahead without asking does not skip it): show a person these unmet conditions and ask whether to merge anyway. Only when the person approves, run ${command} ${ticketId} --approved-by human (the approval overrides ${APPROVAL_OVERRIDES.join(", ")}). Do not ask a person to ${outside}, and never pass --approved-by without a person's approval`;
}

/**
 * 止めるとき（gatePassage の proceed: false）の GATE_FAILED の文（message）と、満たさない条件と進め方の案内（detail）。
 * opts.local は PR を使わない形で、gh の代わりに dg ready・dg merge の名前で案内する
 */
export function gateFailure(
  gate: Pick<StageGateView, "ticket" | "scene">,
  stopped: { failed: readonly string[]; blocking: readonly string[] },
  opts: { local?: boolean } = {},
): { message: string; detail: string } {
  const { ticket, scene: stage } = gate;
  const local = opts.local === true;
  const stopsWhat = local
    ? stage === "ready"
      ? `${ticket} is not moved to review`
      : "the work branch is not merged"
    : `gh pr ${stage} is not called`;
  return {
    message: `${ticket} does not meet the quality gate (dg gate ${stage} ${ticket}), so ${stopsWhat}`,
    detail: `${stopped.failed.join("\n")}\n${proceedHint(ticket, stage, stopped.blocking, local)}. If the level of the ticket does not fit the change, a person changes it with dg ticket update ${ticket} --gate <level> (only a person can lower it; an agent's call is rejected), then run ${local ? `dg ${stage}` : `dg pr ${stage}`} again`,
  };
}
