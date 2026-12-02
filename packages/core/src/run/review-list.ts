// 見直しの片付いていない指摘の一覧（RN-11、ADR-036）。データのブランチの reviews/<ticket>.yaml に置き、dg sync で共有する。
//   - 置くのは、片付いていない指摘だけ：最新の回の指摘と手直しに渡した指摘、前の回の直さなかった軽い指摘（findings.ts の keepUnresolved）。
//     担当を付け替えて引き継いだ人とエージェントが、別のマシンで手直しの文（dg next・brief）と ticket show と PR の本文（dg pr ready）に使う
//   - 作業のブランチが続かなくなるとき（done・abandoned への移動、todo への移動と unclaim、チケットの削除）に消す。片付いた後の指摘の文を
//     Git に残し続けず、前の作業の指摘を次の着手に混ぜない。担当の付け替え（ticket update --assignee）では作業が続くので残す
//   - 見直しの Run（Git）には今までどおり数と原因ごとの数だけを書く（MT-4）。回と Run の結び付き・保留・セッション・先端の SHA は
//     このマシンでだけ意味があるので deguboard-local に置き（record.ts）、回の時刻（at）で結び付ける
//   - ここの関数はファイルを読み書きするだけで、コミットしない。書く関数は呼び出し側の書き込み（withWrite の変更か sync の照合）の中で呼ぶ
//   - マージドライバは当てない（行単位のマージ）。見直しと手直しを進めるのは担当の 1 人なので、同じチケットの一覧を 2 台が同時には書かない
//   - 前の版はこのマシンの deguboard-local にだけ一覧を置いた（record.ts の ReviewRound の findings・handed）。読むときはそれを
//     合わせて読み、次に一覧を書くとき（run review-result・run handoff）にここへ移す。書かずに終わったチケットの一覧は、前の版と同じくそのマシンにだけ残る

import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { GitRepo } from "../git/repo.js";
import type { TicketId } from "../model/id.js";
import { writeFileAtomic } from "../storage/atomic.js";
import type { Issue } from "../storage/issue.js";
import { reviewListPath } from "../storage/paths.js";
import { newYamlDocument, parseYamlValue, stringifyYaml } from "../storage/yaml.js";
import { keepUnresolved, type StoredFinding } from "./findings.js";
import { dropLegacyFindings, readReviewRounds } from "./record.js";

/** 見直しの 1 回分の指摘。一覧なしの呼び方（数だけ）は findings を null にする（前の回の一覧を最新として使わせない） */
export interface ListedRound {
  /** 結果を書いた時刻（ISO）。deguboard-local の回（record.ts の ReviewRound）と同じ時刻 */
  at: string;
  findings: StoredFinding[] | null;
  /**
   * 親が手直しに渡した指摘（run handoff）。直さなかった軽い指摘の節から外し、手直しの文の直す指摘に入れる。
   * 呼び直すと置き換える。渡さなかった回は省く（読む側は空として扱う）
   */
  handed?: StoredFinding[];
}

export interface ReviewList {
  ticket: TicketId;
  /** 見直しの回。時刻の順（末尾が最新） */
  rounds: ListedRound[];
}

type Dirs = Pick<GitRepo, "dataDir" | "localDir">;

const listFile = (repo: Pick<GitRepo, "dataDir">, ticket: TicketId) =>
  path.join(repo.dataDir, reviewListPath(ticket));

const isFindings = (value: unknown): value is StoredFinding[] =>
  Array.isArray(value) &&
  value.every((f) => typeof f === "object" && f !== null && typeof f.reason === "string");

/** 一覧のファイルの中身から読める回と、読めなかった理由（なければ undefined）。形の違う回は飛ばして、残りを読む */
function parseListed(text: string): { rounds: ListedRound[]; problem?: string } {
  const parsed = parseYamlValue(text);
  if (parsed.errors.length > 0) return { rounds: [], problem: parsed.errors.join("; ") };
  const raw = (parsed.value as { rounds?: unknown } | null | undefined)?.rounds;
  if (!Array.isArray(raw)) return { rounds: [], problem: "rounds is not a list" };
  const rounds = raw.flatMap((r: unknown): ListedRound[] => {
    const round = r as { at?: unknown; findings?: unknown; handed?: unknown } | null;
    if (typeof round?.at !== "string") return [];
    if (round.findings !== null && !isFindings(round.findings)) return [];
    return [
      {
        at: round.at,
        findings: round.findings,
        ...(isFindings(round.handed) ? { handed: round.handed } : {}),
      },
    ];
  });
  return rounds.length === raw.length
    ? { rounds }
    : { rounds, problem: `${raw.length - rounds.length} of its rounds have a wrong shape` };
}

/** データのブランチの一覧の回。ファイルがない・読めない・形が違うときは空（読む側を止めず、dg validate が reviewListIssues で報告する） */
async function readListed(
  repo: Pick<GitRepo, "dataDir">,
  ticket: TicketId,
): Promise<ListedRound[]> {
  try {
    return parseListed(await readFile(listFile(repo, ticket), "utf8")).rounds;
  } catch {
    return [];
  }
}

