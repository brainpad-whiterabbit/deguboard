// scripts/install-vsix.mjs が code CLI の応答を待ち続けないことを確かめる（t230）。
// 本物の code の代わりに、PATH に置いた node のスクリプト（偽の code）を使う。PATH は偽の code のディレクトリ（code を置かない場面は
// 空のディレクトリ）だけにし、本物の code に届かないようにする。スクリプトと偽の code は node の絶対パスで起こすので、PATH に node は要らない。偽の code は本物のリモートの CLI と同じく
// 子のプロセスを起こすので、上限を超えたときに子まで止まることも見る

import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts/install-vsix.mjs");

/**
 * 偽の code。--version と --install-extension のそれぞれで、FAKE_VERSION・FAKE_INSTALL の指定どおりに振る舞う。
 * hang は子のプロセスを起こしてその pid を FAKE_PID_FILE に書き、上限なく待つ。数字はその終了コードで終える。
 * pid のファイルは「待ち続けに入った」合図にもなる（CLOCK）ので、書きかけを見せないよう別名で書いてから名前を変える
 */
const FAKE_CODE = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
const mode = process.argv[2] === "--version" ? process.env.FAKE_VERSION : process.env.FAKE_INSTALL;
if (mode === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.FAKE_PID_FILE + ".tmp", String(child.pid));
  renameSync(process.env.FAKE_PID_FILE + ".tmp", process.env.FAKE_PID_FILE);
  setInterval(() => {}, 1000);
} else {
  if (process.argv[2] === "--version") console.log("1.0.0");
  process.exit(Number(mode ?? 0));
}
`;

/**
 * 待ち続ける場面で、install-vsix より先に読み込むモジュール。上限の時計（setTimeout）を、偽の code が待ち続けに入ってから進める。
 * 短い上限を偽の code の起動の時間が使い切ると、待ち続ける前に（--version に答える前にも）止められ、確かめたいことと関係なく
 * 落ちるため。clearTimeout は setInterval の戻り値も止めるので、待ち続けずに終わった呼び出しの時計は進まないまま片付く
 */
const CLOCK = `import { existsSync } from "node:fs";
const start = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => {
  const waiting = setInterval(() => {
    if (!existsSync(process.env.FAKE_PID_FILE)) return;
    clearInterval(waiting);
    start(fn, ms);
  }, 20);
  return waiting;
};
`;

let dir: string;
let vsix: string;
let pidFile: string;
let clock: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "install-vsix-"));
  vsix = join(dir, "fake.vsix");
  pidFile = join(dir, "child.pid");
  clock = join(dir, "clock.mjs");
  await writeFile(vsix, "");
  await writeFile(clock, CLOCK);
  const code = join(dir, "bin", "code");
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "empty"));
  await writeFile(code, FAKE_CODE);
  await chmod(code, 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * install-vsix を動かす。withCode が false なら PATH を空のディレクトリだけにする。
 * 上限は既定で 10 秒（遅い機械でも答える場面が上限を超えないように）。待ち続ける場面は runHanging を使う
 */
function run(
  env: Record<string, string>,
  { withCode = true, nodeArgs = [] }: { withCode?: boolean; nodeArgs?: string[] } = {},
): Promise<Outcome> {
  const PATH = join(dir, withCode ? "bin" : "empty");
  return new Promise((done) => {
    execFile(
      process.execPath,
      [...nodeArgs, SCRIPT, vsix],
      {
        env: { PATH, FAKE_PID_FILE: pidFile, DEGUBOARD_VSIX_INSTALL_TIMEOUT_MS: "10000", ...env },
        timeout: 15_000,
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        done({ code, stdout, stderr });
      },
    );
  });
}

/** 偽の code が待ち続ける場面で install-vsix を動かす。上限は 1 秒に縮め、偽の code が待ち続けに入ってから数える（CLOCK） */
const runHanging = (env: Record<string, string>) =>
  run(
    { DEGUBOARD_VSIX_INSTALL_TIMEOUT_MS: "1000", ...env },
    { nodeArgs: ["--import", pathToFileURL(clock).href] },
  );

/** pid のプロセスが生きているか */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Windows は想定しない（スクリプトはプロセスグループで止められず、シバンの偽の code も起こせない）
describe.skipIf(process.platform === "win32")("install-vsix の code の呼び出しの上限", () => {
  it("--install-extension が上限までに終わらなければ、子のプロセスごと止め、手で入れるコマンドを出して成功で終える", async () => {
    const out = await runHanging({ FAKE_INSTALL: "hang" });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("1 秒で終わらなかった");
    expect(out.stdout).toContain(`code --install-extension ${vsix} --force`);
    const pid = Number(await readFile(pidFile, "utf8"));
    // SIGKILL の後に消えるまでわずかに待つ
    for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  });

  it("--version が上限までに答えなければ、導入を飛ばして成功で終える", async () => {
    const out = await runHanging({ FAKE_VERSION: "hang" });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("1 秒で答えなかった");
    expect(out.stdout).toContain(`code --install-extension ${vsix} --force`);
  });

  it("code が PATH になければ、導入を飛ばして成功で終える", async () => {
    const out = await run({}, { withCode: false });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("code CLI が見つからない");
  });

  it("--version が 0 以外で終われば、その終了コードを出して導入を飛ばし、成功で終える", async () => {
    const out = await run({ FAKE_VERSION: "2" });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("終了コード 2 で終わった");
  });

  it("code がすぐ終われば、再読み込みを案内して成功で終える", async () => {
    const out = await run({});
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("ウィンドウを再読み込み");
  });

  it("code が失敗すれば、その終了コードで失敗にする", async () => {
    const out = await run({ FAKE_INSTALL: "3" });
    expect(out.code).toBe(3);
    expect(out.stderr).toContain("導入に失敗した");
  });
});
