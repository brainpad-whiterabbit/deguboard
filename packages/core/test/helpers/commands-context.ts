// コマンドの結合テスト（src/commands/ の commands*.test.ts・ticket-claim-*.test.ts・sync-reconcile.test.ts など）の共通の準備。一時リポジトリの片付けと、init 済みの文脈・制約のある Workflow・壊れた依存の書き込み

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openContext, type ContextOptions } from "../../src/commands/context.js";
import { runCommand, type CommandContext } from "../../src/commands/define.js";
import { init } from "../../src/commands/setup.js";
import { ticketClaim } from "../../src/commands/ticket-claim.js";
import { workflowSet } from "../../src/commands/workflow.js";
import { DeguboardError } from "../../src/errors.js";
import { resetGhCache } from "../../src/git/facts.js";
import { recordBaseline } from "../../src/git/outside.js";
import { GitError } from "../../src/git/run.js";
import type { RunId } from "../../src/model/run.js";
import { pathExists } from "../../src/storage/exists.js";
import { newYamlDocument, stringifyYaml } from "../../src/storage/yaml.js";
import { writtenForm } from "../../src/workflow/resolve.js";
import { linesOverTestWorkflow, TEST_WORKFLOW_FILE } from "./workflow.js";
import {
  createFixture,
  createFixtureFrom,
  git,
  removeRemotes,
  revOf,
  type Fixture,
} from "./git-fixture.js";

export const cleanups: Array<() => Promise<void>> = [];

/** テストごとに片付けを回す（各テストのファイルの afterEach に渡す） */
export async function runCleanups(): Promise<void> {
  await Promise.all(cleanups.splice(0).map((c) => c()));
}

export async function fixture(): Promise<Fixture> {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  return f;
}

/**
 * init 済み（土台の Workflow。helpers/workflow.ts）の雛形から写す。init を毎テストで走らせないため、テストファイルごとに 1 度だけ init する。
 * 写した先の文脈は reopenInitialized で開く（initialized と同じく、init の後の文脈）
 */
export async function initializedFixture(): Promise<Fixture> {
  const f = await createFixtureFrom("initialized", async (layout) => {
    await initialized(layout.cloneA);
  });
  cleanups.push(f.cleanup);
  return f;
}

/**
 * initializedFixture と同じく init 済みで、clone A からリモート（コードとデータの両方の origin）を外した雛形から写す。
 * 即時の操作（作成・claim など）は push.mode によらず取り込みと push をする（SY-2・SY-3）ので、リモートがあると書き込みのたびに
 * fetch・rebase・push が走る。同期を確かめないテストはこれで回す（SY-6：リモートがなくても同期を除くすべての操作が動く）。
 * 同期・取り込み・push・リモート・即時の操作の取得を確かめるテストは initializedFixture（リモート付き）のまま回す。
 * 文脈は reopenInitialized で開く。
 *
 * データのリモートのない雛形で回すファイル（同期を確かめない。押し出しや取得を確かめる数件だけリモート付きの雛形に残す）：
 * - commands-flow-ticket・commands-plan：遷移・担当・Plan の判定。2 つの clone の start・reopen の競合（SY-3）と
 *   plan create の即時の push の 1 件だけリモート付き
 * - run・hook：Run の記録とフック。push.mode auto の finish の push（run の RN-3）と、手直しの Run を閉じる作業ブランチの push（hook）だけリモート付き
 * - workflow：Workflow の検証と書き込み。workflow set の push.mode auto の push と別の clone での読み取りだけリモート付き
 * - flow・flow-permission・governance・checkpoint・retro・metrics・next・brief・lint：判定と集計と文の組み立てで、すべてリモートなし
 *
 * リモート付きのまま残すファイル（同期・取り込み・push・リモート・即時の操作の取得そのものを確かめる）：
 * commands・config・commands-offline・commands-data-remote・commands-data-branch（書き込みの単位・push の再送・git の起動の上限・
 * リモートの有無と別のリポジトリ）、sync-reconcile・ticket-claim-again・pr・gate・orphan-review（作業ブランチの push と
 * PR の照合・sync の取り込み）、ticket-claim-setup（claim の取得と作業ブランチ）、ticket-claim-race（claim の競争）、history（浅い clone の fetch）、git/ の各テスト（取り込み・
 * マージドライバ・採番の振り直し）、cli の program・mcp と server の app（入口から init と push を通す）
 *
 * 上の 2 つの一覧は、t1078 で時間を測って見直したファイルだけを分けたもの。一覧にないファイル（core の ask・iteration-next・
 * local・hook-settings・setup-check・skill-files・uninstall、cli の ask・fast-hook・serve など）は見直しておらず、既定の
 * initializedFixture（リモート付き）のまま回す。同期を確かめないものはこの雛形へ移す候補
 */
