// 照合に使う事実の収集（ST-4〜ST-6、ADR-028）。取れない事実は undefined（不明）。
// 読んだ値から branch_merged と前の作業の PR を決める判定は facts-judge.ts にある

import { firstLine } from "../errors.js";
import { toIsoDateTime, type Status } from "../model/common.js";
import { PR_UNUSED_REASON, prUnused } from "../model/review-mode.js";
import type { Facts } from "../workflow/conditions.js";
import {
  basesOutsideRefspecs,
  branchAncestryNeeded,
  isEarlierWorkPr,
  judgeBranchMerged,
  type BranchMergeInput,
  type TipMerge,
} from "./facts-judge.js";
import type { BaseRepo, GitRepo } from "./repo.js";
import { GitError, runGh, runGit } from "./run.js";

export interface BranchFactsOptions {
  /** チケットに記録された PR 番号。なければブランチ名で引く */
  pr?: number | undefined;
  /** PR の事実（pr_*）が要るときだけ gh を呼ぶ（照合はいつも要る。手で越える操作は requires が参照するとき）。PR を使わない形では真でも呼ばない（prUnused） */
  needPr: boolean;
  /** チケットの今の Status。in_progress で push していないブランチは作業がまだないとみなす（ST-5） */
  status?: Status | undefined;
  /** ブランチを記録した時刻（ISO）。ブランチ名で引いた PR が前の作業のものかを決める（isEarlierWorkPr。ST-6） */
  since?: string | undefined;
  /** claim が記録した作業ブランチの起点の SHA（`branch_base`）。branch_merged の判定が見る（judgeBranchMerged。ST-4） */
  start?: string | undefined;
  /** dg merge が記録した squash のコミット（チケットの `merged.commit`）。base に入っていれば branch_merged を真にする（ST-4） */
  merged?: string | undefined;
}

export interface BranchFacts {
  facts: Facts;
  /** gh が見つけた PR の番号。チケットに記録がなければ照合がこれを `pr` に記録する（ST-6）。取れなければ undefined */
  pr?: number;
  /** 見つけた PR の作成時刻（ISO）。照合が実装の Run を閉じるときの finished_at（RN-6）。取れなければ undefined */
  prCreatedAt?: string;
  /** 見つけた PR のマージ時刻（ISO）。ブランチが消えて push の時刻を取れないとき、照合が手直しの Run を閉じる finished_at（RN-6） */
  prMergedAt?: string;
  /** マージされた PR の先端のコミット（gh の headRefOid）。照合が done にしたチケットのブランチを消してよいかを、先端と比べて確かめる（ST-4）。マージ前・読めないときは undefined */
  prMergedHead?: string;
  /** マージされた PR の追加・削除の行数。照合がチケットの `lines` に記録する（MT-6）。マージ前・読めないときは undefined */
  prLines?: PrLines;
  /** gh が「PR がない」と答えた。pr_* はすべて偽になるが、閉じた PR とは区別する（ST-5） */
  prMissing?: boolean;
  /** ブランチ名で見つけたが、`since` より前に作られ開いていなかったので外した PR（照合が警告する） */
  ignoredPr?: { number: number; state: string; createdAt: string };
}

// PR を使わない形（config の review.mode が local。model/review-mode.ts の prUnused）では、このファイルの gh で PR を読む関数
// （viewPr・fetchPrGateFacts と、それを呼ぶ fetch*）はどれも gh を呼ばない（gh の有無も調べない）。PR の事実は「読めない」と同じ
// 不明になり、照合は Git の事実だけで動く

let ghAvailable: boolean | undefined;

/** gh があるか（1 プロセスで 1 回だけ調べる） */
async function hasGh(cwd: string): Promise<boolean> {
  if (ghAvailable !== undefined) return ghAvailable;
  try {
    await runGh(cwd, ["--version"], { timeoutMs: 10_000 });
    ghAvailable = true;
  } catch {
    ghAvailable = false;
  }
  return ghAvailable;
}

/** テスト用 */
export function resetGhCache(): void {
  ghAvailable = undefined;
}

async function refExists(repo: GitRepo, ref: string): Promise<boolean> {
  return (
    (await runGit(repo.dataDir, ["show-ref", "--verify", "--quiet", ref], { allowFailure: true }))
      .code === 0
  );
}

/** 呼ぶ前に fetchAll で取り込んでおく（ここでは fetch しない） */
async function sha(repo: GitRepo, ref: string): Promise<string> {
  return (await runGit(repo.dataDir, ["rev-parse", ref])).stdout.trim();
}

/**
 * base の ref の名前（あるかは見ない）。リモートがあればリモートの追跡ブランチ、なければ（local を渡せば）ローカルのもの。
 * base の ref の名前を作る式はここにだけ置く（取り込み・照合・検査の差分・dg next の取り込みの手が同じ名前を使う）
 */
export function baseRefName(
  repo: Pick<BaseRepo, "codeRemote" | "baseBranch">,
  local = false,
): string {
  return repo.codeRemote && !local
    ? `refs/remotes/${repo.codeRemote}/${repo.baseBranch}`
    : `refs/heads/${repo.baseBranch}`;
}

