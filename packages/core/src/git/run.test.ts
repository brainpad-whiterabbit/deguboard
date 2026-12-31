// run.ts の失敗：プログラムがないのと作業フォルダがないのを見分ける（t1599）。
// 失敗の文（エラーの文・エラーに載せる引数・stderr）の URL の認証情報を伏せる（t1553）。
// 文の中の URL の落とし方の組み合わせは model/remote-url.test.ts が網羅し、ここは失敗の文が出ていく道ごとに確かめる。
// 偽の git と gh を PATH の先頭に置く（本物のトークンも外のホストも使わない。core のテストはサーバーを立てない）

import { existsSync } from "node:fs";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitError, runGh, runGit, runProcess } from "./run.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const TOKEN = "dummy-token";
const URL_WITH_TOKEN = `https://${TOKEN}@example.invalid/team/kanban.git`;
const URL_SHOWN = "https://example.invalid/team/kanban.git";
/** サーバーが認証を求めたときの git の文。git は接続の失敗と違い、この文の利用者名を伏せない */
const AUTH_FAILURE = `fatal: could not read Password for 'https://${TOKEN}@example.invalid': terminal prompts disabled`;
const AUTH_FAILURE_SHOWN =
  "fatal: could not read Password for 'https://example.invalid': terminal prompts disabled";

/**
 * 引数の言葉で動きを決める偽のプログラム：auth は受け取った引数を標準出力に、認証の失敗の文を stderr に書いて 128、
 * ok は URL を標準出力と stderr に書いて 0、slow は stderr に書き、書き終えた印（<自分のパス>.written）を置いてから終わらない
 */
const FAKE = `#!/bin/sh
for a in "$@"; do
  case "$a" in
    auth)
      echo "$*"
      echo "${AUTH_FAILURE}" >&2
      exit 128
      ;;
    ok)
      echo "${URL_WITH_TOKEN}"
      echo "From ssh://git:${TOKEN}@example.invalid/team/kanban.git" >&2
      exit 0
      ;;
    slow)
      echo "${AUTH_FAILURE}" >&2
      : > "$0.written"
      exec sleep 30
      ;;
  esac
done
exit 0
`;

/** 偽の git・gh・other を置いたディレクトリを PATH の先頭にして fn を動かす（run.ts は呼ぶたびに process.env を読む） */
async function withFakes<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "deguboard-run-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["git", "gh", "other"]) {
    await writeFile(path.join(dir, name), FAKE);
    await chmod(path.join(dir, name), 0o755);
  }
  const before = process.env["PATH"];
  process.env["PATH"] = `${dir}${path.delimiter}${before ?? ""}`;
  try {
    return await fn(dir);
  } finally {
    process.env["PATH"] = before;
  }
}

async function thrown(run: () => Promise<unknown>): Promise<GitError> {
  const error = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GitError);
  return error as GitError;
}

/**
 * 偽のコマンドが書いた stderr を読んでから時間切れになった呼び出しのエラー。混んだマシンでは、起動だけで時間切れになるか、
 * 書いた stderr を読む前に時間切れで捨てられ、コードが正しくても stderr が空になるので、時間切れを延ばして呼び直す。
 * stderr をいつも落とす不具合は、どの回も空になって最後の throw で落ちる
 */
async function timedOutAfterReading(
  name: "git" | "gh",
  run: (dir: string, timeoutMs: number) => Promise<unknown>,
): Promise<GitError> {
  for (const timeoutMs of [300, 1_200, 4_800, 9_600]) {
    const { error, written } = await withFakes(async (dir) => ({
      error: await thrown(() => run(dir, timeoutMs)),
      written: existsSync(path.join(dir, `${name}.written`)),
    }));
    if (written && error.result?.stderr) return error;
  }
  throw new Error(
    `時間切れの前に、偽の ${name} が stderr を書き終えなかったか、書いた stderr を読めなかった`,
  );
}

/** エラーから読める文字をすべてつなぐ（文・引数・stderr。標準出力は除く） */
const failureText = (e: GitError) =>
  [e.message, e.stack ?? "", ...e.args, e.result?.stderr ?? ""].join("\n");

