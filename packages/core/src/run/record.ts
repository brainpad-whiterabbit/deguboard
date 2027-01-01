// Run の記録（requirements.md 5.9・RN-3・RN-6・SY-5・EX-2、ADR-029）。
//   - 実行中の Run は deguboard-local/runs/<id>.json に、runs/ と同じスキーマ（finished_at・result は null）で置く。Git には入れない
//   - finish で runs/<id>.json（完了時の集計）を書き、実行中の記録を消す。チケットの操作に付随して閉じるとき（RN-6）は
//     closeRun をその操作の書き込みの中で呼び、同じコミットに入れる
//   - 集計のある実行中の記録は閉じた Run として扱う（実行中の一覧に出さない）。閉じた処理のほかが記録を消すのは、集計を
//     コミットし終えた後だけ（running-judge.ts）。集計を書いてからコミットまでの間に消すと、続く処理が例外で終わって
//     集計が消えたとき（push の拒否でコミットを捨ててやり直す書き込みなど）、閉じ直す元がなくなる
//   - 同じチケットと step の二重の start は、deguboard-local/locks/ のロックの中で実行中の記録を見て拒否する
//   - チケットの frontmatter には書き足さない。チケットの Run は Run の ticket から引く（書き足すと Run のたびにチケットが衝突する）
//   - 見直しの指摘の一覧は Run に書かず、データのブランチの reviews/<ticket>.yaml に置く（review-list.ts）。ここには回と Run の結び付きだけを置く
//   - 会話記録のパスは Run に書かず、deguboard-local/transcripts/<id>.json に置く（RN-3）。ホームのパスとユーザ名を含み、
//     別のマシンでは読めないので Git に入れない。閉じた後の run refresh も同じファイルから数えるので、Run を閉じても消さず、
//     終了の時刻（finished_at）から TRANSCRIPT_RETENTION_DAYS を過ぎたものと Run のない ID のものを sync と run prune-transcripts が消す

import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import { committedFiles, writeInProgress } from "../git/committed.js";
import { withLock } from "../git/lock.js";
import type { GitRepo } from "../git/repo.js";
import { withWrite, type WriteContext, type WriteOutcome } from "../git/write.js";
import { toIsoDateTime } from "../model/common.js";
import type { TicketId } from "../model/id.js";
import {
  emptyUsage,
  isRunId,
  newRunId,
  runSchema,
  waitedSeconds,
  type Run,
  type RunId,
  type RunResult,
  type RunReview,
  type RunTools,
  type RunUsage,
  type WaitInterval,
} from "../model/run.js";
import { createDoc, readDoc, type Doc } from "../storage/documents.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { pathExists } from "../storage/exists.js";
import type { Issue } from "../storage/issue.js";
import { DIRS, runPath, TRANSCRIPTS_DIR, transcriptPath } from "../storage/paths.js";
import type { Store } from "../storage/store.js";
import { judgeRunning } from "./running-judge.js";

/**
 * 書く先の見直しの Run がまだないときに置く、保留の見直しの結果（deguboard-local/reviews/<ticket>.json。RN-9）。
 * 前景で起動した見直し役は、動いている間に Run がない（フックが終わった後に開いて閉じる）。フックが見直しの Run を閉じるとき、
 * その Run の開始より後に置いた結果を結び付けて消す。Git には入れない。
 * 結び付ける側は、読む（readPendingReview）→ Run に書く → 消す（dropPendingReview）の順にする。先に消すと、書く途中の失敗
 * （ロックを取れないなど）で結果がどこにも残らない。書いた後、消す前に止まったやり直しは、Run に結果があるので書かずに消すだけになる
 */
const REVIEWS_DIR = "reviews";

export interface PendingReview {
  review: RunReview;
  /** 置いた時刻（ISO） */
  at: string;
}

const pendingReviewPath = (repo: Pick<GitRepo, "localDir">, ticket: TicketId) =>
  path.join(repo.localDir, REVIEWS_DIR, `${ticket}.json`);