/** ref の名前から refs/heads/・refs/remotes/ を外した短い名前（main・origin/main など。git merge や利用者への表示に渡す） */
export function shortRefName(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

/** 照合の base。リモートの追跡ブランチがあればそれ、なければローカルのもの */
export async function baseRef(repo: BaseRepo): Promise<string | undefined> {
  const remote = baseRefName(repo);
  if (repo.codeRemote && (await refExists(repo, remote))) return remote;
  const local = baseRefName(repo, true);
  if (await refExists(repo, local)) return local;
  return undefined;
}

/**
 * names のうち、その名前のブランチがあるもの（作業ブランチの接頭辞を書く config set が、同じ名前のブランチを確かめる。
 * model/branch-prefix.ts の blockedPrefixes）。ローカルのブランチと、リモートがあればリモートのブランチを見る。リモートは
 * ls-remote で今の一覧を読み、届かなければ手元の追跡ブランチで代える（届かないリモートで設定の書き込みを止めない）
 */
export async function existingBranches(repo: GitRepo, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const found = new Set<string>();
  for (const name of names) if (await refExists(repo, `refs/heads/${name}`)) found.add(name);
  if (repo.codeRemote) {
    const listed = await runGit(
      repo.dataDir,
      ["ls-remote", "--heads", "--", repo.codeRemote, ...names.map((n) => `refs/heads/${n}`)],
      { allowFailure: true, timeoutMs: 30_000 },
    ).catch((error: unknown) => {
      if (error instanceof GitError) return undefined;
      throw error;
    });
    const heads =
      listed?.code === 0
        ? listed.stdout
            .split("\n")
            .map((line) => line.split("\t")[1]?.replace(/^refs\/heads\//, ""))
            .filter((name): name is string => name !== undefined)
        : undefined;
    for (const name of names) {
      const onRemote =
        heads === undefined
          ? await refExists(repo, `refs/remotes/${repo.codeRemote}/${name}`)
          : heads.includes(name);
      if (onRemote) found.add(name);
    }
  }
  return names.filter((n) => found.has(n));
}

/** base の取り込みの結果。取り込めた（リモートがなく取り込まないときも）ら undefined、取り込めなければ理由 */
export type BaseFetch = () => Promise<{ reason: string } | undefined>;

/**
 * base をリモートから追跡ブランチに取り込む。base の fetch はここにだけ置く。リモートがなければ何もしない。
 * git が見つからない・時間切れ（GitError）は投げる（呼ぶ側がそれぞれの扱いで受ける）。
 * missing は、リモートには届いたが base のブランチがないこと（probeBase が、届かないリモートと見分ける）
 */
export async function fetchBase(
  repo: BaseRepo,
): Promise<{ reason: string; missing?: true } | undefined> {
  if (!repo.codeRemote) return undefined;
  const fetched = await runGit(
    repo.dataDir,
    ["fetch", repo.codeRemote, `+${baseRefName(repo, true)}:${baseRefName(repo)}`],
    { allowFailure: true, timeoutMs: 60_000 },
  );
  return fetched.code === 0
    ? undefined
    : {
        reason: `git fetch ${repo.codeRemote} ${repo.baseBranch} failed: ${firstLine(fetched.stderr)}`,
        // リモートには届いたが、base のブランチがない
        ...(/couldn't find remote ref/i.test(fetched.stderr) ? { missing: true as const } : {}),
      };
}

/** base があるかを読んだ結果（probeBase）。unknown はリモートに届かず確かめられなかった */
export type BasePresence = "present" | "absent" | "unknown";

/**
 * base があるかを読む（claim が Epic・Iteration の base を作るかを決める事実。commands/base-create-judge.ts）。
 * リモートがあれば base を取り込んで確かめ（present なら追跡ブランチは今の先端）、届かなければ unknown と理由。リモートがなければ
 * ローカルのブランチがあるか。tracked は、手元に base の ref（追跡ブランチかローカルのブランチ）があるか
 */
export async function probeBase(repo: BaseRepo): Promise<{
  presence: BasePresence;
  unknownReason?: string;
  tracked: boolean;
}> {
  let failed: Awaited<ReturnType<typeof fetchBase>>;
  try {
    failed = await fetchBase(repo);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    failed = { reason: firstLine(error.message) };
  }
  const tracked = (await baseRef(repo)) !== undefined;
  if (!repo.codeRemote) return { presence: tracked ? "present" : "absent", tracked };
  if (failed === undefined) return { presence: "present", tracked };
  if (failed.missing) return { presence: "absent", tracked };
  return { presence: "unknown", unknownReason: failed.reason, tracked };
}

/**
 * repo の baseBranch の今の先端（作る base の元になる既定の base、dg next が比べる統合の from と to。git/promotion.ts）。
 * リモートがあれば取り込んだ先端で、取り込めなければ undefined（手元の古い追跡ブランチを今の先端としない）。
 * リモートがなければローカルのブランチの先端
 */
export async function freshBaseTip(repo: BaseRepo): Promise<string | undefined> {
  try {
    if ((await fetchBase(repo)) !== undefined) return undefined;
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
  return baseTip(repo);
}

/**
 * base のブランチを start（コミットの SHA）に作る。リモートがあれば、リモートにだけ作って追跡ブランチに取り込む（ローカルのブランチは
 * 作らない。作業ブランチは追跡ブランチから切る）。リモートに同じ名前のブランチがあれば拒まれる（空の期待値の --force-with-lease。
 * 素の push は、先に作られたブランチが start の祖先なら早送りしてしまう）。利用者の pre-push のフックは回す。
 * リモートがなければローカルに作る。作れなければ理由を返す
 */
export async function createBase(
  repo: BaseRepo,
  start: string,
): Promise<{ reason: string } | undefined> {
  const ref = baseRefName(repo, true);
  try {
    const r = repo.codeRemote
      ? await runGit(
          repo.topLevel,
          ["push", `--force-with-lease=${ref}:`, repo.codeRemote, `${start}:${ref}`],
          { allowFailure: true, timeoutMs: 120_000 },
        )
      : await runGit(repo.topLevel, ["branch", "--no-track", repo.baseBranch, start], {
          allowFailure: true,
        });
    if (r.code !== 0) {
      const lines = r.stderr
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "" && !l.startsWith("hint:"));
      // 拒まれた理由は 1 行に収まらない（フックの文・「! [remote rejected]」・error の行に分かれる）ので、終わりの数行を 1 行にまとめる
      return { reason: lines.slice(-6).join(" / ") || "git could not create the branch" };
    }
    return await fetchBase(repo);
  } catch (error) {
    if (error instanceof GitError) return { reason: firstLine(error.message) };
    throw error;
  }
}

/**
 * 照合の前に、終わっていないチケットが使う base（bases。model/ticket-base.ts の basesInUse）をまとめて取り込む（sync）。
 * sync の取り込み（sync.ts の fetchCode）がリモートの設定の refspec で取り込む base は、もう取り込んであるので除き
 * （facts-judge.ts の basesOutsideRefspecs。既定の refspec なら何も残らず、リモートを待たない）、残りを 1 回の fetch で取り込む。
 * リモートにない base は外して取り込み直す（1 つないだけで、ほかの base の取り込みを止めない。その base は照合が不明として読む）。
 * 取り込めなければ理由を返す（呼ぶ側は警告にして、手元の ref で照合を続ける）。git が見つからない・時間切れ（GitError）は投げる
 */
export async function fetchBases(
  repo: GitRepo,
  bases: readonly string[],
): Promise<{ reason: string } | undefined> {
  const remote = repo.codeRemote;
  if (!remote || bases.length === 0) return undefined;
  const configured = await runGit(repo.dataDir, ["config", "--get-all", `remote.${remote}.fetch`], {
    allowFailure: true,
  });
  let rest = basesOutsideRefspecs(bases, remote, configured.stdout.split("\n").filter(Boolean));
  while (rest.length > 0) {
    const fetched = await runGit(
      repo.dataDir,
      [
        "fetch",
        remote,
        ...rest.map((base) => {
          const on = { codeRemote: remote, baseBranch: base };
          return `+${baseRefName(on, true)}:${baseRefName(on)}`;
        }),
      ],
      { allowFailure: true, timeoutMs: 60_000 },
    );
    if (fetched.code === 0) return undefined;
    const missing = /couldn't find remote ref (\S+)/i.exec(fetched.stderr)?.[1];
    const left = rest.filter((base) => `refs/heads/${base}` !== missing);
    if (missing === undefined || left.length === rest.length)
      return {
        reason: `git fetch ${remote} ${rest.join(" ")} failed: ${firstLine(fetched.stderr)}`,
      };
    rest = left;
  }
  return undefined;
}

/**
 * 1 回の判定の中で base を 1 回だけ取り込む：最初に呼ばれたときだけ fetchBase し、後の呼び出しには同じ結果を返す。
 * dg gate と dg next は、先端のマージコミットを読む（tip-merge.ts）ときと base の今の先端を読む（baseContainment）ときに同じものを渡す。
 * 検査の後の読み直し（t1152）は時間が空くので、新しく作って取り込み直す
 */
export function fetchBaseOnce(repo: BaseRepo): BaseFetch {
  let fetched: ReturnType<BaseFetch> | undefined;
  return () => (fetched ??= fetchBase(repo));
}

/**
 * 作業ブランチを切る起点の SHA（照合の base の先端）。claim が `branch_base` に記録し、同じ SHA からブランチを切る（ST-4）。
 * ここでは fetch しない（claim は findMergedLeftover で base を取り込んだ後に呼ぶ）。base がなければ undefined
 */
export async function baseTip(repo: BaseRepo): Promise<string | undefined> {
  const base = await baseRef(repo);
  return base ? await sha(repo, base) : undefined;
}

/**
 * base の今の先端（sha）と、commit がそれを含むか（品質ゲートの base の条件。EX-11）。リモートがあれば、比べる前に base を取り込む。
 * 取り込めない・base がない・比べられないときは理由（reason）を返す：手元の古い追跡 ref と比べると、base が進んでいても
 * 含むと答えてしまうため。fetch は同じ判定の中で取り込みを 1 回にまとめるもの（fetchBaseOnce）。渡さなければここで取り込む
 */
export async function baseContainment(
  repo: BaseRepo,
  commit: string,
  fetch: BaseFetch = () => fetchBase(repo),
): Promise<{ sha: string; contained: boolean } | { reason: string }> {
  try {
    const failed = await fetch();
    if (failed) return failed;
    const base = await baseRef(repo);
    if (!base) return { reason: `base branch ${repo.baseBranch} is not found` };
    const tip = await sha(repo, base);
    const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", tip, commit], {
      allowFailure: true,
    });
    // 0 は含む、1 は含まない。ほか（コミットがない など）は比べられない
    if (r.code !== 0 && r.code !== 1)
      return { reason: `git merge-base --is-ancestor failed: ${firstLine(r.stderr)}` };
    return { sha: tip, contained: r.code === 0 };
  } catch (error) {
    if (error instanceof GitError) return { reason: firstLine(error.message) };
    throw error;
  }
}

/**
 * 記録しようとするブランチ名に、前の作業でマージ済みのブランチが残っているか（ST-3）。
 * 残ったブランチの先端は base の真の祖先なので、同じ名前で claim すると照合が branch_merged で done にする。
 * 残っていればその ref を返す。先端が base と同じ（切ったばかり）・base にない作業がある・ref がないときは undefined。
 * claim の取り込みは deguboard ブランチだけなので、ここで base と対象のブランチを取り込む。取り込めなければ手元の ref で判定する
 */
export async function findMergedLeftover(
  repo: BaseRepo,
  branch: string,
): Promise<string | undefined> {
  const refs = [`refs/heads/${branch}`];
  if (repo.codeRemote) {
    const remoteRef = `refs/remotes/${repo.codeRemote}/${branch}`;
    // base に届かなければリモートに届かないとみなし、ブランチの取り込みで待たない
    const fetched =
      (await fetchBase(repo)) === undefined
        ? await runGit(
            repo.dataDir,
            ["fetch", repo.codeRemote, `+refs/heads/${branch}:${remoteRef}`],
            {
              allowFailure: true,
              timeoutMs: 60_000,
            },
          )
        : undefined;
    // リモートで消えたブランチの追跡 ref は古い名残なので見ない
    if (!fetched || !/couldn't find remote ref/i.test(fetched.stderr)) refs.push(remoteRef);
  }
  const base = await baseRef(repo);
  if (!base) return undefined;
  const baseSha = await sha(repo, base);
  for (const ref of refs) {
    if (!(await refExists(repo, ref))) continue;
    if ((await sha(repo, ref)) === baseSha) continue;
    const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", ref, base], {
      allowFailure: true,
    });
    if (r.code === 0) return shortRefName(ref);
  }
  return undefined;
}

export async function collectBranchFacts(
  repo: BaseRepo,
  branch: string,
  opts: BranchFactsOptions,
): Promise<BranchFacts> {
  const facts: Facts = {};
  const localRef = `refs/heads/${branch}`;
  const remoteRef = repo.codeRemote ? `refs/remotes/${repo.codeRemote}/${branch}` : undefined;
  const local = await refExists(repo, localRef);
  const remote = remoteRef ? await refExists(repo, remoteRef) : false;
  facts.branch_exists = local || remote;
  if (repo.codeRemote) facts.branch_pushed = remote;

  // branch_merged は読んだ値から facts-judge.ts が決める。祖先かは、決めるのに要るときだけ git に聞く
  const tip = remote ? remoteRef : local ? localRef : undefined;
  const base = await baseRef(repo);
  const input: BranchMergeInput = {
    tip: tip && base ? await sha(repo, tip) : undefined,
    base: base ? await sha(repo, base) : undefined,
    pushed: facts.branch_pushed,
    start: opts.start,
    status: opts.status,
  };
  let ancestor: boolean | undefined;
  if (tip && base && branchAncestryNeeded(input)) {
    const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", tip, base], {
      allowFailure: true,
    });
    ancestor = r.code === 0 ? true : r.code === 1 ? false : undefined;
  }
  // dg merge の記録のコミットが base に入っているか。コミットがこの clone にない（128）ときは不明のまま
  let recorded: boolean | undefined;
  if (opts.merged && base) {
    const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", opts.merged, base], {
      allowFailure: true,
    });
    recorded = r.code === 0 ? true : r.code === 1 ? false : undefined;
  }
  const merged = judgeBranchMerged({ ...input, ancestor, recorded });
  if (merged !== undefined) facts.branch_merged = merged;

  if (!opts.needPr) return { facts };
  const pr = await collectPrFacts(repo, branch, opts.pr, opts.since);
  Object.assign(facts, pr.facts);
  return {
    facts,
    ...(pr.number === undefined ? {} : { pr: pr.number }),
    ...(pr.createdAt === undefined ? {} : { prCreatedAt: pr.createdAt }),
    ...(pr.mergedAt === undefined ? {} : { prMergedAt: pr.mergedAt }),
    ...(pr.mergedHead === undefined ? {} : { prMergedHead: pr.mergedHead }),
    ...(pr.lines === undefined ? {} : { prLines: pr.lines }),
    ...(pr.missing ? { prMissing: true } : {}),
    ...(pr.ignored ? { ignoredPr: pr.ignored } : {}),
  };
}