export async function initializedLocalFixture(): Promise<Fixture> {
  const f = await createFixtureFrom("initialized-local", async (layout) => {
    await initialized(layout.cloneA);
    await removeRemotes(layout.cloneA);
  });
  cleanups.push(f.cleanup);
  return f;
}

/**
 * clone A で init し、続けて clone B でも init した（リモートのカンバンを取り込んだ）雛形から写す。
 * B の文脈は reopenInitialized(f, { cwd: f.cloneB }) で開く
 */
export async function initializedBothFixture(): Promise<Fixture> {
  const f = await createFixtureFrom("initialized-both", async (layout) => {
    await initialized(layout.cloneA);
    await initialized(layout.cloneB);
  });
  cleanups.push(f.cleanup);
  return f;
}

/** initializedFixture から写した先の文脈を開く。opts は initialized と同じ */
export function reopenInitialized(
  f: Fixture,
  opts: Partial<ContextOptions> = {},
): Promise<CommandContext> {
  return openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" }, ...opts });
}

/**
 * 同じ文脈（同じ索引）を、主体だけ人にして返す。エージェントの文脈で進めるテストが、準備として
 * チームの設定・Workflow を書く・段を下げるとき（エージェントには人の承認が要るか拒否される。WF-7）に使う
 */
export function asHuman(ctx: CommandContext): CommandContext {
  return { ...ctx, actor: { ...ctx.actor, kind: "human" } };
}

/**
 * 場面の検証の割り当て（Workflow の verify）だけを書き換える（人の主体で書く）。dg workflow set は定義を丸ごと置き換えるので、
 * 今の定義に重ねて渡し、テストが頼るほかの値（境目の decide など）を Core の既定に落とさない。
 * 指す名前は、先に dg config set verify.<名前> で置いておく（ない名前を指す定義は拒まれる）
 */
export async function assignVerify(
  ctx: CommandContext,
  verify: Record<string, string | string[]>,
): Promise<void> {
  await runCommand(workflowSet, asHuman(ctx), {
    definition: { ...writtenForm(ctx.store.requireWorkflow().resolved), verify },
  });
}

/**
 * 同じ索引のまま、主体だけを agent（claude）にした文脈。相手が書いた変更を読み直さずに済む。
 * agent の --approved-by human は自分のユーザ本人（claude）になる
 */
export async function asAgent(ctx: CommandContext): Promise<CommandContext> {
  const opened = await openContext({
    cwd: ctx.repo.topLevel,
    actor: { kind: "agent", user: "claude" },
  });
  return { ...ctx, actor: opened.actor };
}

/** 人と agent（asAgent）の文脈（initializedLocalFixture から写す）。subject はデータの最後のコミットの件名 */
export async function humanAndAgentContexts(opts: Partial<ContextOptions> = {}) {
  const f = await initializedLocalFixture();
  const human = await reopenInitialized(f, opts);
  const agent = await asAgent(human);
  const subject = async () =>
    (await git(human.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
  return { f, human, agent, subject };
}

/** 拒まれた操作のエラー。code と detail は dg のエラー（DeguboardError）だけが持ち、git・gh の失敗（GitError）にはない */
type Rejection = Error & { code?: string; detail?: string | undefined };

/** 操作が拒まれたエラーを返す。通れば undefined。dg のエラーでも git・gh の失敗でもないもの（テストの誤りなど）はそのまま投げる */
export function rejected(p: Promise<unknown>): Promise<Rejection | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => {
      if (e instanceof DeguboardError || e instanceof GitError) return e;
      throw e;
    },
  );
}

