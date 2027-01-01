// dg の外の変更を見つける（SY-7・SY-8、ADR-026）。データのリポジトリ（.git/deguboard）を dg のコマンドを通さずに書き換えたら、
// dg が次にコマンドを実行するとき（runCommand）と Stop のフックで見つける。フックの粗い拒否（PreToolUse）の取りこぼしを事後に補う。
//   - コミット：dg が作るコミットはメッセージの末尾に印（DG_COMMIT_TRAILER）を持つ。基準の HEAD より後で、データのリモート（repo.dataRemote）の
//     データのブランチ（repo.dataBranch）にまだないコミットのうち、印のないものを dg の外のコミットとする（リモートから取り込んだコミットは、書いた人の dg が確かめている）
//   - 未コミットの変更：commit.mode が batch・manual なら dg 自身も作業ツリーに変更を残す。dg は書き込みのロックを放す前に、
//     作業ツリーの変更のあるファイルとその中身のハッシュを基準に記録する。今の作業ツリーが基準と違えば、違うファイルを dg の外の変更とする
//   基準は deguboard-local/outside-baseline.json（マシンごと）。初めて確かめるとき（基準がない）は今の状態を基準にする。
//   - 履歴：基準の HEAD が今の HEAD の祖先でなければ、dg の外の変更とする。dg 自身の rebase と CAS のやり直しはロックの中で行い、
//     放す前に基準を記録するので取り違えない。rebase の途中（落ちた dg の残り・人が始めたもの）は比べず rebasing を返す（rebase.ts）
//   書き込みのロックの中で見つけたら書かない（見つけた変更を dg のコミットに入れて隠さない）。dg adopt が今の状態を基準にして取り込む
//   見つけないもの（受け入れる）：権限管理や偽装の防止はしないので、印を付けたコミットと基準のファイルの書き換えは見ない。
//   基準はマシンごとなので、別のマシンでの書き換えはそのマシンの dg が見つけ、push 済みの外のコミットは取り込んだ側では見ない
//   （書いたマシンの dg が push の前の書き込みで見つける）

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { lockHeld } from "./lock.js";
import { rebaseInProgress, rebaseLeftByDg } from "./rebase.js";
import { dataRemoteRef, type GitRepo } from "./repo.js";
import { runGit } from "./run.js";
import { setAsidePending } from "./set-aside.js";
import { CONFIG_FILE } from "../storage/paths.js";
import { hasConflictMarkers, isUnmergedStatus, unresolvedFiles } from "./unresolved-judge.js";

/** dg が作るコミットのメッセージの末尾の行（git のトレーラーの形）。これのないコミットは dg の外のもの */
export const DG_COMMIT_TRAILER = "Deguboard-Commit: dg";

const BASELINE_FILE = "outside-baseline.json";

/** 基準：最後に確かめた HEAD と、そのときの作業ツリーの変更（パス → 中身のハッシュ。消えたファイルは "deleted"） */
export interface OutsideBaseline {
  head: string;
  dirty: Record<string, string>;
}

export interface OutsideCommit {
  sha: string;
  subject: string;
  files: string[];
}

export interface OutsideFile {
  path: string;
  /** changed：基準と中身が違う（足した・書き換えた・消した）。reverted：dg が残した変更が戻された */
  change: "changed" | "reverted";
}

export interface OutsideChanges {
  /** 基準の HEAD。dg の外のコミットを捨てるときの戻り先 */
  baseline: string;
  commits: OutsideCommit[];
  files: OutsideFile[];
  /** 基準の HEAD が今の HEAD の祖先でない（dg の外で dg のコミットを捨てたか書き換えた） */
  rewritten: boolean;
}

/**
 * rebasing：rebase の途中（rebase.ts）。途中の HEAD と作業ツリーは外の変更と比べない（基準と違って見えるが外の変更ではない）。
 * byDg は dg の残したもの（印がある）か。書き込みの入口（settleRebase）が取り消すか止める
 */
