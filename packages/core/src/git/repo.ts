// リポジトリの位置の解決（requirements.md 5.1、ADR-034）

import { mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OperationError } from "../errors.js";
import type { UserSource } from "../model/actor.js";
import type { ReviewMode } from "../model/review-mode.js";
import { NO_DATA_REMOTE } from "../model/data-remote.js";
import {
  dataRemoteMissingText,
  decideDataRemote,
  displayRemoteUrl,
  looksLikeRemoteUrl,
  webUrlOf,
  type DataRemoteDecision,
  type KnownRemote,
} from "../model/remote-url.js";
import { shellQuote } from "../shell-quote.js";
import { pathExists } from "../storage/exists.js";
import { GitError, runGit } from "./run.js";

export interface GitRepo {
  /** dg を呼んだ作業ツリーの最上位 */
  topLevel: string;
  /** 絶対パスの git common dir（worktree からでも同じ場所） */
  commonDir: string;
  /** deguboard ブランチを checkout した専用 worktree */
  dataDir: string;
  /** Git 管理外の置き場所（ロック・hooks 無効化・索引） */
  localDir: string;
  /** コードのリモート（作業ブランチ・PR の照合・gh の先。config の git.remote）。なければ null */
  codeRemote: string | null;
  /**
   * データ（deguboard ブランチ）を fetch・push するリモートの名前（config の git.data_remote。省けば git.remote と同じ。
   * URL を書いてあれば、同じリポジトリを指すリモートの名前。resolveDataRemote）。
   * なければ、またはなしにした（git.data_remote が none）なら null（同期なしで動く。SY-6。git.data_remote を設定したのにないときの扱いは missingDataRemote）
   */
  dataRemote: string | null;
  /**
   * データのリモートでのデータのブランチ名（config の git.data_branch。省けば deguboard）。fetch・push・外の変更の検出はこのブランチだけを見る。
   * 手元のデータの worktree のブランチは名前によらず LOCAL_DATA_BRANCH（worktree.ts）で、push は LOCAL_DATA_BRANCH:dataBranch
   */
  dataBranch: string;
  /**
   * 見直しとマージの進め方（config の review.mode）。local なら PR を使わず、gh を呼ばない。
   * gh を呼ぶかの分かれ目はこの値だけで、gh を呼ぶ関数が先に見る（model/review-mode.ts の prUnused）
   */
  reviewMode: ReviewMode;
}

/**
 * base（作業ブランチの元で、マージの向き先になるブランチ）を決めた repo。base はリポジトリに 1 つではなくチケットごとに違う
 * （TK-15）ので、GitRepo は base を持たず、base を読む git の関数はこの型を受ける：呼ぶ側が、どのチケットの base で
 * 読むかを onBase で決めないと呼べない
 */
export interface BaseRepo extends GitRepo {
  baseBranch: string;
}

/** repo を、base（ブランチ名）で読む形にする */
export function onBase(repo: GitRepo, base: string): BaseRepo {
  return { ...repo, baseBranch: base };
}

/** リモート・データのブランチ名・進め方は後から決める（config を読む前に呼ぶため） */
export type RepoPaths = Omit<GitRepo, "codeRemote" | "dataRemote" | "dataBranch" | "reviewMode">;

/** データのリモートの追跡 ref（refs/remotes/<データのリモート>/<データのブランチ名>）。データの追跡 ref の名前はここだけで作る */
export function dataRemoteRef(repo: Pick<GitRepo, "dataRemote" | "dataBranch">): string {
  return `refs/remotes/${repo.dataRemote}/${repo.dataBranch}`;
}

/**
 * データのブランチがデータのリモートにあると、このクローンが知っているか（追跡 ref があるか）。fetch はせず、手元の ref だけを見る。
 * データのリモートをなしにする判定（commands/data-remote-none.ts）に渡す事実。データのリモートがなければ false
 */
export async function hasDataRemoteRef(
  repo: Pick<GitRepo, "topLevel" | "dataRemote" | "dataBranch">,
): Promise<boolean> {
  if (repo.dataRemote === null) return false;
  const found = await runGit(
    repo.topLevel,
    ["show-ref", "--verify", "--quiet", dataRemoteRef(repo)],
    {
      allowFailure: true,
    },
  );
  return found.code === 0;
}