/** データのリポジトリの先端（書き込みがコミットされたかを見る） */
export function headOf(ctx: CommandContext): Promise<string> {
  return revOf(ctx.repo.dataDir);
}

/** 別の文脈の変更を索引に読み直してから使う（CLI では毎回読む） */
export async function fresh(ctx: CommandContext): Promise<CommandContext> {
  await ctx.store.rescan();
  return ctx;
}

/** 最初の push の直前に rival を 1 度だけ済ませる差し込み。開いた後の文脈（agentWithRuns など）の hooks に置く */
export function rivalBeforePush(
  rival: () => Promise<unknown>,
): NonNullable<CommandContext["hooks"]> {
  const hooks = {
    beforePush: async () => {
      hooks.beforePush = async () => {};
      await rival();
    },
  };
  return hooks;
}

/** 最初の push の直前に rival を 1 度だけ済ませる文脈を開く。相手が先に push し、この文脈の push が負ける競合を作る */
export function openRacer(
  opts: ContextOptions,
  rival: () => Promise<unknown>,
): Promise<CommandContext> {
  return openContext({ ...opts, hooks: rivalBeforePush(rival) });
}

/**
 * workflow.yaml をデータディレクトリに置いて索引を作り直す（カンバンのどのチケットにも効く）。
 * 書いた行は土台の値（helpers/workflow.ts の TEST_WORKFLOW_FILE）に重ねて置く。書いていない値を Core の既定に落とさず、
 * 既定を変えてもテストが落ちないようにするため。省いた値が既定になること・読めないファイルを確かめるテストは raw で書いたままを置く
 */
export async function writeWorkflowYaml(
  ctx: CommandContext,
  lines: string[],
  opts: { raw?: boolean } = {},
): Promise<void> {
  const merged = opts.raw ? undefined : linesOverTestWorkflow(lines);
  const text = merged ? stringifyYaml(newYamlDocument(merged)) : [...lines, ""].join("\n");
  await writeFile(path.join(ctx.repo.dataDir, "workflow.yaml"), text);
  // 利用者が直に置いて dg adopt で取り込んだ状態にする（dg の外の変更の検査の基準。SY-8）
  await recordBaseline(ctx.repo);
  await ctx.store.rescan();
}

/**
 * PR を使わない進め方の Workflow にする：review → done に条件を付けず、done と例外の動きを誰でも聞かずにできるようにする。
 * 土台の Workflow は done に pr_merged（ブランチのあるチケット）と人の承認を求め、abandoned と done の取り消しにも人の承認を求めるので、Status を動かすのが準備でしかないテスト
 * （Run・Plan・Iteration・集計など）が、手で動かす前に呼ぶ。別の文脈は呼んだ後に store.rescan() で読む
 */
export function writeOpenWorkflow(ctx: CommandContext): Promise<void> {
  return writeWorkflowYaml(ctx, [
    "boundaries:",
    "  - { from: review, to: done, requires: [], decide: anyone }",
    "exceptions: { abandon: anyone, back: anyone, reopen: anyone }",
  ]);
}

/** チケットの depends_on の行を直接書き換える（TK-2 が拒否する循環を、壊れたデータとして作るとき）。rescan は呼び出し側で */
export async function setDependsOn(ctx: CommandContext, id: string, value: string): Promise<void> {
  const file = path.join(ctx.repo.dataDir, `tickets/${id}.md`);
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replace(/^depends_on: .*$/m, `depends_on: ${value}`));
  await recordBaseline(ctx.repo);
}