export type OutsideCheck =
  | { kind: "clean"; initial: boolean }
  | { kind: "found"; changes: OutsideChanges }
  | { kind: "rebasing"; byDg: boolean }
  /**
   * 前の dg が取り込みの前に退けた変更が、作業ツリーに戻らないまま残っている（set-aside.ts）。作業ツリーは基準と違って見えるが
   * 外の変更ではないので比べない。書き込みの入口（settleRebase）が戻すか、戻せなければ止める
   */
  | { kind: "set_aside" };

/** ある時点で読んだ HEAD と作業ツリーの変更（dirtyFiles）。HEAD か作業ツリーが変わるまで正しい */
export interface WorktreeState {
  head: string;
  dirty: Record<string, string>;
  /** dirty のうち、解いていない競合の残るファイル（WorktreeChanges の unresolved） */
  unresolved: string[];
  /** 変更のないファイルのうち、競合の印の残るもの（WorktreeChanges の committed） */
  committed: string[];
}

/**
 * 書き込みのロックの中で外の変更を確かめたときに読んだ状態（inspectOutsideLocked）。ロックの中の処理が同じ問い合わせを繰り返さずに使う（t1046）。
 * state は、ロックを持つ間はほかの dg が書かないので、この処理が HEAD か作業ツリーを変えるまで正しい。読まなかったとき
 * （基準がまだない・HEAD がない）は undefined。recorded は、基準のファイルが state と同じ中身か（同じなら記録し直しても変わらない）
 */
export interface LockedOutsideCheck {
  check: OutsideCheck;
  state: WorktreeState | undefined;
  recorded: boolean;
}

const git = (repo: GitRepo, args: string[]) =>
  runGit(repo.dataDir, args, { localDir: repo.localDir, allowFailure: true });

const baselinePath = (repo: Pick<GitRepo, "localDir">) => path.join(repo.localDir, BASELINE_FILE);

async function readBaseline(repo: GitRepo): Promise<OutsideBaseline | undefined> {
  const text = await readFile(baselinePath(repo), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const d = JSON.parse(text) as Partial<OutsideBaseline>;
    if (typeof d.head !== "string" || typeof d.dirty !== "object" || d.dirty === null)
      return undefined;
    return { head: d.head, dirty: d.dirty };
  } catch {
    return undefined;
  }
}

async function headOf(repo: GitRepo): Promise<string | undefined> {
  const r = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** 作業ツリーの変更（worktreeChanges）：変更のあるファイルと、そのうち解いていない競合の残るもの */
export interface WorktreeChanges {
  /** 変更のあるファイルと、その中身のハッシュ（消えたものは "deleted"） */
  dirty: Record<string, string>;
  /** 解いていない競合の残るファイル（git が未解決とするものと、競合の印の残るもの。unresolved-judge.ts）。パスの順 */
  unresolved: string[];
  /** 変更のない（コミット済みの）ファイルのうち、競合の印の残るもの。ここで読むのは config.yaml だけ */
  committed: string[];
}

/**
 * 作業ツリーの変更のあるファイルと、そのうち解いていない競合の残るものを、1 回の git status と変更のあるファイルの読み取りで読む。
 * 無視したファイルは見ない。変更のないファイルは config.yaml だけを読む：前の版の dg が競合の印ごとコミットした config.yaml は
 * 読めず、設定が既定の値（別の commit.mode・別のリモート）になるので、設定の値に頼る前に止められるようにする。
 * ほかのコミット済みのファイルの印は、push の前に見る（sync.ts の markedInUnpushed）
 */
export async function worktreeChanges(repo: GitRepo): Promise<WorktreeChanges> {
  const r = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries = r.stdout.split("\0");
  const paths: string[] = [];
  const unmerged: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (isUnmergedStatus(entry.slice(0, 2))) unmerged.push(entry.slice(3));
    // 名前の変更とコピーは、次の要素に元のパスが続く
    if (entry[0] === "R" || entry[0] === "C") paths.push(entries[++i] ?? "");
  }
  const dirty: Record<string, string> = {};
  const marked: string[] = [];
  for (const p of paths.filter(Boolean).sort()) {
    const bytes = await readFile(path.join(repo.dataDir, p)).catch(() => undefined);
    dirty[p] = bytes ? createHash("sha256").update(bytes).digest("hex") : "deleted";
    if (bytes && hasConflictMarkers(p, bytes.toString("utf8"))) marked.push(p);
  }
  const committed: string[] = [];
  if (!(CONFIG_FILE in dirty)) {
    const text = await readFile(path.join(repo.dataDir, CONFIG_FILE), "utf8").catch(() => "");
    if (hasConflictMarkers(CONFIG_FILE, text)) committed.push(CONFIG_FILE);
  }
  return { dirty, unresolved: unresolvedFiles({ unmerged, marked }), committed };
}