/** gh pr view の JSON の形（取る項目は PR_FIELDS） */
interface PrView {
  number?: number;
  state: string;
  isDraft: boolean;
  mergedAt?: string | null;
  createdAt?: string | null;
  additions?: number | null;
  deletions?: number | null;
  /** PR の先端のコミット */
  headRefOid?: string | null;
  /** 変えたファイルの数（PR_FILE_FIELDS で取る） */
  changedFiles?: number | null;
  /** 変えたファイル（PR_FILE_FIELDS で取る。gh は先頭の 100 件までしか返さない） */
  files?: Array<{ path?: unknown }> | null;
}

const PR_FIELDS = "number,state,isDraft,mergedAt,createdAt,additions,deletions,headRefOid";

/** PR の追加・削除の行数（gh の additions・deletions。base との差分で、squash のコミットの行数と同じ） */
export interface PrLines {
  additions: number;
  deletions: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * マージされた PR の行数だけを採る。開いている PR の行数は push のたびに変わり、閉じた PR の行数は base に入っていないので採らない。
 * 行数が読めなければ undefined
 */
function mergedLines(data: PrView): PrLines | undefined {
  return data.state === "MERGED" && isCount(data.additions) && isCount(data.deletions)
    ? { additions: data.additions, deletions: data.deletions }
    : undefined;
}

/**
 * 記録した番号の PR の行数（`dg metrics lines` が done のチケットに後から記録する。MT-6）。
 * マージされていない・gh がない・読めないときは理由を返す
 */
export async function fetchMergedPrLines(
  repo: GitRepo,
  pr: number,
): Promise<{ lines: PrLines; reason?: undefined } | { lines?: undefined; reason: string }> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  const viewed = await viewPr(repo, String(pr));
  if (!viewed) return { reason: "Cannot read the PR with gh" };
  if ("missing" in viewed) return { reason: `PR #${pr} not found` };
  if (viewed.data.state !== "MERGED")
    return { reason: `PR #${pr} is not merged (${String(viewed.data.state).toLowerCase()})` };
  const lines = mergedLines(viewed.data);
  return lines ? { lines } : { reason: `Cannot read the changed lines of PR #${pr}` };
}

