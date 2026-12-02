// リポジトリの位置の解決（requirements.md 5.1、ADR-034）

import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OperationError } from "../errors.js";
import type { UserSource } from "../model/actor.js";
import type { ReviewMode } from "../model/review-mode.js";
import { NO_DATA_REMOTE } from "../model/data-remote.js";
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
   * データ（deguboard ブランチ）を fetch・push するリモート（config の git.data_remote。省けば git.remote と同じ）。
   * なければ、またはなしにした（git.data_remote が none）なら null（同期なしで動く。SY-6。git.data_remote を設定したのにないときの扱いは missingDataRemote）
   */
  dataRemote: string | null;
  /**
   * データのリモートでのデータのブランチ名（config の git.data_branch。省けば deguboard）。fetch・push・外の変更の検出はこのブランチだけを見る。
   * 手元のデータの worktree のブランチは名前によらず LOCAL_DATA_BRANCH（worktree.ts）で、push は LOCAL_DATA_BRANCH:dataBranch
   */
  dataBranch: string;
  baseBranch: string;
  /**
   * 見直しとマージの進め方（config の review.mode）。local なら PR を使わず、gh を呼ばない。
   * gh を呼ぶかの分かれ目はこの値だけで、gh を呼ぶ関数が先に見る（model/review-mode.ts の prUnused）
   */
  reviewMode: ReviewMode;
}

/** リモート・データのブランチ名・base_branch・進め方は後から決める（config を読む前に呼ぶため） */
export type RepoPaths = Omit<
  GitRepo,
  "codeRemote" | "dataRemote" | "dataBranch" | "baseBranch" | "reviewMode"
>;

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

export async function resolveRepoPaths(cwd: string): Promise<RepoPaths> {
  let topLevel: string;
  let commonDir: string;
  try {
    topLevel = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
    const raw = (await runGit(topLevel, ["rev-parse", "--git-common-dir"])).stdout.trim();
    commonDir = path.resolve(topLevel, raw);
  } catch (error) {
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
export async function resolveRemote(paths: RepoPaths, name: string): Promise<string | null> {
  const result = await runGit(paths.topLevel, ["remote", "get-url", name], { allowFailure: true });
  return result.code === 0 ? name : null;
}

/** `dg init --data-remote` に URL を渡したときに dg が足すリモートの名前 */
export const DATA_REMOTE_NAME = "deguboard-data";

/** 設定したデータのリモートがこのクローンにないときのエラー。オフライン（SY-6）とみなさず、足し方を案内する */
export function dataRemoteMissingError(name: string): OperationError {
  return new OperationError(
    "DATA_REMOTE_MISSING",
    `The data remote ${name} (config's git.data_remote) is not in this clone, so the data cannot be fetched or pushed. Add it with git remote add ${name} <URL of the data repository>, then run the command again`,
  );
}

/**
 * config が git.data_remote で名指ししたデータのリモートが、このクローンにないときのその名前。あるか、名指ししていなければ undefined。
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
 * `--data-remote` の値が、リモートの名前でなく URL（かパス）に見えるか。ensureDataRemote と dg setup check が同じ見分け方をする
 */
export function looksLikeRemoteUrl(nameOrUrl: string): boolean {
  return !nameOrUrl.startsWith("-") && /[/:]/.test(nameOrUrl);
}

/**
 * `dg init --data-remote` の値（リモートの名前か URL）を、データのリモートの名前にする。
 * その名前のリモートがあればそのまま。URL（かパス）なら、同じ URL のリモートがあればその名前、なければ DATA_REMOTE_NAME で足す。
 * どちらでもなければ（ない名前）、黙って同期なしにせずエラーにする
 */
export async function ensureDataRemote(paths: RepoPaths, nameOrUrl: string): Promise<string> {
  if (await resolveRemote(paths, nameOrUrl)) return nameOrUrl;
  if (!looksLikeRemoteUrl(nameOrUrl)) throw dataRemoteMissingError(nameOrUrl);
  const listed = await runGit(paths.topLevel, ["config", "--get-regexp", "^remote\\..*\\.url$"], {
    allowFailure: true,
  });
  for (const line of listed.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0 && line.slice(at + 1) === nameOrUrl)
      return line.slice("remote.".length, at - ".url".length);
  }
  if (await resolveRemote(paths, DATA_REMOTE_NAME)) {
    throw new OperationError(
      "GIT_ERROR",
      `The remote ${DATA_REMOTE_NAME} already exists with another URL, so ${nameOrUrl} cannot be added under that name. Add it under another name with git remote add <name> ${nameOrUrl}, then pass that name to --data-remote`,
    );
  }
  await runGit(paths.topLevel, ["remote", "add", DATA_REMOTE_NAME, nameOrUrl]);
  return DATA_REMOTE_NAME;
}

/**
 * リモートの URL を Web で開ける URL（https://github.com/owner/repo）に直す。PR へのリンクに使う（UI-4）。
 * https・ssh:// と scp 形式（git@host:owner/repo）だけを直し、認証情報・ポート・末尾の .git は落とす。ローカルのパスなどは null
 */
export function webUrlOf(url: string): string | null {
  const trimmed = url.trim();
  const scp = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+)$/.exec(trimmed);
  let host: string;
  let pathname: string;
  if (scp) {
    host = scp[1]!;
    pathname = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!["https:", "http:", "ssh:", "git+ssh:"].includes(parsed.protocol)) return null;
    host = parsed.hostname;
    pathname = parsed.pathname;
  }
  const repoPath = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || repoPath.split("/").length < 2) return null;
  return `https://${host}/${repoPath}`;
}

/**
 * 画面に出すリモートの URL。認証情報だけを落とし、ほかは書いたまま返す（ローカルのパスも出す。設定画面のリモートの欄。UI-14）。
 * http(s) などは利用者の部分（`user:token@`）をまるごと落とす（トークンを利用者名の位置に書く URL もあるため）。
 * ssh は利用者名（git@）がつなぎ方の一部なので残し、パスワード（`:pw`）だけを落とす。scp 形式（git@host:path）はパスワードを書けないのでそのまま
 */
export function displayRemoteUrl(url: string): string {
  const trimmed = url.trim();
  // 利用者の部分は最初の / までの最後の @ まで（パスワードに @ を書いても残さない）
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)@(.*)$/i.exec(trimmed);
  if (!m) return trimmed;
  const [, scheme, userinfo, rest] = m as unknown as [string, string, string, string];
  if (/ssh/i.test(scheme)) {
    const user = userinfo.split(":")[0]!;
    return user ? `${scheme}${user}@${rest}` : `${scheme}${rest}`;
  }
  return `${scheme}${rest}`;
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
  const listed = await runGit(repo.topLevel, ["config", "--get-regexp", "^remote\\..*\\.url$"], {
    allowFailure: true,
  });
  const byName = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (at <= 0) continue;
    const name = line.slice("remote.".length, at - ".url".length);
    if (!byName.has(name)) byName.set(name, displayRemoteUrl(line.slice(at + 1)));
  }
  return [...byName]
    .map(([name, url]) => ({ name, url }))
    .sort((a, b) => a.name.localeCompare(b.name));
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
// requireIdentity（やめた Project の片付け・書き込みの入口・まとめ待ちのコミットがそれぞれ呼ぶ）が、同じ 3 つのキーを 1 回の git で読む。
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