// node は、プログラムがないときも作業フォルダがないときも ENOENT を返す（t1599）
describe("プログラムか作業フォルダがないときの失敗", () => {
  it("作業フォルダがなければ no_directory でそのことを、フォルダがあればプログラムがないことを伝える（allowFailure でも投げる）", async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "deguboard-run-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const missing = path.join(dir, "missing");
    const before = process.env["PATH"];
    for (const [name, run] of [
      ["git", runGit],
      ["gh", runGh],
    ] as const) {
      const call = (cwd: string) => thrown(() => run(cwd, ["--version"], { allowFailure: true }));
      const gone = await withFakes(() => call(missing));
      expect(gone.kind).toBe("no_directory");
      expect(gone.message).toContain(`The directory ${missing} does not exist. `);
      process.env["PATH"] = dir;
      try {
        expect(await call(dir)).toMatchObject({ kind: "missing", message: `${name} not found` });
      } finally {
        process.env["PATH"] = before;
      }
    }
  });
});

describe("git と gh の失敗の文の URL の認証情報", () => {
  for (const [name, run] of [
    ["git", runGit],
    ["gh", runGh],
  ] as const) {
    it(`${name}：投げるエラーの文（コマンドの行と stderr）・引数・stderr から落とし、標準出力は変えない`, async () => {
      const e = await withFakes((dir) => thrown(() => run(dir, ["auth", URL_WITH_TOKEN])));
      expect(e.kind).toBe("exit");
      expect(e.message).toBe(`${name} auth ${URL_SHOWN} failed (exit 128): ${AUTH_FAILURE_SHOWN}`);
      expect(e.args).toEqual(["auth", URL_SHOWN]);
      expect(e.result).toEqual({
        stdout: `auth ${URL_WITH_TOKEN}\n`,
        stderr: `${AUTH_FAILURE_SHOWN}\n`,
        code: 128,
      });
      expect(failureText(e)).not.toContain(TOKEN);
    });

    it(`${name}：allowFailure で返す結果の stderr から落とし、標準出力は変えない`, async () => {
      const r = await withFakes((dir) =>
        run(dir, ["auth", URL_WITH_TOKEN], { allowFailure: true }),
      );
      expect(r).toEqual({
        stdout: `auth ${URL_WITH_TOKEN}\n`,
        stderr: `${AUTH_FAILURE_SHOWN}\n`,
        code: 128,
      });
    });

    it(`${name}：時間切れのエラーの文と、それまでの stderr から落とす（allowFailure でも投げる）`, async () => {
      const e = await timedOutAfterReading(name, (dir, timeoutMs) =>
        run(dir, [URL_WITH_TOKEN, "slow"], { allowFailure: true, timeoutMs }),
      );
      expect(e.kind).toBe("timeout");
      expect(e.message).toBe(`${name} ${URL_SHOWN} did not finish in time`);
      expect(e.result?.stderr).toBe(`${AUTH_FAILURE_SHOWN}\n`);
      expect(failureText(e)).not.toContain(TOKEN);
    });
  }

  it("成功した呼び出しの標準出力の URL は書いたまま返す（リモートの URL の照合が読む）。stderr は ssh の利用者名を残してパスワードを落とす", async () => {
    const r = await withFakes((dir) => runGit(dir, ["ok"]));
    expect(r).toEqual({
      stdout: `${URL_WITH_TOKEN}\n`,
      stderr: "From ssh://git@example.invalid/team/kanban.git\n",
      code: 0,
    });
  });

  it("localDir の前置の引数が付いても、実際に呼ぶ引数は伏せない（エラーに載せる引数だけを伏せる）", async () => {
    // 偽の git は受け取った引数を標準出力に書く。伏せた引数で呼んでいれば、本物の git はリモートに届かない
    let dir0 = "";
    const e = await withFakes((dir) => {
      dir0 = dir;
      return thrown(() => runGit(dir, ["auth", URL_WITH_TOKEN], { localDir: dir }));
    });
    expect(e.args.slice(-2)).toEqual(["auth", URL_SHOWN]);
    expect(e.result?.stdout).toBe(
      `-c core.hooksPath=${path.join(dir0, "no-hooks")} auth ${URL_WITH_TOKEN}\n`,
    );
  });

  it("git と gh のほかのプログラム（runProcess）の出力は書いたまま返す", async () => {
    const r = await withFakes((dir) => runProcess(dir, "other", ["auth"], { allowFailure: true }));
    expect(r.stderr).toBe(`${AUTH_FAILURE}\n`);
  });
});