const PR_FILE_FIELDS = "number,state,changedFiles,files";

/**
 * 記録した番号の PR が変えたファイルのパス（`dg metrics sources` が振り返りの指標の元のデータとして返す。MT-8）。
 * 行数と同じく、マージされた PR だけを採る（開いている PR のファイルは push のたびに変わり、閉じた PR の変更は base に入っていない）。
 * マージされていない・gh がない・読めないときは理由を返す。gh pr view の files は先頭の 100 件までなので、
 * 件数（changedFiles）と合わないときは、欠けた一覧を返さずに理由を返す
 */
export async function fetchMergedPrFiles(
  repo: GitRepo,
  pr: number,
): Promise<{ files: string[]; reason?: undefined } | { files?: undefined; reason: string }> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  const viewed = await viewPr(repo, String(pr), PR_FILE_FIELDS);
  if (!viewed) return { reason: "Cannot read the PR with gh" };
  if ("missing" in viewed) return { reason: `PR #${pr} not found` };
  const { state, changedFiles, files } = viewed.data;
  if (state !== "MERGED")
    return { reason: `PR #${pr} is not merged (${String(state).toLowerCase()})` };
  const paths = Array.isArray(files)
    ? files.map((f) => f?.path).filter((p): p is string => typeof p === "string" && p !== "")
    : undefined;
  if (!paths || !isCount(changedFiles) || paths.length !== files?.length)
    return { reason: `Cannot read the changed files of PR #${pr}` };
  if (paths.length !== changedFiles)
    return {
      reason: `PR #${pr} changed ${changedFiles} files and gh returned ${paths.length} of them`,
    };
  return { files: paths };
}