/** 作業ツリーの変更のあるファイルと、その中身のハッシュ（消えたものは "deleted"）。無視したファイルは見ない */
export async function dirtyFiles(repo: GitRepo): Promise<Record<string, string>> {
  return (await worktreeChanges(repo)).dirty;
}

/**
 * 今の状態を基準に記録する。known.head は、呼び出し側が書き込みのロックの中で読み、その後に動かしていない HEAD
 * （渡されれば rev-parse を聞き直さない。t1075）。作業ツリーの変更はいつも読み直す
 */
export async function recordBaseline(repo: GitRepo, known: { head?: string } = {}): Promise<void> {
  // 途中の HEAD を基準にしない（中止できずに残った rebase を、次の書き込みの入口が片付けるまで基準を動かさない）
  if (await rebaseInProgress(repo)) return;
  // 取り込みの前に退けた変更がまだ戻っていない間も、基準を動かさない（退けて空になった作業ツリーを基準にすると、
  // 次の書き込みの入口が戻した変更が、dg の外の変更に見える。set-aside.ts）
  if (await setAsidePending(repo)) return;
  const head = known.head ?? (await headOf(repo));
  if (head === undefined) return;
  const baseline: OutsideBaseline = { head, dirty: await dirtyFiles(repo) };
  await writeFileAtomic(baselinePath(repo), `${JSON.stringify(baseline)}\n`);
}

/**
 * 書き込みの入口が、前の dg の退けた変更を自分で作業ツリーに戻した後の基準を、事実から決める（acceptPutBack）。
 * 落ちた dg がしたこと（取り込みと、戻した変更）だけを基準に入れ、その間の人の変更は入れない：
 *   - 作業ツリー：戻した変更のファイル（files）だけを今の中身（now）にする。取り込んだ変更と統合されて、退ける前と中身が違いうる。
 *     ほかのファイルは前の基準のままにするので、人が足した・書き換えたファイルは、続く確かめが外の変更として見つける
 *   - HEAD：前の基準が今の HEAD の祖先でないとき（落ちた dg の rebase が、まだ送っていないコミットを積み直した）だけ、
 *     追跡 ref の先端（rebasedOnto。今の HEAD の祖先のときだけ渡す）に進める。その上の印のないコミットは、続く確かめが見つける
 */
export function baselineAfterPutBack(facts: {
  baseline: OutsideBaseline;
  /** 戻した変更のファイル */
  files: readonly string[];
  /** 今の作業ツリーの変更（dirtyFiles） */
  now: Readonly<Record<string, string>>;
  /** 前の基準の HEAD が今の HEAD の祖先でなく、追跡 ref の先端が今の HEAD の祖先のときの、その先端 */
  rebasedOnto: string | undefined;
}): OutsideBaseline {
  const dirty = { ...facts.baseline.dirty };
  for (const file of facts.files) {
    const hash = facts.now[file];
    if (hash === undefined) delete dirty[file];
    else dirty[file] = hash;
  }
  return { head: facts.rebasedOnto ?? facts.baseline.head, dirty };
}