/**
 * 作業フォルダに使えない（ない・フォルダでない）ときの文。使えるか、確かめられなければ undefined。
 * node は、プログラムがないときも作業フォルダがないときも同じ ENOENT を返すので、git の失敗だけからは見分けられない。
 * git が失敗した後にだけ呼ぶ（普段の呼び出しでは確かめない）
 */
export async function directoryProblem(cwd: string): Promise<string | undefined> {
  try {
    if ((await stat(cwd)).isDirectory()) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOTDIR は、途中がファイルのパス（<ファイル>/x）
    if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    return `The directory ${cwd} does not exist. Check the path (the one given with -C, or the folder that is open), then run dg again`;
  }
  return `${cwd} is not a directory. Check the path (the one given with -C, or the folder that is open), then run dg again`;
}

export async function resolveRepoPaths(cwd: string): Promise<RepoPaths> {
  let topLevel: string;
  let commonDir: string;
  try {
    topLevel = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
    const raw = (await runGit(topLevel, ["rev-parse", "--git-common-dir"])).stdout.trim();
    commonDir = path.resolve(topLevel, raw);
  } catch (error) {
    const problem = await directoryProblem(cwd);
    if (problem !== undefined) throw new OperationError("GIT_ERROR", problem);
    if (error instanceof GitError && error.kind === "missing") {
      throw new OperationError("GIT_ERROR", "git not found. Install git 2.30 or later");
    }
    throw new OperationError(
      "GIT_ERROR",
      `${cwd} is not inside a Git repository. dg keeps the board in a Git repository: create one with git init (or move into an existing one), then run dg again`,
      String(error),
    );
  }
  return { topLevel, commonDir, ...repoDirsOf(commonDir) };
}

/** git common dir の下の置き場所：データ worktree（deguboard/）と Git 管理外の deguboard-local/。拡張の見張り（watch.ts）も同じ場所をここで求める */
export function repoDirsOf(commonDir: string): Pick<GitRepo, "dataDir" | "localDir"> {
  return {
    dataDir: path.join(commonDir, "deguboard"),
    localDir: path.join(commonDir, "deguboard-local"),
  };
}

/** deguboard-local/ と hooks を無効にする空ディレクトリを用意する */
export async function ensureLocalDir(localDir: string): Promise<void> {
  await mkdir(path.join(localDir, "no-hooks"), { recursive: true });
  await mkdir(path.join(localDir, "locks"), { recursive: true });
}

/** 名前のリモートがあればその名前、なければ null */
export async function resolveRemote(
  paths: Pick<GitRepo, "topLevel">,
  name: string,
): Promise<string | null> {
  const result = await runGit(paths.topLevel, ["remote", "get-url", name], { allowFailure: true });
  return result.code === 0 ? name : null;
}

/**
 * 設定したデータのリモート（名前か URL）がこのクローンで使えないときのエラー。オフライン（SY-6）とみなさず、足し方を案内する
 * （文は model/remote-url.ts の dataRemoteMissingText）
 */
export function dataRemoteMissingError(value: string): OperationError {
  return new OperationError("DATA_REMOTE_MISSING", dataRemoteMissingText(value).stopped);
}

/**
 * config が git.data_remote で名指ししたデータのリモート（名前か URL）が、このクローンで使えないときのその値。使えるか、名指ししていなければ undefined。
 * URL は dg が手元のリモートに結ぶので（resolveDataRemote）、使えないのは足す名前がふさがっているときと、認証情報を含むとき。
 * git.data_remote を省いたリポジトリは、リモートがなくても今までどおり同期なしで動く（SY-6）。
 * データのリモートをなしにした（NO_DATA_REMOTE）ときも、名指しではないので同じく同期なしで動く
 */
export function missingDataRemote(
  repo: Pick<GitRepo, "dataRemote">,
  config: { git: { data_remote: string } },
): string | undefined {
  const named = config.git.data_remote;
  return repo.dataRemote === null && named && named !== NO_DATA_REMOTE ? named : undefined;
}