/**
 * dg merge が記録した squash のコミット（チケットの `merged.commit`。TK-14）が変えたファイルのパス。PR を使わない形の
 * `dg metrics sources` が、PR の代わりに読む（MT-8）。squash のコミットは親が 1 つなので、親との差分がマージした変更になる。
 * 名前を変えたファイルは、gh pr view の files と同じく新しいパスだけにする（-M。diff.renames の設定に左右させない）。
 * -z でパスを引用符や \ の書き換えなしに受け取る。コミットがこの clone にない・読めないときは理由を返す
 */
export async function fetchMergedCommitFiles(
  repo: GitRepo,
  commit: string,
): Promise<{ files: string[]; reason?: undefined } | { files?: undefined; reason: string }> {
  const r = await runGit(
    repo.dataDir,
    ["diff", "--no-ext-diff", "--name-only", "-z", "-M", `${commit}^`, commit, "--"],
    { allowFailure: true },
  );
  if (r.code !== 0)
    return {
      reason: `Cannot read the changed files of the merge commit ${commit.slice(0, 12)} recorded on the ticket with git (it may not be in this clone)`,
    };
  return { files: r.stdout.split("\0").filter((p) => p !== "") };
}

/** gh pr view を番号かブランチ名で呼ぶ。PR がなければ missing、gh がない・読めない・PR を使わない形（prUnused）のときは undefined */
async function viewPr(
  repo: GitRepo,
  selector: string,
  fields: string = PR_FIELDS,
): Promise<{ data: PrView } | { missing: true } | undefined> {
  if (prUnused(repo) || !(await hasGh(repo.topLevel))) return undefined;
  try {
    const result = await runGh(repo.topLevel, ["pr", "view", selector, "--json", fields], {
      allowFailure: true,
      timeoutMs: 30_000,
    });
    if (result.code !== 0) {
      return /no pull requests found|could not find|not found/i.test(result.stderr)
        ? { missing: true }
        : undefined;
    }
    return { data: JSON.parse(result.stdout) as PrView };
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** 品質ゲート（dg gate）が見る PR の事実 */
export interface PrGateFacts {
  number: number;
  state: string;
  isDraft: boolean;
  /** gh の mergeable（MERGEABLE・CONFLICTING・UNKNOWN） */
  mergeable: string;
  /** gh の headRefOid（PR の先端のコミット）。読めなければ undefined（t750） */
  head: string | undefined;
}

/**
 * 品質ゲートの PR の事実を、番号かブランチ名で読む。PR がなければ missing、gh がない・読めないときは理由を返す。
 * PR を使わない形では gate.ts がここを呼ばない（PrFact の not_used）。呼ばれても gh は呼ばずに理由を返す
 */
export async function fetchPrGateFacts(
  repo: GitRepo,
  selector: string,
): Promise<{ pr: PrGateFacts } | { missing: true } | { reason: string }> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  if (!(await hasGh(repo.topLevel))) return { reason: "gh is not installed" };
  try {
    const result = await runGh(
      repo.topLevel,
      ["pr", "view", selector, "--json", "number,state,isDraft,mergeable,headRefOid"],
      { allowFailure: true, timeoutMs: 30_000 },
    );
    if (result.code !== 0) {
      return /no pull requests found|could not find|not found/i.test(result.stderr)
        ? { missing: true }
        : { reason: `Cannot read the PR with gh (${firstLine(result.stderr)})` };
    }
    let data: Partial<PrGateFacts> & { headRefOid?: unknown };
    try {
      data = JSON.parse(result.stdout) as typeof data;
    } catch {
      return { reason: "Cannot read the output of gh" };
    }
    if (!Number.isInteger(data.number)) return { reason: "Cannot read the PR number from gh" };
    return {
      pr: {
        number: data.number!,
        state: String(data.state ?? ""),
        isDraft: data.isDraft === true,
        mergeable: String(data.mergeable ?? "UNKNOWN"),
        head:
          typeof data.headRefOid === "string" && data.headRefOid !== ""
            ? data.headRefOid
            : undefined,
      },
    };
  } catch (error) {
    if (error instanceof GitError) return { reason: `Cannot call gh (${error.message})` };
    throw error;
  }
}

/**
 * PR の向き先（gh の baseRefName）を番号で読む（dg pr ready が commands/pr-base.ts の judgePrBase に渡す。t1331）。
 * gh がない・読めない・PR を使わない形のときは理由を返す
 */
export async function fetchPrBase(
  repo: GitRepo,
  pr: number,
): Promise<{ base: string } | { reason: string }> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  if (!(await hasGh(repo.topLevel))) return { reason: "gh is not installed" };
  try {
    const result = await runGh(repo.topLevel, ["pr", "view", String(pr), "--json", "baseRefName"], {
      allowFailure: true,
      timeoutMs: 30_000,
    });
    if (result.code !== 0)
      return { reason: `Cannot read the PR with gh (${firstLine(result.stderr)})` };
    let data: { baseRefName?: unknown };
    try {
      data = JSON.parse(result.stdout) as typeof data;
    } catch {
      return { reason: "Cannot read the output of gh" };
    }
    return typeof data.baseRefName === "string" && data.baseRefName !== ""
      ? { base: data.baseRefName }
      : { reason: "Cannot read the base branch from gh" };
  } catch (error) {
    if (error instanceof GitError) return { reason: `Cannot call gh (${error.message})` };
    throw error;
  }
}