/** 保留の見直しの結果を置く（同じチケットの前の保留は置き換える） */
export async function putPendingReview(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  pending: PendingReview,
): Promise<void> {
  const file = pendingReviewPath(repo, ticket);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(pending)}\n`);
}

/**
 * 保留の見直しの結果を取り出して消す。since（Run の開始）より前に置いたものは前の回のものなので、使わずに消す。
 * 保留はチケットごとに 1 つで、同じチケットの前景の見直し役を並べて動かすことは扱わない
 */
export async function takePendingReview(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  since: string,
): Promise<RunReview | undefined> {
  const pending = await readPendingReview(repo, ticket, since);
  if (pending) await dropPendingReview(repo, ticket, pending);
  return pending?.review;
}

/**
 * 保留の見直しの結果を、消さずに読む（置いた時刻も返す）。since より前に置いた前の回の保留は、使わないのでここで消す。
 * 読んだ結果は、Run に書き終えた呼び出し側が dropPendingReview で消す
 */
export async function readPendingReview(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  since: string,
): Promise<PendingReview | undefined> {
  const file = pendingReviewPath(repo, ticket);
  let pending: PendingReview;
  try {
    pending = JSON.parse(await readFile(file, "utf8")) as PendingReview;
  } catch {
    return undefined;
  }
  if (typeof pending?.at !== "string" || pending.at < since || !pending.review) {
    await unlink(file).catch(() => undefined);
    return undefined;
  }
  return pending;
}

/**
 * readPendingReview で読んだ保留の見直しの結果を消す。読んだ後に別の結果に置き換わっていれば消さない
 * （Run に書いていない新しい結果を捨てない）
 */
export async function dropPendingReview(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  read: PendingReview,
): Promise<void> {
  const file = pendingReviewPath(repo, ticket);
  let current: unknown;
  try {
    current = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return;
  }
  if (JSON.stringify(current) !== JSON.stringify(read)) return;
  await unlink(file).catch(() => undefined);
}

/**
 * 見直しの回と Run の結び付き（run review-result）の置き場所：deguboard-local/review-findings/<ticket>.json。見直しの回ごとに 1 つ置き、回の順に並べる。
 * ここに置くのは、このマシンでだけ意味のあるもの：どの Run の回か（保留なら null）、結果を書いたセッション、見直した先端の SHA、数。
 * 指摘の一覧はデータのブランチに置き（review-list.ts）、回の時刻（at）で結び付ける。v1.6.0 以前の版は一覧（findings・handed）も
 * ここの回に置いたので、手元の回に残っていることがある。今の版は使わない。
 * Git の Run には数と通ったか（review）だけを書き、一覧は書かない。理由：
 *   - Run に写すのは数だけにする（MT-4）。品質ゲートと修正ループの回数（dg gate）も数だけで決まる（RN-9）
 *   - 閉じた Run は書き換えない（RN-4）ので、前景の見直し役のように Run より先に結果が来る形では、Run に一覧を後から足せない
 */
const REVIEW_FINDINGS_DIR = "review-findings";

/** 見直しの 1 回分の記録（Run との結び付き） */
export interface ReviewRound {
  /** 書いた見直しの Run。Run がまだなく保留にしたときは null */
  run: RunId | null;
  /** 置いた時刻（ISO）。データのブランチの一覧の回と同じ時刻 */
  at: string;
  review: RunReview;
  /**
   * 結果を書いたセッション（run review-result の sessionOf）。保留から書く見直しの記録の session に写し、前景の見直し役が返ったときに
   * 起動のフックが同じセッションの記録だけを引き取る（t701）。分からなければ省く。この項目より前の回にもない
   */
  session?: string;
  /**
   * 保留の回を書いたときの作業ブランチのローカルの先端の SHA（t763）。保留から書く見直しの記録の head に写す。
   * Run に書いた回・読めなかった回・この項目より前の回にはない
   */
  head?: string;
}

export interface StoredReviewRounds {
  ticket: TicketId;
  /** 見直しの回。置いた順（末尾が最新）。同じ Run の回は呼び直したとき置き換える */
  rounds: ReviewRound[];
}

const reviewFindingsPath = (repo: Pick<GitRepo, "localDir">, ticket: TicketId) =>
  path.join(repo.localDir, REVIEW_FINDINGS_DIR, `${ticket}.json`);

/**
 * 見直しの回を読んで書き直す処理（putReviewRound・adoptPendingRounds・linkHeldRounds）を直列にするロックの名前
 * （deguboard-local/locks/review-rounds）。フック・コミットの後の結び付け・run review-result は別のプロセスで同時に動くので、
 * 囲まないと、先に読んだ側が古い内容で上書きし、その間に足した回が消える。
 * ロックを取る順序は「書き込みのロック（git/write.ts の withWriteLock）→ このロック」の 1 つだけにする：
 *   - このロックは末端。持つ間は回のファイルの読み書きだけをし、書き込みのロックも Run のロック（withRunLock）も
 *     やり直しの理由のロックも取らない（取ると、書き込みのロックの中から回を書く側と互いに待ち合って止まる）
 *   - 書き込みのロックの中から呼ぶ経路：run review-result（withWrite の変更の中の putReviewRound・adoptPendingRounds）と、
 *     dg sync の照合（reconcileLocked の中の linkOrphanRounds）
 *   - 書き込みのロックの外から呼ぶ経路：フック（hook.ts の bindPending・adoptReviewRecord）は adoptPendingRounds が返って
 *     このロックを放した後に、外した回の一覧の書き込み（dropAdoptedRounds の withWrite）を始める。dg pr ready と dg ready の
 *     linkOrphanRounds は、記録の書き込み（withWrite）が終わった後に呼ぶ
 * 読むだけの処理（readReviewRounds・heldRoundsToDrop）はロックを取らない。書き込みは原子的（writeFileAtomic）なので、
 * 書きかけを読むことはない。
 * ロックを取れないとき（withLock の待ち時間の上限）は GIT_ERROR を投げる。持つのはファイル 1 つの読み書きの間だけで、落ちた持ち主の
 * ロックは withLock がすぐ奪うので、待ちは短い。フックではこの失敗も警告になり（hook-records.ts の recordAroundHook）、
 * 回を書かずに済ませない：結び付けずに Run を閉じると、残った保留の回を同じ見直しとしてもう 1 回数える
 */
const REVIEW_ROUNDS_LOCK = "review-rounds";

async function withReviewRoundsLock<T>(repo: Pick<GitRepo, "localDir">, fn: () => Promise<T>) {
  await mkdir(path.join(repo.localDir, "locks"), { recursive: true });
  return withLock(repo.localDir, REVIEW_ROUNDS_LOCK, fn);
}

/** 回を書く。呼び出し側が回のロック（withReviewRoundsLock）を持つ */
const writeReviewRounds = async (
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  rounds: ReviewRound[],
) => {
  const file = reviewFindingsPath(repo, ticket);
  await mkdir(path.dirname(file), { recursive: true });
  const stored: StoredReviewRounds = { ticket, rounds };
  await writeFileAtomic(file, `${JSON.stringify(stored, null, 2)}\n`);
};

/** 外した回の時刻のうち、残った回のどれとも重ならないもの（データのブランチの一覧から外す回。回は時刻で結び付く） */
const droppedTimes = (before: readonly ReviewRound[], after: readonly ReviewRound[]): string[] => {
  const kept = new Set(after.map((r) => r.at));
  return [...new Set(before.map((r) => r.at).filter((at) => !kept.has(at)))];
};

/**
 * 見直しの 1 回分を置く。同じ Run の回があれば置き換え、なければ末尾に足す。
 * 置き換えで外れた回の時刻を返す（呼び出し側がデータのブランチの一覧からも外す）
 */
export async function putReviewRound(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  round: ReviewRound,
): Promise<string[]> {
  return withReviewRoundsLock(repo, async () => {
    const before = (await readReviewRounds(repo, ticket))?.rounds ?? [];
    const rounds = [...before];
    const same = round.run === null ? -1 : rounds.findIndex((r) => r.run === round.run);
    if (same >= 0) rounds[same] = round;
    else rounds.push(round);
    await writeReviewRounds(repo, ticket, rounds);
    return droppedTimes(before, rounds);
  });
}

/**
 * 見直しの Run に結果を書いた・保留の結果を結び付けたとき、その Run の開始（since）より後に置いた保留の回（run が null）を
 * その Run の回にまとめる（t638）。Run の回がまだなければ最新の保留の回をその Run の回にし、Run の回があればそれを残す
 * （Git の Run の数と同じ回。relink のときは Run の回を最新の保留の回で置き換える）。ほかの保留の回は外す。保留の回を残すと同じ見直しが 2 回になり、
 * 書き直す前の一覧の軽い指摘まで dg pr ready が書く（t637）。外した回の時刻を返す（呼び出し側がデータのブランチの一覧からも外す）
 */
export async function adoptPendingRounds(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  run: RunId,
  since: string,
  options: { relink?: boolean } = {},
): Promise<string[]> {
  return withReviewRoundsLock(repo, async () => {
    const stored = await readReviewRounds(repo, ticket);
    if (!stored) return [];
    const held = (r: ReviewRound) => r.run === null && r.at >= since;
    const latestHeld = stored.rounds.filter(held).at(-1);
    if (!latestHeld) return [];
    // relink：Run の結果を最新の保留で置き換えるとき（t701 の引き取り）は、Run の今の回を外して最新の保留をその Run の回にする。
    // 今の回を残すと 1 つの Run に回が 2 つでき、dg pr ready が置き換えられた古い結果の軽い指摘まで数える（t637 と同じ二重の数え方）
    const relink = options.relink === true;
    const owned = !relink && stored.rounds.some((r) => r.run === run);
    const rounds = stored.rounds
      .filter((r) => !(relink && r.run === run))
      .filter((r) => !held(r) || (!owned && r === latestHeld))
      .map((r) => (r === latestHeld ? { ...r, run } : r));
    await writeReviewRounds(repo, ticket, rounds);
    return droppedTimes(stored.rounds, rounds);
  });
}

/**
 * linkHeldRounds が保留の回を結び付けた後の回（読まない関数）。written は書いた記録（started_at が保留の回の at）。
 * since 以降の保留の回のうち、記録の時刻の回はその Run の回にし、最後の記録までのほかの保留の回は外す
 */
function linkedRounds(
  rounds: readonly ReviewRound[],
  since: string | undefined,
  written: readonly Pick<Run, "id" | "started_at">[],
): ReviewRound[] {
  if (written.length === 0) return [...rounds];
  const runAt = new Map(written.map((w) => [w.started_at, w.id]));
  const last = [...runAt.keys()].sort().at(-1)!;
  const held = (r: ReviewRound) => r.run === null && r.at >= (since ?? "") && r.at <= last;
  return rounds
    .filter((r) => !held(r) || runAt.has(r.at))
    .map((r) => (held(r) ? { ...r, run: runAt.get(r.at)! } : r));
}

/** linkHeldRounds が外す回の時刻（データのブランチの一覧からも外す回）。結び付ける前に、記録を書く書き込みの中で求める */
export async function heldRoundsToDrop(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  since: string | undefined,
  written: readonly Pick<Run, "id" | "started_at">[],
): Promise<string[]> {
  const rounds = (await readReviewRounds(repo, ticket))?.rounds ?? [];
  return droppedTimes(rounds, linkedRounds(rounds, since, written));
}

/**
 * 持ち主のない保留から見直しの記録（capture: none の Run）を書いた後、もとの保留の回をその Run に結び付ける（t700）。
 * written は書いた記録（started_at が保留の回の at）。since（branch_at）以降の保留の回のうち、記録の時刻の回はその Run の回にし、
 * 最後の記録までのほかの保留の回（同じ push の後に書き直された回）は外す（adoptPendingRounds と同じく、残すと同じ見直しを 2 回数える）。
 * 最後の記録より後の保留の回は、書いている間に届いた次の見直しなので残す
 */
export async function linkHeldRounds(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  since: string | undefined,
  written: readonly Pick<Run, "id" | "started_at">[],
): Promise<void> {
  if (written.length === 0) return;
  await withReviewRoundsLock(repo, async () => {
    const stored = await readReviewRounds(repo, ticket);
    if (!stored) return;
    await writeReviewRounds(repo, ticket, linkedRounds(stored.rounds, since, written));
  });
}

/** チケットの見直しの回（このマシンの、Run との結び付き）。なければ（記録なし・別のマシン・読めない）undefined */
export async function readReviewRounds(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
): Promise<StoredReviewRounds | undefined> {
  try {
    const stored = JSON.parse(
      await readFile(reviewFindingsPath(repo, ticket), "utf8"),
    ) as StoredReviewRounds;
    return Array.isArray(stored?.rounds) ? stored : undefined;
  } catch {
    return undefined;
  }
}

/** start と finish の確かめと書き込みを直列にするロックの名前（deguboard-local/locks/runs） */
const RUN_LOCK = "runs";

type RunDirs = Pick<GitRepo, "localDir" | "dataDir">;

/**
 * 書き足す先の手直しの Run がまだないときに置く、保留のやり直しの理由（deguboard-local/retry-reasons/<ticket>.json。RN-8）。
 * 前景で起動した手直しのサブエージェントは、動いている間に Run がない（フックが終わった後に開いて閉じる）。手直しの Run を
 * 閉じる処理（フックと、次の Run の開始・照合・チケットの操作に付随して閉じる run.ts の closeOpenedRun）が、その Run の開始より後に
 * 置いた理由を結び付けて消す（bindPendingRetryReasons）。呼ぶたびに書き足す。Git には入れない
 */
const RETRY_REASONS_DIR = "retry-reasons";
/** 保留のやり直しの理由の読み書きを直列にするロックの名前（Run のロックの中からも呼ぶので分ける） */
const RETRY_REASONS_LOCK = "retry-reasons";

async function withRetryReasonsLock<T>(repo: Pick<GitRepo, "localDir">, fn: () => Promise<T>) {
  await mkdir(path.join(repo.localDir, "locks"), { recursive: true });
  return withLock(repo.localDir, RETRY_REASONS_LOCK, fn);
}

interface PendingRetryReason {
  reason: string;
  /** 置いた時刻（ISO） */
  at: string;
  /**
   * 書く先：Run の ID と、その Run の retry_reasons の中の位置。結び付ける処理が Run に書く直前に残し、やり直しが
   * 「Run のその位置にこの理由があるか」で書いたかを見分ける（planRetryReasonBinding）。まだ書きに行っていない理由と、
   * この項目より前の版が置いた理由にはない
   */
  to?: { run: string; index: number };
}

const pendingRetryReasonsPath = (repo: Pick<GitRepo, "localDir">, ticket: TicketId) =>
  path.join(repo.localDir, RETRY_REASONS_DIR, `${ticket}.json`);

async function readPendingRetryReasons(file: string): Promise<PendingRetryReason[]> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is PendingRetryReason =>
        typeof (p as PendingRetryReason | null)?.reason === "string" &&
        typeof (p as PendingRetryReason | null)?.at === "string",
    );
  } catch {
    return [];
  }
}

/** 保留のやり直しの理由を書き足す */
export async function putPendingRetryReasons(
  repo: Pick<GitRepo, "localDir">,
  ticket: TicketId,
  reasons: readonly string[],
  at: string,
): Promise<void> {
  await withRetryReasonsLock(repo, async () => {
    const file = pendingRetryReasonsPath(repo, ticket);
    const held = await readPendingRetryReasons(file);
    await writePendingRetryReasons(file, [...held, ...reasons.map((reason) => ({ reason, at }))]);
  });
}

/** 保留のファイルを held の内容にする。空ならファイルを消す。呼び出し側が保留のロックを持つ */
async function writePendingRetryReasons(
  file: string,
  held: readonly PendingRetryReason[],
): Promise<void> {
  if (held.length === 0) {
    await unlink(file).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(held)}\n`);
}