/**
 * dg が足したリモートに付ける印（git config の remote.<名前>.addedByDeguboard）。URL を変えた後に足す名前を決めるとき、
 * 前の URL で dg が足したリモート（残して次の名前で足す）と、人が足したリモート（止めて案内する）を見分ける
 */
const ADDED_BY_DG_KEY = "addedByDeguboard";

/**
 * このクローンのリモート（git config の remote.<名前>.url と dg の印）を、git config に書いてある順で返す。
 * 1 つのリモートに URL が複数あれば最初のもの（fetch が使う URL）。URL は書いてあるまま（認証情報を含みうるので、文や画面に出さない）
 */
async function readRemotes(paths: Pick<GitRepo, "topLevel">): Promise<KnownRemote[]> {
  // git config は節と変数の名前を小文字にして返す（リモートの名前はそのまま）
  const marker = ADDED_BY_DG_KEY.toLowerCase();
  const listed = await runGit(
    paths.topLevel,
    ["config", "--get-regexp", `^remote\\..*\\.(url|${marker})$`],
    { allowFailure: true },
  );
  const byName = new Map<string, { url?: string; addedByDg: boolean }>();
  for (const line of listed.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    const dot = key.lastIndexOf(".");
    const name = key.slice("remote.".length, dot);
    const remote = byName.get(name) ?? { addedByDg: false };
    byName.set(name, remote);
    if (key.slice(dot + 1) === marker) remote.addedByDg = line.slice(at + 1) === "true";
    else remote.url ??= line.slice(at + 1);
  }
  return [...byName].flatMap(([name, r]) =>
    r.url === undefined ? [] : [{ name, url: r.url, addedByDg: r.addedByDg }],
  );
}

/**
 * dg が足したリモート（印のあるもの）の名前を、git config に書いてある順で返す。チームの URL を変えるたびに番号を付けた名前で
 * 増えるので、dg uninstall が残すものとして、今のデータのリモートのほかにこれもすべて挙げる
 */
export async function remotesAddedByDg(paths: Pick<GitRepo, "topLevel">): Promise<string[]> {
  return (await readRemotes(paths)).filter((r) => r.addedByDg).map((r) => r.name);
}

type UnboundDataRemote = Exclude<DataRemoteDecision, { kind: "use" | "add" }>;

/**
 * データのリモートの値（名前か URL）を手元のリモートの名前に結び、URL に当たるリモートがなければ足す（判定は model/remote-url.ts の
 * decideDataRemote）。結べなければその理由を返す。dg はデータの状態を追跡 ref（dataRemoteRef）で読むので、URL を git に直接渡さず、
 * 必ず名前のあるリモートに結ぶ。URL に見えない値は、今までどおりその名前のリモートがあるかだけを見る
 */