/**
 * PR の向き先を base に変える（照合が、積み上げた作業の base を付け替えた後に呼ぶ。commands/base-retarget.ts）。
 * `gh pr edit --base` で変え、失敗したら REST（gh api の pulls）で変え直す：gh pr edit は GraphQL で PR の projectCards も引き、
 * 環境によってエラーになる（t637）。もう base を向いている PR に呼んでも通る。変えられなければ理由を返す
 * （gh がない・PR を使わない形・どちらの呼び方も失敗した）
 */
export async function editPrBase(
  repo: GitRepo,
  pr: number,
  base: string,
): Promise<{ reason: string } | undefined> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  if (!(await hasGh(repo.topLevel))) return { reason: "gh is not installed" };
  try {
    const edited = await runGh(repo.topLevel, ["pr", "edit", String(pr), "--base", base], {
      allowFailure: true,
      timeoutMs: 60_000,
    });
    if (edited.code === 0) return undefined;
    const patched = await runGh(
      repo.topLevel,
      [
        "api",
        "--method",
        "PATCH",
        `repos/{owner}/{repo}/pulls/${pr}`,
        "-f",
        `base=${base}`,
        "--silent",
      ],
      { allowFailure: true, timeoutMs: 60_000 },
    );
    return patched.code === 0
      ? undefined
      : { reason: `gh pr edit failed: ${firstLine(edited.stderr) || firstLine(patched.stderr)}` };
  } catch (error) {
    if (error instanceof GitError) return { reason: `Cannot call gh (${error.message})` };
    throw error;
  }
}