/** 保留の理由を Run に結び付けるときの、理由ごとの扱い（planRetryReasonBinding） */
interface RetryReasonBinding {
  /** 結び付ける範囲（since 以上、until より前）に保留があるか。なければ Run を読まずに rest だけを残して終わる */
  inRange: boolean;
  /** Run に書き足す理由（範囲の中の、まだ書いていないもの。保留の順） */
  write: string[];
  /** Run に書く直前の保留の内容：write の理由に書く先（to）を付けたもの。前の回の理由（since より前）は除く */
  marked: PendingRetryReason[];
  /** Run に書き終えた後の保留の内容：until 以降に置いた、次の手直しの理由だけ */
  rest: PendingRetryReason[];
}

/**
 * 保留の理由（held）を Run に結び付けるときに、どれを書き、どれを残すかを決める（何も読まない）。recorded は Run の今の retry_reasons。
 *   - since（Run の開始）より前に置いた理由は前の回のものなので、書かずに捨てる
 *   - until（Run を閉じる区切り＝同じチケットの次の Run の開始）以降に置いた理由は、前景で動いている次の手直しのものなので、
 *     書かずに残す。until と同じ秒の理由も次の手直しのものにする（次の手直しの側が「開始と同じ秒か後」を自分のものと数えるのに合わせる）。
 *     until がなければ（フックがその Run 自身を閉じるとき・次の Run のない区切り）since 以降のすべてを結び付ける
 *   - 範囲の中の理由のうち、書く先（to）がこの Run で、Run のその位置に同じ文があるものは、前の結び付けが Run に書いた後、
 *     保留を消す前に止まった残りなので書かない。Run への書き足しは 1 回の原子的な書き込みで、理由は末尾に足すだけなので、
 *     書いた理由の位置は後から run retry-reason が別の理由を直接足しても変わらない
 *   - 残りを、Run の今の末尾からの位置を書く先にして書き足す
 * 見誤るのは次の順のときだけ：書く先を保留に残した後、Run に書く前に止まる → その Run に run retry-reason が同じ文の理由を
 * 直接足し、それが残した位置に入る → やり直しがその保留を書いたものとみなして捨てる（Run にはその文が 1 回残る）
 */