/**
 * init まで済ませた文脈を開く。init は git を何十回も起動して遅いので、init の後の状態だけが要るテストは
 * initializedFixture（雛形の写し）から始め、テストファイルがこれを直に呼ぶのは init 自身か init のオプションを確かめるときだけにする
 */
export async function initialized(
  cwd: string,
  opts: Partial<ContextOptions> = {},
): Promise<CommandContext> {
  const first = await openForInit({ cwd, actor: { kind: "human", user: "eiki" }, ...opts });
  await runCommand(init, first, {});
  return openContext({ cwd, actor: { kind: "human", user: "eiki" }, ...opts });
}

/**
 * init に渡す文脈を開き、土台の Workflow（helpers/workflow.ts）を init の前に置く。init はある workflow.yaml を書き換えず、
 * 自分のコミットに入れるので、カンバンは Core の既定ではなくテストが書いた値で始まる（既定を変えても振る舞いのテストが落ちない）。
 * 自前の雛形で init するテストは openContext({ initialize: {} }) の代わりにこれを使う。init が置く既定の workflow.yaml を
 * 確かめるテストだけが openContext を直に呼ぶ。置くのは新しいカンバンを作るとき（worktree が orphan）だけで、
 * リモートのカンバンを取り込む clone には置かない（取り込んだ workflow.yaml を使う。置くとまとめ待ちの変更になる）
 */
export async function openForInit(opts: ContextOptions): Promise<CommandContext> {
  const ctx = await openContext({ ...opts, initialize: opts.initialize ?? {} });
  if (
    ctx.worktree === "orphan" &&
    !(await pathExists(path.join(ctx.repo.dataDir, "workflow.yaml")))
  )
    await ctx.store.writeWorkflow(TEST_WORKFLOW_FILE);
  return ctx;
}

/**
 * 実装の Run をチケットの操作で閉じるテストの agent の文脈。環境変数から claude-code と判定させる。
 * read_transcripts の既定は true で会話記録を読むので、HOME を一時ディレクトリにして本物の ~/.claude に触れない（記録が見つからず、使用量は null のまま警告になる）
 */
export async function agentWithRuns(cwd: string, now: () => Date): Promise<CommandContext> {
  const agent = await openContext({ cwd, actor: { kind: "agent", user: "eiki" }, now });
  const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  agent.env = { CLAUDECODE: "1", HOME: home };
  return agent;
}

/** セッション ID を環境に持つ agent の文脈（Claude Code が Bash の環境に付ける ID。サブエージェントでも親のセッション） */
export async function inSession(
  cwd: string,
  session: string,
  now: () => Date,
): Promise<CommandContext> {
  const agent = await agentWithRuns(cwd, now);
  agent.env = { ...agent.env, CLAUDE_CODE_SESSION_ID: session };
  return agent;
}

/**
 * チケットを claim し、開いた Run（実装か、もう一度の claim なら手直し）の ID を返す。agent の文脈（agentWithRuns）で、
 * 人の承認を付け、worktree を作らずに呼ぶ。claim の結果や警告を見るテストは ticketClaim を直に呼ぶ
 */
export async function claimRun(
  agent: CommandContext,
  input: {
    ticket: string;
    branch?: string;
    without_branch?: boolean;
    retry_reasons?: string[];
    session?: string;
  },
): Promise<RunId> {
  const claimed = await runCommand(ticketClaim, agent, {
    approved_by: "human",
    no_worktree: true,
    ...input,
  });
  const run = claimed.data.run;
  if (!run) throw new Error(`${input.ticket} の claim が Run を開かなかった`);
  return run;
}

/** 偽の gh が、知らない番号・ブランチ名に「PR なし」と答える sh の文 */
const GH_NO_PR = 'echo "no pull requests found for branch $3" >&2; exit 1';

/**
 * 偽の gh を PATH の先頭に置く。pr view の番号かブランチ名（sh の case のパターン）ごとに返す JSON を渡す。戻り値で PATH を戻す。
 * pr view のほかの呼び出しにも答えるテストは、先に回す sh の行を before に渡す
 */