/** 時刻の文字列だけを採る（gh は null を返しうる） */
const isoOrUndefined = (value: unknown): string | undefined =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;

/**
 * PR の作成時刻（ISO）。`ticket update --pr` が実装の Run を閉じるときの finished_at（RN-6）。
 * gh がない・PR が見つからない・読めないときは理由を返し、呼び出し側が今の時刻を使う
 */
export async function fetchPrCreatedAt(
  repo: GitRepo,
  pr: number,
): Promise<{ createdAt: string; reason?: undefined } | { createdAt?: undefined; reason: string }> {
  if (prUnused(repo)) return { reason: PR_UNUSED_REASON };
  const viewed = await viewPr(repo, String(pr));
  if (!viewed) return { reason: "Cannot read the PR with gh" };
  if ("missing" in viewed) return { reason: `PR #${pr} not found` };
  const createdAt = isoOrUndefined(viewed.data.createdAt);
  return createdAt ? { createdAt } : { reason: `Cannot read the creation time of PR #${pr}` };
}

async function collectPrFacts(
  repo: GitRepo,
  branch: string,
  pr: number | undefined,
  since: string | undefined,
): Promise<{
  facts: Facts;
  number?: number;
  createdAt?: string;
  mergedAt?: string;
  mergedHead?: string;
  lines?: PrLines;
  missing?: boolean;
  ignored?: { number: number; state: string; createdAt: string };
}> {
  const missing = { facts: { pr_open: false, pr_draft: false, pr_merged: false }, missing: true };
  const viewed = await viewPr(repo, pr ? String(pr) : branch);
  if (!viewed) return { facts: {} };
  if ("missing" in viewed) return missing;
  const data = viewed.data;
  const createdAt = isoOrUndefined(data.createdAt);
  // 前の作業の PR かは facts-judge.ts が決める。外した PR は PR がないと読み、番号が読めれば照合が警告する
  if (
    isEarlierWorkPr(
      { state: data.state, createdAt },
      { recorded: pr !== undefined, branchAt: since },
    )
  ) {
    return Number.isInteger(data.number) && (data.number as number) > 0 && createdAt !== undefined
      ? {
          ...missing,
          ignored: { number: data.number as number, state: data.state, createdAt },
        }
      : missing;
  }
  const facts: Facts = {
    pr_open: data.state === "OPEN",
    pr_draft: data.isDraft,
    pr_merged: data.state === "MERGED",
  };
  const mergedAt = isoOrUndefined(data.mergedAt);
  const lines = mergedLines(data);
  const mergedHead =
    data.state === "MERGED" && typeof data.headRefOid === "string" && data.headRefOid !== ""
      ? data.headRefOid
      : undefined;
  return Number.isInteger(data.number) && (data.number as number) > 0
    ? {
        facts,
        number: data.number as number,
        ...(createdAt ? { createdAt } : {}),
        ...(mergedAt ? { mergedAt } : {}),
        ...(mergedHead ? { mergedHead } : {}),
        ...(lines ? { lines } : {}),
      }
    : { facts };
}

/**
 * 作業ブランチの追跡ブランチにあって base にないコミット（マージを除く）の、sha とコミッタの時刻（push の近似、ISO）。
 * lint が実装の Run の期間に入らないコミットを探すのに使う。fetch はしない（照合と同じく手元の ref を読む）。
 * リモートがない・追跡ブランチがない（push していない・マージ後に消した）・base がないときは undefined
 */
export async function branchCommitTimes(
  repo: BaseRepo,
  branch: string,
): Promise<{ sha: string; at: string }[] | undefined> {
  if (!repo.codeRemote) return undefined;
  const ref = `refs/remotes/${repo.codeRemote}/${branch}`;
  if (!(await refExists(repo, ref))) return undefined;
  const base = await baseRef(repo);
  if (!base) return undefined;
  const r = await runGit(
    repo.dataDir,
    ["log", "--no-merges", "--format=%H %cI", `${base}..${ref}`],
    {
      allowFailure: true,
    },
  );
  if (r.code !== 0) return undefined;
  const commits: { sha: string; at: string }[] = [];
  for (const line of r.stdout.split("\n")) {
    const [sha, at] = line.trim().split(" ");
    if (sha && isoOrUndefined(at) !== undefined) commits.push({ sha, at: at as string });
  }
  return commits;
}