export function planRetryReasonBinding(
  held: readonly PendingRetryReason[],
  target: {
    run: string;
    since: string;
    until?: string | undefined;
    recorded: readonly string[];
  },
): RetryReasonBinding {
  const { run, since, until, recorded } = target;
  const later = (p: PendingRetryReason) => until !== undefined && p.at >= until;
  const inRange = (p: PendingRetryReason) => p.at >= since && !later(p);
  const written = (p: PendingRetryReason) =>
    p.to?.run === run && Number.isInteger(p.to.index) && recorded[p.to.index] === p.reason;
  const write: string[] = [];
  const marked = held
    .filter((p) => p.at >= since)
    .map((p) => {
      if (!inRange(p) || written(p)) return p;
      write.push(p.reason);
      return { ...p, to: { run, index: recorded.length + write.length - 1 } };
    });
  return { inRange: held.some(inRange), write, marked, rest: held.filter(later) };
}

/** 実行中の Run のやり直しの理由に書き足して返す。呼び出し側が Run のロックを持つ。実行中の記録がなければ NOT_FOUND、集計を書いた後なら REJECTED */
async function appendRetryReasonsLocked(
  repo: RunDirs,
  id: RunId,
  pick: (recorded: readonly string[]) => Promise<readonly string[]> | readonly string[],
): Promise<{ run: Run; added: number }> {
  if (await hasSummary(repo, id))
    throw new OperationError("REJECTED", `Run ${id} is already finished`);
  const result = await readDoc(repo.localDir, runPath(id), "json", runSchema, id);
  if (!result.ok) throw new OperationError("NOT_FOUND", `Running Run ${id} not found`);
  const reasons = await pick(result.doc.data.retry_reasons);
  if (reasons.length === 0) return { run: result.doc.data, added: 0 };
  const retryReasons = [...result.doc.data.retry_reasons, ...reasons];
  const next = {
    ...result.doc.raw,
    retry_reasons: retryReasons,
    retries: retryReasons.length,
  };
  await writeFileAtomic(
    path.join(repo.localDir, runPath(id)),
    `${JSON.stringify(next, null, 2)}\n`,
  );
  return { run: runSchema.parse(next), added: reasons.length };
}

/**
 * 保留のやり直しの理由を、実行中の Run に書き足してから消す（RN-8）。その Run を閉じる処理が、閉じる前に呼ぶ：フック（hook.ts の
 * bindPending）と、付随して閉じる処理（run.ts の closeOpenedRun）。どの理由を書き、どれを残すかは planRetryReasonBinding が決める：
 * since（Run の開始）より前の理由は使わずに消し、until（閉じる区切り）以降の理由は次の手直しのものとして残す。
 * 保留はチケットごとで、同じチケットの前景の手直しを並べて動かすことは扱わない。
 * 結び付ける保留がなければ undefined、あれば書き足した後の Run と書き足した数（added）を返す。
 *   - Run に書き終えるまで保留を消さない。先に消すと、Run のロックを取れないなどの失敗で理由がどこにも残らない。
 *     失敗したときは保留が残り、その Run を次に閉じに来る処理（次のフック・セッションの終わり・次の Run の開始・照合）が書く
 *   - 読む・書く先を保留に残す・Run に書く・消すを、Run のロックと保留のロックの中で続けて行う（取る順は Run のロック → 保留のロック。
 *     書き込みのロックの中から呼ぶ closeOpenedRun では、書き込みのロック → Run のロック → 保留のロック）。
 *     並んだ処理が同じ保留を読んで 2 回書くことはない
 *   - Run に書く前に、書く先（Run の ID と位置）を保留に残す。Run に書いた後、保留を消す前に止まった（消せなかった）やり直しは、
 *     Run のその位置に理由があることで見分けて書き足さない。文の一致では推し量らない（間に別の理由が直接足されても見誤らない）
 * 実行中の記録がなければ NOT_FOUND、集計を書いた後なら REJECTED（どちらも保留は残す）
 */
export async function bindPendingRetryReasons(
  repo: RunDirs,
  id: RunId,
  ticket: TicketId,
  since: string,
  until?: string,
): Promise<{ run: Run; added: number } | undefined> {
  const file = pendingRetryReasonsPath(repo, ticket);
  const plan = async (recorded: readonly string[]) =>
    planRetryReasonBinding(await readPendingRetryReasons(file), {
      run: id,
      since,
      until,
      recorded,
    });
  // 結び付ける保留がなければ、Run のロックを取らずに前の回の保留だけを消して終わる
  const none = await withRetryReasonsLock(repo, async () => {
    const { inRange, rest } = await plan([]);
    if (inRange) return false;
    await writePendingRetryReasons(file, rest).catch(() => undefined);
    return true;
  });
  if (none) return undefined;
  return withRunLock(repo, () =>
    withRetryReasonsLock(repo, async () => {
      // ロックを待つ間に別の処理が結び付けて消していれば、読み直した保留に書くものはなく、何も書き足さない
      const bound = await appendRetryReasonsLocked(repo, id, async (recorded) => {
        const { write, marked } = await plan(recorded);
        // 書く先を残せなければ、Run に書かずに失敗する（残さずに書くと、消す前に止まったやり直しが 2 回書く）
        if (write.length > 0) await writePendingRetryReasons(file, marked);
        return write;
      });
      // 書き終えた理由を保留から消す（次の手直しの理由だけを残す）。消せなくても失敗にしない：Run には書き終えていて、
      // 残った保留は書く先でやり直しが見分ける
      const { rest } = await plan(bound.run.retry_reasons);
      await writePendingRetryReasons(file, rest).catch(() => undefined);
      return bound;
    }),
  );
}

/**
 * 実行中の Run のやり直しの理由に書き足し、回数を理由の数にする（RN-8。run retry-reason）。
 * 実行中の記録がなければ NOT_FOUND、集計を書いた後なら REJECTED
 */
export async function appendRetryReasons(
  repo: RunDirs,
  id: RunId,
  reasons: readonly string[],
): Promise<Run> {
  return withRunLock(
    repo,
    async () => (await appendRetryReasonsLocked(repo, id, () => reasons)).run,
  );
}

/** runs/ に集計があるか。索引は古いことがあるのでファイルで確かめる（batch でまだコミットしていない集計も含む） */
async function hasSummary(repo: RunDirs, id: string): Promise<boolean> {
  return pathExists(path.join(repo.dataDir, runPath(id)));
}

