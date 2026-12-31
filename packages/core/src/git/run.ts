// git と gh を execFile で引数配列として呼ぶ（シェルを経由しない。ADR-008）

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { redactUrlCredentials } from "../model/remote-url.js";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** missing はプログラムがない、no_directory は動かす作業フォルダがない（か、フォルダでない） */
export type GitErrorKind = "missing" | "no_directory" | "exit" | "timeout";

/**
 * 失敗の文に入る URL の認証情報の扱い。git と gh は伏せる（redact）。ほかのプログラム（runProcess）は書いたまま出す。
 * 伏せるのは失敗の文になるものだけ：エラーの文（コマンドの行と stderr）、エラーに載せる引数、結果の stderr。
 * 標準出力は変えない（リモートの URL を読んで照合に使う。git remote get-url・git config --get-regexp）。
 * git は接続の失敗では URL を自分で伏せるが、認証の失敗では利用者名の位置のトークンを残す
 * （could not read Password for 'https://<token>@host'）。fetch・push・ls-remote のどれを呼ぶ側も stderr をそのまま警告や
 * エラーに載せるので、呼ぶ側ごとでなく、文を作るここで通す（t1553）
 */
type Shown = (text: string) => string;
const asWritten: Shown = (text) => text;

export class GitError extends Error {
  constructor(
    readonly kind: GitErrorKind,
    /** 呼んだ引数（git と gh は、URL の認証情報を伏せたもの） */
    readonly args: readonly string[],
    readonly result: ExecResult | undefined,
    message: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface RunOptions {
  timeoutMs?: number;
  /** true なら終了コードが 0 以外でも投げずに ExecResult を返す */
  allowFailure?: boolean;
  /** 追加の環境変数 */
  env?: Record<string, string>;
}

// dg が hook や他ツールから呼ばれたときに漏れてくると別のリポジトリに書いてしまう変数
const STRIPPED_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
];

function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...extra,
  };
  for (const k of STRIPPED_ENV) delete env[k];
  return env;
}

/**
 * 作業フォルダに使えない（ない・フォルダでない）ときの文。使えるか、確かめられなければ undefined。
 * node は、プログラムがないときも作業フォルダがないときも同じ ENOENT を返すので、失敗だけからは見分けられない。
 * 実行が失敗した後にだけ呼ぶ（普段の呼び出しでは確かめない）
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

function exec(
  file: string,
  args: readonly string[],
  cwd: string,
  opts: RunOptions,
  shown: Shown,
): Promise<ExecResult> {
  /** エラーに載せる引数（実際に呼ぶ引数は args のまま） */
  const shownArgs = args.map(shown);
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        cwd,
        env: cleanEnv(opts.env),
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, rawStderr) => {
        const stderr = shown(rawStderr);
        const e = error as
          | (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string })
          | null;
        if (e && e.code === "ENOENT") {
          // 動いている間に作業フォルダが消えたときも ENOENT になる（t1599）
          void directoryProblem(cwd).then((problem) =>
            reject(
              problem === undefined
                ? new GitError("missing", shownArgs, undefined, `${file} not found`)
                : new GitError("no_directory", shownArgs, undefined, problem),
            ),
          );
          return;
        }
        if (e && (e.killed || e.signal === "SIGTERM") && typeof e.code !== "number") {
          reject(
            new GitError(
              "timeout",
              shownArgs,
              { stdout, stderr, code: -1 },
              `${file} ${shownArgs[0] ?? ""} did not finish in time`,
            ),
          );
          return;
        }
        const code = e ? (typeof e.code === "number" ? e.code : 1) : 0;
        const result = { stdout, stderr, code };
        if (code !== 0 && !opts.allowFailure) {
          reject(
            new GitError(
              "exit",
              shownArgs,
              result,
              `${file} ${shownArgs.join(" ")} failed (exit ${code}): ${stderr.trim()}`,
            ),
          );
          return;
        }
        resolve(result);
      },
    );
    // stdin を閉じる。閉じないと `hash-object --stdin` のように標準入力を読むコマンドが待ち続ける
    child.stdin?.end();
  });
}

/** 利用者の hooks（husky など）が deguboard worktree への commit で動かないよう、空の hooksPath を前置する */
function gitBaseArgs(localDir: string | undefined): string[] {
  return localDir ? ["-c", `core.hooksPath=${path.join(localDir, "no-hooks")}`] : [];
}

/**
 * git の任意のロックを取らない（--no-optional-locks と同じ）。status などの読みは、index を新しくするために index.lock を取って
 * index を書き直す。読み（画面の状態の読み・dg status）は書き込みのロック（withLock）の外で走るので、同時の dg の書き込み
 * （add・commit）が index.lock: File exists で落ちる。読みと書き込みを呼び分けずにすべての git に付ける：書き込みに要るロック
 * （add・commit・rebase・reset）は任意のロックではないので変わらない（t944）
 */
const NO_OPTIONAL_LOCKS = { GIT_OPTIONAL_LOCKS: "0" };

export async function runGit(
  cwd: string,
  args: readonly string[],
  opts: RunOptions & { localDir?: string } = {},
): Promise<ExecResult> {
  return exec(
    "git",
    [...gitBaseArgs(opts.localDir), ...args],
    cwd,
    { ...opts, env: { ...NO_OPTIONAL_LOCKS, ...opts.env } },
    redactUrlCredentials,
  );
}

export async function runGh(
  cwd: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<ExecResult> {
  return exec("gh", args, cwd, opts, redactUrlCredentials);
}

/**
 * git・gh 以外のプログラムを引数配列で呼ぶ（品質ゲートの検査・worktree.setup・dg hooks check のハンドラの確かめ）。
 * 出力は書いたまま返す（利用者が設定したコマンドの出力で、git の失敗の文ではない）
 */
export async function runProcess(
  cwd: string,
  file: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<ExecResult> {
  return exec(file, args, cwd, opts, asWritten);
}