/**
 * 作業ブランチに最後に push したコミットの時刻（ISO、UTC）。リモートの追跡ブランチの先端のコミットの時刻で、
 * 照合ともう一度の claim が、開いたままの手直しの Run を閉じる finished_at にする（RN-6）。
 * fetch を渡せばそのブランチだけ取り込んでから読む（照合は fetchAll の後に呼ぶので渡さない）。
 * リモートがない・追跡ブランチがない（push していない・マージ後に消した）・読めないときは undefined
 */
export async function lastPushedAt(
  repo: GitRepo,
  branch: string,
  opts: { fetch?: boolean } = {},
): Promise<string | undefined> {
  return (await remoteTip(repo, branch, opts))?.at;
}

/** 作業ブランチのリモートの先端（追跡ブランチ。リモートがなければローカルの先端。reviewTip）の SHA と、そのコミットの時刻（ISO、UTC） */
export interface BranchTip {
  sha: string;
  at: string;
  /** 先端がマージコミットのときの事実（withTipMerge が足す。tip-merge.ts）。マージコミットでない・読んでいないときはない */
  merge?: TipMerge;
}

/**
 * 作業ブランチのリモートの先端の SHA とコミットの時刻。lastPushedAt と同じ読み方（fetch・読めないときは undefined）。
 * 見直しの新しさ（dg gate の review・dg next の段階）は、見直しに記録した SHA があればこの SHA と比べ、なければ時刻と比べる（t763）。
 * コードのリモートがないときは、reviewTip がローカルの先端を代わりに読む
 */
export async function remoteTip(
  repo: GitRepo,
  branch: string,
  opts: { fetch?: boolean } = {},
): Promise<BranchTip | undefined> {
  if (!repo.codeRemote) return undefined;
  const ref = `refs/remotes/${repo.codeRemote}/${branch}`;
  if (opts.fetch) {
    const fetched = await runGit(
      repo.dataDir,
      ["fetch", repo.codeRemote, `+refs/heads/${branch}:${ref}`],
      { allowFailure: true, timeoutMs: 60_000 },
    );
    // リモートで消えたブランチの追跡 ref は古い名残なので見ない
    if (fetched.code !== 0 && /couldn't find remote ref/i.test(fetched.stderr)) return undefined;
  }
  return tipOf(repo, ref);
}

/** ref の先端の SHA とコミットの時刻（ISO、UTC）。ref がない・読めないときは undefined */
async function tipOf(repo: GitRepo, ref: string): Promise<BranchTip | undefined> {
  if (!(await refExists(repo, ref))) return undefined;
  const r = await runGit(repo.dataDir, ["log", "-1", "--format=%H %cI", ref], {
    allowFailure: true,
  });
  const [tip, raw] = r.stdout.trim().split(" ");
  const at = isoOrUndefined(raw);
  return tip && at !== undefined ? { sha: tip, at: toIsoDateTime(new Date(at)) } : undefined;
}

/**
 * 見直しの新しさ（dg gate の review・dg next の段階。RN-10）を比べる作業ブランチの先端。コードのリモートがあればリモートの先端
 * （remoteTip。fetch を渡せば取り込む）、なければローカルの先端（refs/heads/<branch>。取り込む先がないので fetch は見ない）。
 * リモートがないと push がなく、見直しが記録するローカルの先端のほかに比べる先端がないため（t1239）
 */
export async function reviewTip(
  repo: GitRepo,
  branch: string,
  opts: { fetch?: boolean } = {},
): Promise<BranchTip | undefined> {
  return repo.codeRemote ? remoteTip(repo, branch, opts) : tipOf(repo, `refs/heads/${branch}`);
}

/**
 * 作業ブランチのローカルの先端（refs/heads/<branch>）の SHA。見直しの Run と保留の見直しの結果が、見直した状態として記録する（t763）。
 * fetch はしない。ブランチがない・読めないときは undefined
 */
export function localTip(repo: GitRepo, branch: string): Promise<string | undefined> {
  return commitOf(repo, `refs/heads/${branch}`);
}

/**
 * base の追跡 ref（baseRefName。リモートがなければローカルの base）の先端の SHA。fetch はしない（呼ぶ側が fetchBase で取り込む）。
 * ref がない・読めないときは undefined
 */
export function trackedBaseTip(repo: BaseRepo): Promise<string | undefined> {
  return commitOf(repo, baseRefName(repo));
}

/** ref が指すコミットの SHA。ref がない・コミットでない・読めないときは undefined */
async function commitOf(repo: GitRepo, ref: string): Promise<string | undefined> {
  const r = await runGit(repo.dataDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    allowFailure: true,
  });
  const out = r.stdout.trim();
  return r.code === 0 && out ? out : undefined;
}