/**
 * 書き込みの入口（withWriteLock）が、前の dg の退けた変更を自分で作業ツリーに戻した（set-aside.ts の settleSetAside）後に呼ぶ。
 * 戻した分だけ基準を進め、続く外の変更の確かめが、dg の取り込みと戻した変更を外の変更として止めないようにする（baselineAfterPutBack）。
 * 基準がまだなければ何もしない
 */
export async function acceptPutBack(repo: GitRepo, files: readonly string[]): Promise<void> {
  const baseline = await readBaseline(repo);
  if (!baseline) return;
  let rebasedOnto: string | undefined;
  if (repo.dataRemote && !(await isAncestor(repo, baseline.head))) {
    const tip = (await git(repo, ["rev-parse", "--verify", "--quiet", dataRemoteRef(repo)])).stdout;
    if (tip.trim() !== "" && (await isAncestor(repo, tip.trim()))) rebasedOnto = tip.trim();
  }
  const next = baselineAfterPutBack({ baseline, files, now: await dirtyFiles(repo), rebasedOnto });
  await writeFileAtomic(baselinePath(repo), `${JSON.stringify(next)}\n`);
}

/**
 * データのリモートの追跡 ref（dataRemoteRef。データのリモートがなければ null）の読み方。省けば repo から。
 * Stop の速い経路（fast-hook.ts）は、リモートの名前とデータのブランチ名を読むのに config（yaml・zod）を読むので、
 * 要るとき（基準の HEAD から HEAD が動いたとき）だけ読む関数を渡す（t786）
 */
type RemoteOf = () => Promise<string | null>;