async function removeRunning(repo: RunDirs, id: string): Promise<void> {
  await unlink(path.join(repo.localDir, runPath(id))).catch(() => undefined);
}

/** deguboard-local/runs/ を読む。読めないファイルは issues に入れて飛ばす */
async function readLocalRuns(repo: RunDirs): Promise<{ runs: Doc<Run>[]; issues: Issue[] }> {
  let files: string[] = [];
  try {
    files = (await readdir(path.join(repo.localDir, DIRS.runs))).sort();
  } catch {
    // まだ 1 つも start していない
  }
  const runs: Doc<Run>[] = [];
  const issues: Issue[] = [];
  for (const file of files) {
    const id = file.endsWith(".json") ? file.slice(0, -5) : "";
    if (!isRunId(id)) continue;
    const result = await readDoc(repo.localDir, runPath(id), "json", runSchema, id);
    if (result.ok) runs.push(result.doc);
    else issues.push(result.issue);
  }
  return { runs, issues };
}

/**
 * 集計のある実行中の記録（ids）のうち、集計をコミットし終えたもの（消してよい残り）。決めるのは judgeRunning。
 * git と書き込みのロックを読むのは ids があるときだけで、git は ids の数によらず 1 回（集計のない実行中の記録だけのふつうの読みでは呼ばない）。
 * ownsWrite は、呼び出し側が書き込みのロックを持つとき（closeRun）だけ true にする。ほかの書き込みは途中にないので、HEAD にあれば
 * コミットし終えている。持たない・分からない呼び出し側（読み・start）は、ロックを生きた持ち主が持つ間は消さない
 */
async function settledSummaries(
  repo: RunDirs,
  ids: readonly string[],
  ownsWrite = false,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  // 呼び出し側は Run のロックを持つ。集計を書く処理（closeRun）は Run のロックを待つので、ここで見える集計はどれも前に書かれたもので、
  // 書いた書き込みが途中なら、その書き込みのロックがまだ見える。後から始まる書き込みが捨てるのは自分のコミットだけ
  const writing = ownsWrite ? false : await writeInProgress(repo);
  const committed = await committedFiles(
    repo,
    ids.map((id) => runPath(id)),
  );
  return new Set(
    ids.filter(
      (id) => judgeRunning({ committed: committed.has(runPath(id)), writing }) === "leftover",
    ),
  );
}

/**
 * 終わっていない Run を読む。runs/ に同じ ID の集計がある記録は閉じた Run なので返さない。そのうち、集計のコミットの後、
 * 実行中の記録を消す前に止まった finish の残りはここで消し、集計をコミットし終えていないものは残す。呼び出し側がロックを持つ
 */
async function pruneRunning(repo: RunDirs): Promise<{ runs: Doc<Run>[]; issues: Issue[] }> {
  const { runs, issues } = await readLocalRuns(repo);
  const running: Doc<Run>[] = [];
  const closed: string[] = [];
  for (const run of runs) {
    if (await hasSummary(repo, run.id)) closed.push(run.id);
    else running.push(run);
  }
  for (const id of await settledSummaries(repo, closed)) await removeRunning(repo, id);
  return { runs: running, issues };
}

/**
 * 集計のある Run の実行中の記録を、集計をコミットし終えていれば消す。閉じる処理（closeRun）が「もう閉じている」と拒否する前に呼ぶ。
 * closeRun は呼び出し側の書き込みのロックの中で動くので、ほかの書き込みは途中にない
 */
async function removeIfSettled(repo: RunDirs, id: string): Promise<void> {
  if ((await settledSummaries(repo, [id], true)).has(id)) await removeRunning(repo, id);
}

async function withRunLock<T>(repo: RunDirs, fn: () => Promise<T>): Promise<T> {
  await mkdir(path.join(repo.localDir, DIRS.runs), { recursive: true });
  await mkdir(path.join(repo.localDir, "locks"), { recursive: true });
  return withLock(repo.localDir, RUN_LOCK, fn);
}

/** deguboard-local/runs/ の終わっていない Run。読めないファイルは issues に入れて飛ばす */
export async function readRunningRuns(
  repo: RunDirs,
): Promise<{ runs: Doc<Run>[]; issues: Issue[] }> {
  return withRunLock(repo, () => pruneRunning(repo));
}

/**
 * チケットごとの Run の agent（RN-1）：実行中の Run があればその agent（2 つ以上なら後に始めた方）、なければ最後に始めた終わった Run の agent。
 * running は実行中の Run、finished は runs/ の集計。どちらも Run の ID（開始の時刻で始まる）の順で後のものを取る。
 * 同じ秒に始めた Run の順は ID の末尾の乱数で決まるので、どちらを取るかは決まらない
 */
export function runAgentByTicket(
  running: Iterable<Run>,
  finished: Iterable<Run>,
): Map<TicketId, string> {
  const latest = (runs: Iterable<Run>) => {
    const byTicket = new Map<TicketId, Run>();
    for (const run of runs) {
      const prev = byTicket.get(run.ticket);
      if (!prev || prev.id.localeCompare(run.id) < 0) byTicket.set(run.ticket, run);
    }
    return byTicket;
  };
  const agents = new Map<TicketId, string>();
  for (const [ticket, run] of latest(finished)) agents.set(ticket, run.agent);
  // 実行中の Run が終わった Run より優先する
  for (const [ticket, run] of latest(running)) agents.set(ticket, run.agent);
  return agents;
}

/**
 * 終わっていない Run を、ロックを取らず何も消さずに読む（一覧の表示のため）。
 * runs/ に同じ ID の集計がある記録（閉じた Run）は、readRunningRuns と同じくファイルで確かめて除く。読めないファイルは飛ばす
 */
export async function peekRunningRuns(repo: RunDirs): Promise<Run[]> {
  const { runs } = await readLocalRuns(repo);
  const consumed = await Promise.all(runs.map((r) => hasSummary(repo, r.id)));
  return runs.filter((_, n) => !consumed[n]).map((r) => r.data);
}

export interface StartRunInput {
  ticket: TicketId;
  step: string;
  agent: string;
  model?: string | null | undefined;
  /** やり直しの理由（もう一度の claim が開く手直しの Run。RN-5）。回数は理由の数にする */
  retryReasons?: readonly string[] | undefined;
  /** 会話記録のセッション ID。Run に書く */
  session?: string | undefined;
  /** 会話記録のファイルのパス。Run に書かず deguboard-local/transcripts/ に置く */
  transcript?: string | undefined;
  /** 見直した状態の SHA（見直しの Run だけ。Run の head）。省けば書かない */
  head?: string | undefined;
  now: Date;
}

/**
 * このマシンに置いた、Run ごとの会話記録のパス（ID → パス）。読めないファイルは飛ばす
 * （Adapter は場所がないものとして、セッション ID か今の推測で数える）
 */