export function fakeGh(
  root: string,
  cases: Record<string, string>,
  opts: { before?: string[] } = {},
): Promise<() => void> {
  const answers = Object.entries(cases).map(([key, json]) => `  ${key}) echo '${json}';;`);
  return installGh(root, opts.before ?? [], answers);
}

/** fakeWaitingGh の操作 */
export interface WaitingGh {
  /** 待たせる応答を gh が聞かれるまで待つ（上限 15 秒）。聞かれたら true */
  started: () => Promise<boolean>;
  /** 待たせた応答を返させる */
  release: () => Promise<void>;
  /** release を済ませたか */
  released: () => Promise<boolean>;
  /** 待たせたままの gh を終わらせて、PATH を戻す */
  restore: () => Promise<void>;
}

/**
 * 応答を待たせる偽の gh を PATH の先頭に置く。waits の番号かブランチ名は、release するまで（上限 15 秒）答えず、
 * その後に JSON（null なら PR なし）を返す。cases は fakeGh と同じく、すぐに返す
 */
export async function fakeWaitingGh(
  root: string,
  waits: Record<string, string | null>,
  cases: Record<string, string> = {},
): Promise<WaitingGh> {
  const started = path.join(root, "gh-started");
  const released = path.join(root, "gh-release");
  const wait = `: > '${started}'; i=0; while [ ! -f '${released}' ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done`;
  // waits には * も渡せるので、cases を先に置く
  const restorePath = await installGh(
    root,
    [],
    [
      ...Object.entries(cases).map(([key, json]) => `  ${key}) echo '${json}';;`),
      ...Object.entries(waits).map(
        ([key, json]) => `  ${key}) ${wait}; ${json === null ? GH_NO_PR : `echo '${json}'`};;`,
      ),
    ],
  );
  const release = () => writeFile(released, "");
  return {
    started: async () => {
      for (let i = 0; i < 300 && !(await pathExists(started)); i++) await sleep(50);
      return pathExists(started);
    },
    release,
    released: () => pathExists(released),
    restore: async () => {
      await release();
      restorePath();
    },
  };
}

/** 偽の gh のスクリプトを書いて PATH の先頭に置く。answers は pr view の番号かブランチ名（$3）で分ける case の行 */
async function installGh(root: string, before: string[], answers: string[]): Promise<() => void> {
  const bin = path.join(root, "fake-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(bin, "gh"),
    [
      "#!/bin/sh",
      'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
      ...before,
      'case "$3" in',
      ...answers,
      `  *) ${GH_NO_PR};;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const savedPath = process.env["PATH"];
  process.env["PATH"] = bin + path.delimiter + (savedPath ?? "");
  resetGhCache();
  return () => {
    process.env["PATH"] = savedPath;
    resetGhCache();
  };
}

/** 作業ブランチに、指定した時刻のコミットを積んで push する（手直しの Run を閉じる「最後の push の時刻」を決める） */
export async function pushCommitAt(cwd: string, branch: string, at: string): Promise<void> {
  const saved = { ...process.env };
  process.env["GIT_AUTHOR_DATE"] = at;
  process.env["GIT_COMMITTER_DATE"] = at;
  try {
    await git(cwd, ["checkout", "--quiet", branch]);
    await git(cwd, ["commit", "--quiet", "--allow-empty", "-m", `push at ${at}`]);
    await git(cwd, ["push", "--quiet", "origin", branch]);
    await git(cwd, ["checkout", "--quiet", "main"]);
  } finally {
    delete process.env["GIT_AUTHOR_DATE"];
    delete process.env["GIT_COMMITTER_DATE"];
    if (saved["GIT_AUTHOR_DATE"]) process.env["GIT_AUTHOR_DATE"] = saved["GIT_AUTHOR_DATE"];
    if (saved["GIT_COMMITTER_DATE"])
      process.env["GIT_COMMITTER_DATE"] = saved["GIT_COMMITTER_DATE"];
  }
}