/** 基準の HEAD より後で、データのリモートのデータのブランチにない、印のないコミット（新しい順） */
async function outsideCommits(
  repo: GitRepo,
  base: string,
  remoteOf: RemoteOf,
): Promise<OutsideCommit[]> {
  const known = await git(repo, ["cat-file", "-e", `${base}^{commit}`]);
  // 基準のコミットがない（履歴を作り直した）ときは、リモートにないコミットだけを見る。リモートもなければ見ない
  const remote = (await remoteOf()) ?? undefined;
  const hasRemote =
    remote !== undefined &&
    (await git(repo, ["show-ref", "--verify", "--quiet", remote])).code === 0;
  if (known.code !== 0 && !hasRemote) return [];
  const range = known.code === 0 ? [`${base}..HEAD`] : ["HEAD"];
  const r = await git(repo, [
    "log",
    "--invert-grep",
    "--fixed-strings",
    `--grep=${DG_COMMIT_TRAILER}`,
    "--format=%x1e%H%x1f%s",
    "--name-only",
    ...range,
    ...(hasRemote ? ["--not", remote!] : []),
    "--",
  ]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\x1e")
    .filter((block) => block.trim())
    .map((block) => {
      const [first, ...rest] = block.split("\n");
      const [sha, subject] = first!.split("\x1f");
      return { sha: sha!, subject: subject ?? "", files: rest.filter(Boolean) };
    });
}

/**
 * 生きた dg が書き込みのロックを持っているか。持っている間は作業ツリーが書きかけなので、未コミットの変更は見ない
 * （その dg がロックを放す前に基準を記録する）。落ちた dg が残した古いロックは持たないとみなす（検査を黙って弱めない）
 */
const writeLocked = (repo: GitRepo) => lockHeld(repo.localDir, "write");

/** 基準のコミットが今の HEAD の祖先か（dg の外で履歴を捨てた・書き換えたなら偽） */
async function isAncestor(repo: GitRepo, base: string): Promise<boolean> {
  return (await git(repo, ["merge-base", "--is-ancestor", base, "HEAD"])).code === 0;
}

/** 基準のファイルの中身（比べるために文字のまま読む） */
const baselineText = (repo: GitRepo) => readFile(baselinePath(repo), "utf8").catch(() => "");

/**
 * 基準と今の状態を比べる。印のないコミットは基準によらず見つかる（dg のコミットは印を持つ）。作業ツリーと履歴の書き換えは、
 * 比べている間に基準が変わらず、ほかの dg が書き込みのロックを持たなかったときだけ見る（stable が偽なら捨てる）
 */
async function compare(
  repo: GitRepo,
  baseline: OutsideBaseline,
  remoteOf: RemoteOf,
): Promise<{
  commits: OutsideCommit[];
  files: OutsideFile[];
  rewritten: boolean;
  state?: WorktreeState;
}> {
  const head = await headOf(repo);
  if (head === undefined) return { commits: [], files: [], rewritten: false };
  const commits = head === baseline.head ? [] : await outsideCommits(repo, baseline.head, remoteOf);
  const rewritten = head !== baseline.head && !(await isAncestor(repo, baseline.head));
  const files: OutsideFile[] = [];
  const { dirty: now, unresolved, committed } = await worktreeChanges(repo);
  for (const [p, hash] of Object.entries(now))
    if (baseline.dirty[p] !== hash) files.push({ path: p, change: "changed" });
  // dg が残した変更が消えた：HEAD が進んでいれば dg のコミットに入ったとみなす（印のないコミットは上で見つかる）
  if (head === baseline.head)
    for (const p of Object.keys(baseline.dirty))
      if (!(p in now)) files.push({ path: p, change: "reverted" });
  return { commits, files, rewritten, state: { head, dirty: now, unresolved, committed } };
}

/**
 * dg の外の変更を確かめる。基準がなければ clean（initial）。opts.underLock は、呼び出し側が書き込みのロックを持っていること。
 * 持っていなければ、ほかの dg の書き込み（ロックを取ってから基準を記録して放すまで）と重なりうるので、比べる前後で基準とロックを確かめ、
 * 重なったら比べ直す。重なり続けたら、作業ツリーと履歴の書き換えは見ずに、印のないコミットだけを返す（並べて動く dg の書きかけを取り違えない）。
 * opts.remote はデータのリモートの追跡 ref の読み方（RemoteOf）
 */
export async function checkOutside(
  repo: GitRepo,
  opts: { underLock?: boolean; remote?: RemoteOf } = {},
): Promise<OutsideCheck> {
  return (await inspectOutside(repo, opts)).check;
}

/**
 * 書き込みのロックの中で dg の外の変更を確かめ、そのときに読んだ HEAD と作業ツリーの変更も返す（LockedOutsideCheck）。
 * 呼び出し側が書き込みのロックを持っていること（持たずに読んだ状態は、ほかの dg の書き込みで古くなる）
 */
export function inspectOutsideLocked(repo: GitRepo): Promise<LockedOutsideCheck> {
  return inspectOutside(repo, { underLock: true });
}

async function inspectOutside(
  repo: GitRepo,
  opts: { underLock?: boolean; remote?: RemoteOf },
): Promise<LockedOutsideCheck> {
  const remoteOf = opts.remote ?? (async () => (repo.dataRemote ? dataRemoteRef(repo) : null));
  // 生きた dg が書き込みのロックを持つ間の rebase はその dg の取り込みなので、下の比べ方（書きかけを捨てる）に任せる
  if ((await rebaseInProgress(repo)) && (opts.underLock || !(await writeLocked(repo))))
    return {
      check: { kind: "rebasing", byDg: await rebaseLeftByDg(repo) },
      state: undefined,
      recorded: false,
    };
  // 退けたままの変更も同じ（生きた dg がロックを持つ間は、その dg の取り込みの途中）
  if ((await setAsidePending(repo)) && (opts.underLock || !(await writeLocked(repo))))
    return { check: { kind: "set_aside" }, state: undefined, recorded: false };
  for (let attempt = 0; ; attempt++) {
    const before = await baselineText(repo);
    const baseline = await readBaseline(repo);
    if (!baseline) {
      // 初めて確かめる：今の状態を基準にする（ロックの中なら、持ち主が放す前に記録する。ほかの dg が書き込み中なら任せる）
      if (!opts.underLock && !(await writeLocked(repo))) await recordBaseline(repo);
      return { check: { kind: "clean", initial: true }, state: undefined, recorded: false };
    }
    const lockedBefore = !opts.underLock && (await writeLocked(repo));
    const found = await compare(repo, baseline, remoteOf);
    const stable =
      opts.underLock ||
      (!lockedBefore && !(await writeLocked(repo)) && (await baselineText(repo)) === before);
    if (!stable && attempt < 2) continue;
    const files = stable ? found.files : [];
    const rewritten = stable && found.rewritten;
    if (found.commits.length === 0 && files.length === 0 && !rewritten)
      return {
        check: { kind: "clean", initial: false },
        state: found.state,
        // HEAD が基準と同じで違うファイルもない（変えた・戻したのどちらもない）なら、基準の変更の一覧も今と同じ
        recorded: stable && found.state?.head === baseline.head,
      };
    return {
      check: {
        kind: "found",
        changes: { baseline: baseline.head, commits: found.commits, files, rewritten },
      },
      state: found.state,
      recorded: false,
    };
  }
}

/** 書き込みのロックの中で dg の外の変更を見つけたときの例外（書く前に止め、外の変更を dg のコミットに入れない） */
export function outsideError(changes: OutsideChanges, command = "dg"): OperationError {
  return new OperationError(
    "OUTSIDE_CHANGES",
    `The data repository has changes made outside dg, so ${command} does not write. ${outsideRemedy(changes)}`,
    describeOutside(changes),
  );
}

/** 見つけた変更の一覧の文（警告・エラー・フックの理由に使う） */
export function describeOutside(changes: OutsideChanges): string {
  const parts: string[] = [];
  if (changes.files.length > 0)
    parts.push(
      `Uncommitted changes: ${changes.files
        .map((f) => (f.change === "reverted" ? `${f.path} (a dg change was reverted)` : f.path))
        .join(", ")}`,
    );
  for (const c of changes.commits)
    parts.push(
      `Commit ${c.sha.slice(0, 7)} "${c.subject}": ${c.files.join(", ") || "(no file changes)"}`,
    );
  if (changes.rewritten)
    parts.push(
      `The baseline commit ${changes.baseline.slice(0, 7)} is not an ancestor of the current HEAD (history was discarded or rewritten outside dg)`,
    );
  return parts.join(". ");
}

/**
 * 見つけたときの取り込み方と捨て方（dg adopt --help と戻し方が同じ。エージェントの扱いは dg guide overview の「Changes outside dg」）。
 * 画面が訳の表の鍵にするので、文は 1 つの文字列で書く（分けて + でつなぐと、packages/web の l10n.test.ts が鍵を core のソースに見つけられない）
 */
export function outsideAdoptOrDiscard(changes: OutsideChanges): string {
  return `Once you have confirmed that the changes outside dg are correct, take them in with dg adopt (it makes the current state the baseline after running the checks). Changes written by an older dg (an old VS Code extension or CLI) also look like outside changes, so in that case align the versions and then take them in with dg adopt. To discard them, the human reverts the uncommitted changes in the deguboard worktree with git restore --staged --worktree (delete added files; pending dg changes are reverted too), removes the commits made outside dg with git reset --keep ${changes.baseline.slice(0, 12)}, and then makes the current state the baseline with dg adopt (for how agents handle this, see "Changes outside dg" in dg guide overview)`;
}

/** 見つけたときの戻し方：dg のコマンドで書く規則と、取り込み方と捨て方（outsideAdoptOrDiscard） */
export function outsideRemedy(changes: OutsideChanges): string {
  return `Write the data (.git/deguboard/) only with dg commands. ${outsideAdoptOrDiscard(changes)}`;
}