export async function readTranscriptPaths(
  repo: Pick<GitRepo, "localDir">,
): Promise<Map<string, string>> {
  const dir = path.join(repo.localDir, TRANSCRIPTS_DIR);
  const files = await readdir(dir).catch(() => [] as string[]);
  const paths = new Map<string, string>();
  for (const file of files) {
    const id = file.endsWith(".json") ? file.slice(0, -5) : "";
    if (!isRunId(id)) continue;
    try {
      const value: unknown = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      const p = (value as { path?: unknown } | null)?.path;
      if (typeof p === "string" && p) paths.set(id, p);
    } catch {
      // 書きかけか壊れたファイル
    }
  }
  return paths;
}

/**
 * Run の会話記録のパスを置き換える（フックがサブエージェントの記録を結び付けるとき。RN-7）。パスは絶対パスにする。
 * live は、サブエージェントが動いている（バックグラウンドで起動したか再開して、まだ止まっていない）印。
 * 止まったときのフックが live なしで結び付け直すので、印はそこで消える
 */
export async function bindTranscript(
  repo: Pick<GitRepo, "localDir">,
  id: RunId,
  transcript: string,
  live = false,
): Promise<void> {
  await writeFileAtomic(
    path.join(repo.localDir, transcriptPath(id)),
    `${JSON.stringify({ path: path.resolve(transcript), ...(live ? { live: true } : {}) })}\n`,
  );
}

/**
 * 止まったサブエージェントの Run の扱い（hook.ts の stopSubagentRun）が途中で失敗した印を、会話記録のパスと同じファイルに置く。
 * at は初めに失敗した時刻（ISO）。次のフック・dg sync が印のある Run の扱いをやり直す（hook.ts の closeStoppedRuns）。
 * Run の記録に書かないのは、Run のロックを取れずに失敗したときにも残せるようにするため（このファイルはロックなしで置き換える）。
 * やり直しも再開も bindTranscript で結び付け直すので、印はそこで消える
 */
export async function markStopFailed(
  repo: Pick<GitRepo, "localDir">,
  id: RunId,
  transcript: string,
  at: string,
): Promise<void> {
  await writeFileAtomic(
    path.join(repo.localDir, transcriptPath(id)),
    `${JSON.stringify({ path: path.resolve(transcript), stop_failed: at })}\n`,
  );
}

/** 止まった Run の扱いが途中で失敗した印（markStopFailed）の時刻。印がない・読めなければ undefined */
export async function readStopFailed(
  repo: Pick<GitRepo, "localDir">,
  id: RunId,
): Promise<string | undefined> {
  try {
    const value: unknown = JSON.parse(
      await readFile(path.join(repo.localDir, transcriptPath(id)), "utf8"),
    );
    const at = (value as { stop_failed?: unknown } | null)?.stop_failed;
    return typeof at === "string" && at ? at : undefined;
  } catch {
    return undefined;
  }
}

/** Run のサブエージェントが動いている印（bindTranscript の live）があるか。読めなければ false */
export async function isLiveSubagent(repo: Pick<GitRepo, "localDir">, id: RunId): Promise<boolean> {
  try {
    const value: unknown = JSON.parse(
      await readFile(path.join(repo.localDir, transcriptPath(id)), "utf8"),
    );
    return (value as { live?: unknown } | null)?.live === true;
  } catch {
    return false;
  }
}

/**
 * 終了の時刻（finished_at）から会話記録のパスを残す日数（RN-3・MT-5）。RN-6 の閉じ方では閉じた時刻でなく最後の push などの時刻になる。run refresh はこの期間の中の Run だけを取り直す。
 * エージェントが古い会話記録を消す既定の期間（30 日）に合わせる。過ぎた記録は読めないことが多い
 */
export const TRANSCRIPT_RETENTION_DAYS = 30;

/** 閉じた Run が、会話記録のパスを残す期間を過ぎたか。実行中の Run（finished_at が null）は過ぎない */
export function transcriptExpired(run: Pick<Run, "finished_at">, now: Date): boolean {
  if (run.finished_at === null) return false;
  const finished = Date.parse(run.finished_at);
  return (
    !Number.isNaN(finished) && now.getTime() - finished >= TRANSCRIPT_RETENTION_DAYS * 86400_000
  );
}

/** 片付けた会話記録のパス。expired は終了の時刻から期間を過ぎた Run、orphan は実行中の記録も runs/ の集計もない ID */
export interface PrunedTranscript {
  id: string;
  reason: "expired" | "orphan";
}

/** 消す対象だが、ファイルを消せなかった会話記録のパスと、そのエラー */
interface FailedPrune {
  id: string;
  error: unknown;
}

/**
 * deguboard-local/transcripts/ から、要らなくなった会話記録のパスを消す（RN-3）。消すのは、終了の時刻から期間を過ぎた Run と、
 * 実行中の記録も runs/ の集計もない ID のもの。期間の中の Run・実行中の Run と同じファイルを指すものは、その Run の数え始め
 * （同じファイルを先に使った Run の終わり。Adapter が others で見る）に要るので残す。start・finish と同じロックの中で、実行中の記録を見てから集計のファイルを見る
 * （finish は集計を書いてから実行中の記録を消すので、間に閉じた Run を集計のないものと取り違えない）。
 * closed は索引の閉じた Run。集計のファイルがあって索引にない Run（読んだ後に閉じたもの）は期間の中として残す。
 * failed は消す対象のうちファイルを消せなかったもの（既になかったものは含まない）。まだ残っているので removed に入れず、kept に数える
 */