/**
 * 読めない一覧のファイルの報告（DT-1。dg validate が出す）。読めなくても作業は止まらず、指摘が手直しの文と PR の本文に出ないだけなので、
 * 警告にする（エラーにすると dg adopt が取り込みを拒む）
 */
export async function reviewListIssues(repo: Pick<GitRepo, "dataDir">): Promise<Issue[]> {
  const dir = path.dirname(reviewListPath("t1"));
  const files = (await readdir(path.join(repo.dataDir, dir)).catch(() => [] as string[]))
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  const issues: Issue[] = [];
  for (const file of files) {
    const relPath = `${dir}/${file}`;
    const text = await readFile(path.join(repo.dataDir, relPath), "utf8").catch(() => undefined);
    const problem = text === undefined ? "cannot read the file" : parseListed(text).problem;
    if (problem)
      issues.push({
        severity: "warning",
        code: "schema_error",
        path: relPath,
        message: `The review findings list cannot be read (${problem}), so its findings are missing from the fix instructions, dg ticket show, and the PR body. The next dg run review-result for the ticket writes it again`,
      });
  }
  return issues;
}

/**
 * チケットの見直しの回の指摘：データのブランチの一覧に、前の版がこのマシンに置いた一覧（まだ移していない回）を合わせ、時刻の順に並べる。
 * 同じ時刻の回はデータのブランチの側を使う。どちらにもなければ undefined
 */
export async function readReviewFindings(
  repo: Dirs,
  ticket: TicketId,
): Promise<ReviewList | undefined> {
  const listed = await readListed(repo, ticket);
  const times = new Set(listed.map((r) => r.at));
  const legacy = ((await readReviewRounds(repo, ticket))?.rounds ?? []).flatMap(
    (r): ListedRound[] =>
      r.findings === undefined || times.has(r.at)
        ? []
        : [{ at: r.at, findings: r.findings, ...(r.handed ? { handed: r.handed } : {}) }],
  );
  if (listed.length === 0 && legacy.length === 0) return undefined;
  // 同じ時刻は置いた順のまま（sort は安定）
  const rounds = [...listed, ...legacy].sort((a, b) => a.at.localeCompare(b.at));
  return { ticket, rounds };
}

/**
 * 一覧を書き換える。change に今の回（前の版の一覧を合わせたもの）を渡し、返した回を片付いていない指摘だけにして書く。
 * 回がなくなればファイルを消す。前の版がこのマシンに置いた一覧は、ここで移したことになるので消す
 */
export async function updateReviewList(
  repo: Dirs,
  ticket: TicketId,
  heavyCategories: readonly string[],
  change: (rounds: ListedRound[]) => ListedRound[],
): Promise<void> {
  const before = (await readReviewFindings(repo, ticket))?.rounds ?? [];
  const rounds = keepUnresolved(change(before), heavyCategories);
  const file = listFile(repo, ticket);
  if (rounds.length === 0) await rm(file, { force: true });
  else {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, stringifyYaml(newYamlDocument({ ticket, rounds })));
  }
  await dropLegacyFindings(repo, ticket);
}

/**
 * 見直しの 1 回分を置く。同じ時刻の回は置き換え（同じ秒の呼び直しは同じ見直し）、dropped の時刻の回は外す
 * （同じ Run への呼び直しで置き換わった回と、Run にまとめて外した保留の回。record.ts の putReviewRound・adoptPendingRounds が返す）
 */
export async function putListedRound(
  repo: Dirs,
  ticket: TicketId,
  heavyCategories: readonly string[],
  round: ListedRound,
  dropped: readonly string[] = [],
): Promise<void> {
  const out = new Set([...dropped, round.at]);
  await updateReviewList(repo, ticket, heavyCategories, (rounds) => [
    ...rounds.filter((r) => !out.has(r.at)),
    round,
  ]);
}

/** dropped の時刻の回を外す（書き直されて Run に結び付かなかった保留の回）。外す回がなければ何も書かない */
export async function dropListedRounds(
  repo: Dirs,
  ticket: TicketId,
  heavyCategories: readonly string[],
  dropped: readonly string[],
): Promise<void> {
  if (dropped.length === 0) return;
  const out = new Set(dropped);
  const rounds = (await readReviewFindings(repo, ticket))?.rounds ?? [];
  if (!rounds.some((r) => out.has(r.at))) return;
  await updateReviewList(repo, ticket, heavyCategories, (all) => all.filter((r) => !out.has(r.at)));
}

/**
 * チケットの一覧を消す（done・abandoned になるときと todo に戻るとき、チケットを消すとき）。前の版がこのマシンに置いた一覧も消す。
 * 回と Run の結び付き（deguboard-local）は残す（保留の見直しの数え方は branch_at で区切るので、次の着手には効かない）
 */
export async function removeReviewList(repo: Dirs, ticket: TicketId): Promise<void> {
  await rm(listFile(repo, ticket), { force: true });
  await dropLegacyFindings(repo, ticket);
}
