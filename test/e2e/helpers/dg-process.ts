// E2E のテスト用：今のソースを束ねた dg を、1 回ごとに新しいプロセスで動かす

import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect } from "vitest";

const run = promisify(execFile);
const packagesDir = path.resolve(import.meta.dirname, "..", "..", "..", "packages");

interface Envelope<T> {
  ok: boolean;
  data: T;
  warnings: string[];
  error?: { code: string; message: string; detail?: string };
}

/** dg を 1 回ごとに新しいプロセスで動かす呼び手。前の呼び出しから引き継ぐのはディスクの中身だけ */
export interface Caller {
  /** 成功するはずの呼び出し。data を返す */
  dg<T>(...args: string[]): Promise<T>;
  /** 成功するはずの呼び出しのうち、警告も読むもの */
  dgWithWarnings<T>(...args: string[]): Promise<{ data: T; warnings: string[] }>;
  /** 失敗するはずの呼び出し。終了コードとエラーを返す */
  rejected(...args: string[]): Promise<{ exit: number; code: string }>;
}

/**
 * テストファイルの初めに dg を束ね、終わりに消す。返す関数は、cwd で環境変数 env を足して dg を動かす呼び手を作る
 * （user は dg のユーザ名。手元の git の設定や OS のユーザ名から決まらないように、必ず渡す）
 */
export function useBundledDg(): (
  cwd: string,
  user: string,
  env?: Record<string, string>,
) => Caller {
  let bundleDir: string;
  let dgEntry: string;

  // 今のソースを拡張に同梱する形に束ねて動かす。packages/cli/dist を動かすと、ビルドし直していない古い dg を確かめてしまう
  beforeAll(async () => {
    bundleDir = await mkdtemp(path.join(os.tmpdir(), "dg-e2e-"));
    const outDir = path.join(bundleDir, "cli");
    dgEntry = path.join(outDir, "dg.mjs");
    // --bypass-lock：Vite は同じ設定のビルドが同時に走ると、出力先が違っても止める。E2E のファイルは並んで走り、
    // それぞれ別の一時ディレクトリに出すので、止めなくてよい
    const args = ["-c", "vite.cli.config.ts", "--outDir", outDir, "--bypass-lock"];
    await run("pnpm", ["exec", "vite", "build", ...args], {
      cwd: path.join(packagesDir, "vscode"),
    });
    // 束ねた dg は guide を 1 つ上のディレクトリから読む（packages/vscode の build と同じ置き方）
    const guideDir = path.join(packagesDir, "core", "src", "guide");
    for (const name of await readdir(guideDir))
      if (/^guide-.*\.md$/.test(name))
        await cp(path.join(guideDir, name), path.join(bundleDir, name));
  }, 120_000);

  afterAll(() => rm(bundleDir, { recursive: true, force: true }));

  return (cwd, user, env = {}) => {
    const call = async (args: string[]) => {
      const child = await run(process.execPath, [dgEntry, "--json", ...args], {
        cwd,
        env: { ...process.env, DEGUBOARD_USER: user, ...env },
      }).then(
        (r) => ({ exit: 0, ...r }),
        (e: { code: number; stdout: string; stderr: string }) => ({
          exit: e.code,
          stdout: e.stdout,
          stderr: e.stderr,
        }),
      );
      if (child.stdout === "") throw new Error(`dg ${args.join(" ")}: ${child.stderr}`);
      return { exit: child.exit, result: JSON.parse(child.stdout) as Envelope<unknown> };
    };
    const dgWithWarnings = async <T>(...args: string[]) => {
      const { exit, result } = await call(args);
      expect(result, `dg ${args.join(" ")}`).toMatchObject({ ok: true });
      expect(exit).toBe(0);
      return { data: result.data as T, warnings: result.warnings };
    };
    return {
      dgWithWarnings,
      dg: async <T>(...args: string[]) => (await dgWithWarnings<T>(...args)).data,
      async rejected(...args) {
        const { exit, result } = await call(args);
        expect(result, `dg ${args.join(" ")}`).toMatchObject({ ok: false });
        return { exit, code: result.error!.code };
      },
    };
  };
}