export async function pruneTranscripts(
  repo: RunDirs,
  closed: (id: string) => Pick<Run, "finished_at"> | undefined,
  now: Date,
  dryRun = false,
): Promise<{
  removed: PrunedTranscript[];
  kept: number;
  failed: FailedPrune[];
}> {
  const dir = path.join(repo.localDir, TRANSCRIPTS_DIR);
  return withRunLock(repo, async () => {
    const ids = (await readdir(dir).catch(() => [] as string[]))
      .map((file) => (file.endsWith(".json") ? file.slice(0, -5) : ""))
      .filter(isRunId)
      .sort();
    // 壊れて読めない実行中の記録（issues）も実行中とみなす。直せば閉じられる Run の数え始めのパスを消さない
    const local = await readLocalRuns(repo);
    const running = new Set([
      ...local.runs.map((r) => r.id),
      ...local.issues.map((issue) => path.basename(issue.path, ".json")),
    ]);
    const paths = await readTranscriptPaths(repo);
    const candidates: PrunedTranscript[] = [];
    const keptPaths = new Set<string>();
    for (const id of ids) {
      let reason: PrunedTranscript["reason"] | undefined;
      if (running.has(id)) reason = undefined;
      else if (!(await hasSummary(repo, id))) reason = "orphan";
      else {
        const run = closed(id);
        if (run && transcriptExpired(run, now)) reason = "expired";
      }
      if (reason) candidates.push({ id, reason });
      else if (paths.has(id)) keptPaths.add(paths.get(id)!);
    }
    const targets = candidates.filter(
      (c) => c.reason === "orphan" || !keptPaths.has(paths.get(c.id) ?? ""),
    );
    const removed: PrunedTranscript[] = [];
    const failed: FailedPrune[] = [];
    for (const target of targets) {
      try {
        if (!dryRun) await unlink(path.join(repo.localDir, transcriptPath(target.id)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          failed.push({ id: target.id, error });
          continue;
        }
      }
      removed.push(target);
    }
    return { removed, kept: ids.length - removed.length, failed };
  });
}

/** 消せなかった会話記録のパスの警告（sync と run prune-transcripts が同じ文で出す）。なければ undefined。理由は最初の 1 件のもの */
export function failedPruneWarning(failed: readonly FailedPrune[]): string | undefined {
  const first = failed[0];
  if (!first) return undefined;
  const reason = first.error instanceof Error ? first.error.message : String(first.error);
  return `Cannot delete ${failed.length} expired conversation record paths in deguboard-local/transcripts/ (${first.id}: ${reason}). The next dg sync tries again`;
}

/**
 * 実行中の Run を直す。チケットと step はフックが開いた Run をサブエージェントの記録の印で照らして直すとき（RN-7）、
 * review は見直し役が見直しの結果を書くとき（RN-9）、waiting_since は止まって待っている印を付け外しするとき（RN-7）。実行中の記録がなければ NOT_FOUND、集計を書いた後なら REJECTED
 */
export async function amendRunning(
  repo: RunDirs,
  id: RunId,
  patch:
    | { ticket: TicketId; step: string }
    | { review: RunReview }
    | { waiting_since: string | null }
    | { settling_since: string | null },
): Promise<Run> {
  return withRunLock(repo, () => amendRunningLocked(repo, id, () => patch));
}

/** 実行中の記録を読み、pick が今の Run から決めた項目を重ねて書く。pick が undefined を返せば書かない。呼び出し側が Run のロックを持つ */
async function amendRunningLocked(
  repo: RunDirs,
  id: RunId,
  pick: (current: Run) => Partial<Run> | undefined,
): Promise<Run> {
  // 集計を書いた後（閉じた後）の実行中の記録には書かない。書いても集計に入らない
  if (await hasSummary(repo, id))
    throw new OperationError("REJECTED", `Run ${id} is already finished`);
  const result = await readDoc(repo.localDir, runPath(id), "json", runSchema, id);
  if (!result.ok) throw new OperationError("NOT_FOUND", `Running Run ${id} not found`);
  const patch = pick(result.doc.data);
  if (patch === undefined) return result.doc.data;
  const next = { ...result.doc.raw, ...patch };
  await writeFileAtomic(
    path.join(repo.localDir, runPath(id)),
    `${JSON.stringify(next, null, 2)}\n`,
  );
  return runSchema.parse(next);
}

/**
 * 保留の見直しの結果を、実行中の Run にまだ結果がないときだけ書く（RN-9）。結果があるかは Run のロックの中で読み直して決める：
 * 呼び出し側が Run を読んだ後に run review-result が同じ Run へ書いた結果を、保留の結果で上書きしない（t1612）。
 * 今の Run と、書いたか（added）を返す。実行中の記録がなければ NOT_FOUND、集計を書いた後なら REJECTED
 */
export async function bindReviewIfNone(
  repo: RunDirs,
  id: RunId,
  review: RunReview,
): Promise<{ run: Run; added: boolean }> {
  return withRunLock(repo, async () => {
    let added = false;
    const run = await amendRunningLocked(repo, id, (current) => {
      if (current.review !== null) return undefined;
      added = true;
      return { review };
    });
    return { run, added };
  });
}

/**
 * 実行中の Run に since より後に書かれた見直しの結果を、その Run から外して保留に移す（RN-9）。
 * 別のセッションの見直しの Run を閉じる前に、前景の見直し役がその Run に書いてしまった今回の結果を、新しい Run に回すため。
 * 書かれた時刻は実行中の記録のファイルの更新時刻で見る（別のセッションの見直しの Run は、結果を書く操作とそのセッションのフック・
 * 次の見直しの起動のほかに更新されない。dg sync も閉じない）。
 * 移したら保留の結果を、移さなければ undefined を返す
 */
export async function moveReviewToPending(
  repo: RunDirs,
  id: RunId,
  since: Date,
): Promise<RunReview | undefined> {
  return withRunLock(repo, async () => {
    if (await hasSummary(repo, id)) return undefined;
    const file = path.join(repo.localDir, runPath(id));
    const result = await readDoc(repo.localDir, runPath(id), "json", runSchema, id);
    if (!result.ok || result.doc.data.review === null) return undefined;
    const written = (await stat(file).catch(() => undefined))?.mtime;
    if (written === undefined || written < since) return undefined;
    const review = result.doc.data.review;
    await putPendingReview(repo, result.doc.data.ticket, {
      review,
      at: toIsoDateTime(written),
    });
    const next = { ...result.doc.raw, review: null };
    await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    return review;
  });
}

/** 実行中の Run を deguboard-local/runs/ に置く。同じチケットと step の Run が実行中なら拒否する */
export async function startRun(repo: RunDirs, input: StartRunInput): Promise<Run> {
  return withRunLock(repo, async () => {
    const { runs } = await pruneRunning(repo);
    const dup = runs.find((r) => r.data.ticket === input.ticket && r.data.step === input.step);
    if (dup) {
      throw new OperationError(
        "ALREADY_EXISTS",
        `Run ${dup.id} of ${input.ticket} ${input.step} is running. If it has not finished, close it with dg run finish ${dup.id} --result interrupted`,
      );
    }
    let id = newRunId(input.now);
    // 実行中の Run とも、終わった Run（runs/）とも重ならない ID にする
    while (runs.some((r) => r.id === id) || (await hasSummary(repo, id))) id = newRunId(input.now);
    const run: Run = {
      id,
      ticket: input.ticket,
      step: input.step,
      agent: input.agent,
      model: input.model ?? null,
      started_at: toIsoDateTime(input.now),
      finished_at: null,
      result: null,
      error: null,
      retries: input.retryReasons?.length ?? 0,
      retry_reasons: [...(input.retryReasons ?? [])],
      usage: emptyUsage(),
      tools: null,
      session: input.session ?? null,
      review: null,
      ...(input.head ? { head: input.head } : {}),
      waited_seconds: null,
      check_seconds: null,
      waiting_since: null,
      settling_since: null,
    };
    // 場所を先に置く。実行中の記録より後に置くと、その間に閉じた Run が場所なしで数えられうる。
    // 相対パスは呼んだ作業ディレクトリで絶対パスにする（finish・refresh・serve は別の場所から呼ばれうる）
    const located = input.transcript ? path.join(repo.localDir, transcriptPath(id)) : undefined;
    if (located) {
      await mkdir(path.dirname(located), { recursive: true });
      await writeFileAtomic(
        located,
        `${JSON.stringify({ path: path.resolve(input.transcript!) })}\n`,
      );
    }
    try {
      const doc = await createDoc(repo.localDir, runPath(id), "json", runSchema, run);
      return doc.data;
    } catch (e) {
      // 開けなかった Run の場所を残すと、後の同じ ID の Run が引き継ぎうる
      if (located) await unlink(located).catch(() => undefined);
      throw e;
    }
  });
}

export interface FinishRunInput {
  result: RunResult;
  error?: string | null | undefined;
  /**
   * ロックの中で読み直した実行中の記録から結果を決め直す（result・error より先）。フックが見直しの成否を結果の記録で決めるとき、
   * 読んでから閉じるまでの間に書かれた結果を取りこぼさないため
   */
  decide?: ((local: Run) => { result: RunResult; error?: string | null | undefined }) | undefined;
  retries?: number | undefined;
  /** 渡さなければ実行中の記録の値（古い記録はスキーマが空の配列にそろえる）。回数との突き合わせは run.finish がする */
  retryReasons?: readonly string[] | undefined;
  model?: string | null | undefined;
  /**
   * 公式の使用量（Adapter・会話記録）から取った値。渡さなければ null のまま（RN-2）。
   * エージェントの自己申告の数字は入れない（MT-1）ので、CLI・MCP の入力には出さない
   */
  usage?: { [K in keyof RunUsage]?: RunUsage[K] | undefined } | undefined;
  /** 会話記録から数えたツールの回数。渡さなければ実行中の記録の値（start は null を書く） */
  tools?: RunTools | null | undefined;
  /**
   * 会話記録から数えた、親の依頼を待った区間（Adapter・collectRunWaits）。閉じるときに started_at〜finished_at で切って
   * waited_seconds に足す。渡さないか null（数えられない Run）なら waited_seconds は null（0 で補わない。RN-2）。
   * フックの待ちの印（waiting_since）はフックの処理の時刻で、閉じるときに消えるので、数には使わない
   */
  waits?: readonly WaitInterval[] | null | undefined;
  /**
   * 会話記録から数えた、検査とテストのコマンドを前景で回していた区間（Adapter・collectRunUsage）。待ちと同じく
   * started_at〜finished_at で切って check_seconds に足す。渡さないか null なら check_seconds は null（RN-2）
   */
  checks?: readonly WaitInterval[] | null | undefined;
  /**
   * 終了時刻（ISO）。渡さなければ now。チケットの操作に付随して閉じるとき、PR の作成時刻など実際に終わった時刻にする（RN-6）。
   * 開始より前なら開始の時刻に揃える
   */
  finishedAt?: string | undefined;
  now: Date;
}

/**
 * 実行中の記録を読む。集計があれば拒否する。前の finish が集計をコミットした後、実行中の記録を消す前に止まっていたら、
 * 記録を消してから拒否する（コミットの前の集計なら、記録は残す）。呼び出し側がロックを持つ
 */
async function readRunningLocked(repo: RunDirs, id: RunId): Promise<Doc<Run>> {
  if (await hasSummary(repo, id)) {
    await removeIfSettled(repo, id);
    throw new OperationError("REJECTED", `Run ${id} is already finished`);
  }
  const result = await readDoc(repo.localDir, runPath(id), "json", runSchema, id);
  if (result.ok) return result.doc;
  if (result.issue.code !== "read_error") {
    throw new OperationError(
      "VALIDATION_FAILED",
      `Cannot read the record of running Run ${id} (${result.issue.message})`,
      result.issue.detail,
    );
  }
  throw new OperationError("NOT_FOUND", `Running Run ${id} not found`);
}

/**
 * 実行中の Run を閉じ、完了時の集計を runs/ に書く。呼び出し側の書き込み（withWrite の変更か sync の照合）の中で呼び、
 * コミットの後に dropRunning で実行中の記録を消す。finishRun と、チケットの操作と照合に付随して閉じる closeOpenedRun が使う
 */
export async function closeRun(
  store: Pick<Store, "runs" | "create">,
  repo: RunDirs,
  id: RunId,
  input: FinishRunInput,
): Promise<Run> {
  // 読んでから集計を書くまでをロックの中で行う。間に amendRunning（見直しの結果など）が書くと、集計から落ちるため
  return withRunLock(repo, () => closeRunLocked(store, repo, id, input));
}

async function closeRunLocked(
  store: Pick<Store, "runs" | "create">,
  repo: RunDirs,
  id: RunId,
  input: FinishRunInput,
): Promise<Run> {
  const local = await readRunningLocked(repo, id);
  const decided = input.decide?.(local.data) ?? { result: input.result, error: input.error };
  const given = input.finishedAt ?? toIsoDateTime(input.now);
  const finishedAt = given < local.data.started_at ? local.data.started_at : given;
  // 実行中の記録に重ねる。中の未知のキーは残す（DT-2）。実行中の記録は集計を書くまで書き換えない
  const base = local.raw;
  const closed: Record<string, unknown> = {
    ...base,
    finished_at: finishedAt,
    // 待ちは書く範囲（開始〜終了）で切る。同じ記録を先に使った Run の待ちと、終了より後の待ちを入れない
    waited_seconds: waitedSeconds(input.waits ?? null, local.data.started_at, finishedAt),
    check_seconds: waitedSeconds(input.checks ?? null, local.data.started_at, finishedAt),
    result: decided.result,
    error: decided.error ?? null,
    retries: input.retries ?? local.data.retries,
    retry_reasons: [...(input.retryReasons ?? local.data.retry_reasons)],
    model: input.model === undefined ? local.data.model : input.model,
    // 項目より前の記録にもキーを省かずに書く（RN-1）
    session: local.data.session,
    review: local.data.review,
    // 渡されなかったキー（undefined）は重ねない
    usage: {
      ...(base["usage"] as Record<string, unknown>),
      ...Object.fromEntries(Object.entries(input.usage ?? {}).filter(([, v]) => v !== undefined)),
    },
    tools: input.tools === undefined ? local.data.tools : input.tools,
  };
  // 止まって待っている印は実行中のものだけで、閉じた Run（Git）には書かない（RN-3）
  delete closed["waiting_since"];
  delete closed["settling_since"];
  // 別のプロセスが先に閉じていないか、ファイルで確かめる（索引は古いことがある）
  if ((await hasSummary(repo, id)) || store.runs.has(id)) {
    await removeIfSettled(repo, id);
    throw new OperationError("REJECTED", `Run ${id} is already finished`);
  }
  return (await store.create("run", closed)).data;
}

/**
 * 集計を書いた Run の実行中の記録を消す。閉じた処理が、自分の書き込み（withWrite）が終わった後に呼ぶ（commit.mode が batch・manual で
 * 集計がまとめ待ちに残るときも、書き込みは終わっているので消す）。ここで止まっても、集計のコミットの後の次の start・finish・list が、
 * コミット済みの集計を見て記録を消す
 */
export async function dropRunning(repo: RunDirs, id: RunId): Promise<void> {
  await withRunLock(repo, () => removeRunning(repo, id));
}

/** 実行中の Run を閉じ、完了時の集計を runs/ に書いて commit.mode に従ってコミットする */
export async function finishRun(
  ctx: WriteContext,
  id: RunId,
  input: FinishRunInput,
): Promise<{ run: Run; write: WriteOutcome }> {
  const written = await withWrite(ctx, () => closeRun(ctx.store, ctx.repo, id, input), {
    message: (run) => `Record Run ${run.id}: ${run.ticket} ${run.step} ${run.result ?? ""}`,
  });
  await dropRunning(ctx.repo, id);
  return { run: written.value, write: written.write };
}