async function bindDataRemote(
  paths: Pick<GitRepo, "topLevel">,
  value: string,
  source: "init" | "config",
): Promise<string | UnboundDataRemote> {
  if (!looksLikeRemoteUrl(value)) return (await resolveRemote(paths, value)) ?? { kind: "missing" };
  return bindUrlDataRemote(
    {
      read: () => readRemotes(paths),
      add: async (name, url) => {
        const added = await runGit(paths.topLevel, ["remote", "add", name, url], {
          allowFailure: true,
        });
        return added.code === 0 ? null : added.stderr.trim();
      },
      mark: async (name) => {
        const marked = await runGit(
          paths.topLevel,
          ["config", `remote.${name}.${ADDED_BY_DG_KEY}`, "true"],
          { allowFailure: true },
        );
        return marked.code === 0;
      },
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    value,
    source,
  );
}

/** bindUrlDataRemote が git に頼む操作（テストは git なしの代わりを渡す） */
export interface DataRemoteIo {
  /** 手元のリモートを読む */
  read(): Promise<KnownRemote[]>;
  /** リモートを足す。足せたら null、足せなければその理由（git の stderr） */
  add(name: string, url: string): Promise<string | null>;
  /** dg が足した印を付ける。書けたか */
  mark(name: string): Promise<boolean>;
  wait(ms: number): Promise<void>;
}

/**
 * 足すのと印を付けるのに失敗したとき、次に試すまでの待ち時間（ミリ秒）。読む経路（画面の更新・Stop のフック・同時の CLI）でも
 * 足すので、同時に動いた別の dg が git config の lock（.git/config.lock）を持っている短い間だけ待つ
 */
const DATA_REMOTE_RETRY_WAITS_MS = [10, 30, 60, 100];

/**
 * URL で書いたデータのリモートを手元のリモートに結ぶ。当たるリモートがなければ足し、足せなければ短く待って読み直す：
 * 同時に動いた別の dg が先に足していれば、読み直しで当たるそのリモートを使う。別の dg の書き込みが済む前に読み直しても
 * 止まらないよう、決まった回数まで繰り返す。それでも足せず、当たるリモートもないときだけ、git の理由を付けて止まる
 */
export async function bindUrlDataRemote(
  io: DataRemoteIo,
  value: string,
  source: "init" | "config",
): Promise<string | UnboundDataRemote> {
  let failure = "";
  // 足すたびに、その前に読み直す。最後に足せなかった後も 1 回読み直してから止まる（読むのは待ち時間の数 + 1 回）
  for (let attempt = 0; ; attempt++) {
    const decision = decideDataRemote(value, await io.read(), source);
    if (decision.kind === "use") {
      if (decision.markAsDg) await markAddedByDg(io, decision.name);
      return decision.name;
    }
    // 読み直したら足す名前が人の足したリモートでふさがっていたときも、その理由（taken）を返す
    if (decision.kind !== "add") return decision;
    if (attempt === DATA_REMOTE_RETRY_WAITS_MS.length)
      throw new OperationError(
        "GIT_ERROR",
        `git remote add ${decision.name} failed ${attempt} times and no remote of this clone points to the data repository, so the data remote could not be added. Run the command again; if it fails again, see git's message and check that no other process holds the lock of the git config (config.lock in the git directory)`,
        failure,
      );
    const failed = await io.add(decision.name, decision.url);
    if (failed === null) {
      await markAddedByDg(io, decision.name);
      return decision.name;
    }
    failure = failed;
    await io.wait(DATA_REMOTE_RETRY_WAITS_MS[attempt]!);
  }
}

/**
 * dg が足した印を付ける。別の dg が git config の lock を持っていて書けなければ、短く待って繰り返す。それでも書けなくても
 * 止めない：リモートは使えるので続け、印は次にこのリモートを読んだ dg が付ける（decideDataRemote の markAsDg）
 */
async function markAddedByDg(io: DataRemoteIo, name: string): Promise<void> {
  for (const wait of DATA_REMOTE_RETRY_WAITS_MS) {
    if (await io.mark(name)) return;
    await io.wait(wait);
  }
  await io.mark(name);
}

/**
 * `dg init --data-remote` の値（リモートの名前か URL）を、データのリモートの名前にする（URL に当たるリモートがなければ足す）。
 * 結べなければ（ない名前・足す名前がふさがっている）、黙って同期なしにせずエラーにする
 */
export async function ensureDataRemote(
  paths: Pick<GitRepo, "topLevel">,
  nameOrUrl: string,
): Promise<string> {
  const bound = await bindDataRemote(paths, nameOrUrl, "init");
  if (typeof bound === "string") return bound;
  if (bound.kind !== "taken") throw dataRemoteMissingError(nameOrUrl);
  const url = displayRemoteUrl(nameOrUrl);
  throw new OperationError(
    "GIT_ERROR",
    `The remote ${bound.name} already exists with another URL, so ${url} cannot be added under that name. Add it under another name with git remote add <name> ${shellQuote(url)}, then pass that name to --data-remote`,
  );
}

/**
 * config のデータのリモートの値（git.data_remote か、省いたときの git.remote。名前か URL）を、データのリモートの名前にする
 * （URL に当たるリモートがなければ足す）。結べなければ null：呼び出し側は同期なしで動かし、名指しした値なら
 * missingDataRemote が見つけて、push の要る操作を止める。設定を読む経路（openContext と、ストアを開かない resolveConfigDataRemote）が呼ぶ
 */
export async function resolveDataRemote(
  paths: Pick<GitRepo, "topLevel">,
  nameOrUrl: string,
): Promise<string | null> {
  const bound = await bindDataRemote(paths, nameOrUrl, "config");
  return typeof bound === "string" ? bound : null;
}

/**
 * config のデータのリモートの値が今結ばれるリモートの名前。resolveDataRemote と同じ決め方で、リモートを足さない
 * （init が個人の設定に書くかの判定と、設定画面のデータのリモートの欄が使う）。当たるリモートがなければ null
 */
export async function findDataRemote(
  paths: Pick<GitRepo, "topLevel">,
  nameOrUrl: string,
): Promise<string | null> {
  const decision = await inspectDataRemote(paths, nameOrUrl);
  return decision.kind === "use" ? decision.name : null;
}

/**
 * config のデータのリモートの値を、リモートを足さずに結んだ判定（decideDataRemote の結果）。findDataRemote が名前だけを返すのに対し、
 * 当たるリモートがないときに足せるか（add）・足せない理由（taken・credentials）も返す。dg uninstall が次にすることを決めるのに使う。
 * URL に見えない値は、bindDataRemote と同じくその名前のリモートがあるかだけを見る
 */
export async function inspectDataRemote(
  paths: Pick<GitRepo, "topLevel">,
  nameOrUrl: string,
): Promise<DataRemoteDecision> {
  if (!looksLikeRemoteUrl(nameOrUrl))
    return (await resolveRemote(paths, nameOrUrl)) === null
      ? { kind: "missing" }
      : { kind: "use", name: nameOrUrl };
  return decideDataRemote(nameOrUrl, await readRemotes(paths), "config");
}

/** このクローンのリモート（名前と画面に出す URL）。config.show --fields が返し、設定画面がリモートの欄の下に出す */
export interface RemoteView {
  name: string;
  /** 認証情報を落とした URL（displayRemoteUrl） */
  url: string;
}

/**
 * このクローンのリモートを名前の順で返す（git config の remote.<name>.url。1 つのリモートに URL が複数あれば最初のもの）。
 * URL は認証情報を落として返す
 */
export async function listRemotes(repo: Pick<GitRepo, "topLevel">): Promise<RemoteView[]> {
  return (await readRemotes(repo))
    .map(({ name, url }) => ({ name, url: displayRemoteUrl(url) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * config のデータのリモートの値（名前か URL）が今結ばれるリモートの、名前と画面に出す URL。決めるのは findDataRemote
 * （リモートを足さない）。当たるリモートがなければ null。config.show が設定画面に渡す
 */
export async function findDataRemoteView(
  paths: Pick<GitRepo, "topLevel">,
  nameOrUrl: string,
): Promise<RemoteView | null> {
  const name = await findDataRemote(paths, nameOrUrl);
  if (name === null) return null;
  return (await listRemotes(paths)).find((r) => r.name === name) ?? null;
}

/** コードのリモートの Web の URL（PR へのリンクの元）。リモートがない・直せなければ null */
export async function remoteWebUrl(
  repo: Pick<GitRepo, "topLevel" | "codeRemote">,
): Promise<string | null> {
  if (!repo.codeRemote) return null;
  const result = await runGit(repo.topLevel, ["remote", "get-url", repo.codeRemote], {
    allowFailure: true,
  });
  return result.code === 0 ? webUrlOf(result.stdout) : null;
}

export async function isInitialized(paths: RepoPaths): Promise<boolean> {
  return pathExists(path.join(paths.dataDir, ".git"));
}

/** 主体と作者を決める git config のキー（defaultUser と requireIdentity が読む） */
const IDENTITY_KEYS = ["deguboard.user", "user.name", "user.email"] as const;
type IdentityKey = (typeof IDENTITY_KEYS)[number];

// 主体と作者の git config の値を、1 回の操作の中で GitRepo ごとに覚える（t1075）。文脈を開くときの defaultUser と、書き込みの中の
// requireIdentity（書き込みの入口・まとめ待ちのコミットがそれぞれ呼ぶ）が、同じ 3 つのキーを 1 回の git で読む。
// git config は dg の書き込みでは変わらないので、操作の途中で読み直す理由がない。操作の終わり（runCommand）に forgetIdentityConfig で捨てる：
// 文脈を持ち続ける入口（dg serve・VS Code 拡張）で、人が操作の間に git config を直したら、次の操作が読み直す
const identityConfigs = new WeakMap<object, Promise<Partial<Record<IdentityKey, string>>>>();

/**
 * IDENTITY_KEYS の値（前後の空白を落とす）。同じキーが複数あれば、git config --get と同じく最後の値。
 * -z の出力は、1 件ごとに「キー、改行、値、NUL」（値のないキーは改行もない）
 */
function identityConfig(
  repo: Pick<GitRepo, "dataDir">,
): Promise<Partial<Record<IdentityKey, string>>> {
  const known = identityConfigs.get(repo);
  if (known) return known;
  const pattern = `^(${IDENTITY_KEYS.map((k) => k.replace(".", "\\.")).join("|")})$`;
  const read = runGit(repo.dataDir, ["config", "-z", "--get-regexp", pattern], {
    allowFailure: true,
  }).then((r) => {
    const values: Partial<Record<IdentityKey, string>> = {};
    for (const entry of r.stdout.split("\0")) {
      const at = entry.indexOf("\n");
      const key = at < 0 ? entry : entry.slice(0, at);
      if ((IDENTITY_KEYS as readonly string[]).includes(key))
        values[key as IdentityKey] = at < 0 ? "" : entry.slice(at + 1).trim();
    }
    return values;
  });
  identityConfigs.set(repo, read);
  // 失敗（git が起動できないなど）は覚えずに、次の呼び出しで読み直す。
  // 覚えがこの読みのままのときだけ消す（forgetIdentityConfig の後に始まった新しい読みの覚えを消さない）
  read.catch(() => {
    if (identityConfigs.get(repo) === read) identityConfigs.delete(repo);
  });
  return read;
}

/** 覚えた主体と作者の git config の値を捨てる。操作の終わりに runCommand が呼ぶ（identityConfigs のコメント） */
export function forgetIdentityConfig(repo: Pick<GitRepo, "dataDir">): void {
  identityConfigs.delete(repo);
}

/** コミットの作者が決まるか。決まらなければ IDENTITY_MISSING（捏造しない） */
export async function requireIdentity(
  repo: Pick<GitRepo, "dataDir">,
): Promise<{ name: string; email: string }> {
  const config = await identityConfig(repo);
  const name = config["user.name"];
  const email = config["user.email"];
  if (!name || !email) {
    throw new OperationError(
      "IDENTITY_MISSING",
      "Set user.name and user.email in git (used as the author of claims and records)",
    );
  }
  return { name, email };
}

/**
 * 主体の既定のユーザ名と出どころ。git config の deguboard.user、なければ user.name、なければ OS のユーザ名（ホスト名は含めない）。
 * deguboard.user は人ごとの設定（--global かリポジトリの .git/config）で、環境変数の届かない入口（VS Code）でも効く
 */
export async function defaultUser(
  repo: Pick<GitRepo, "dataDir">,
): Promise<{ user: string; source: Extract<UserSource, "git-config" | "user.name" | "os"> }> {
  const config = await identityConfig(repo);
  for (const [key, source] of [
    ["deguboard.user", "git-config"],
    ["user.name", "user.name"],
  ] as const) {
    const name = config[key];
    if (name) return { user: name, source };
  }
  return { user: osUserName(), source: "os" };
}

/**
 * OS のユーザ名。passwd に項目がない環境（コンテナで任意の UID を使うときなど）では os.userInfo() が例外を投げるので、
 * そのときは環境変数 USER、USERNAME（Windows）の順に使い、どちらもなければ "unknown" にする（主体名は必ず決まる）。
 * 引数はテストで差し替えるためのもの
 */
export function osUserName(
  userInfo: () => { username: string } = () => os.userInfo(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    const name = userInfo().username;
    if (name) return name;
  } catch {
    // passwd に項目がない。下の代わりの値を使う
  }
  return env["USER"] || env["USERNAME"] || "unknown";
}
