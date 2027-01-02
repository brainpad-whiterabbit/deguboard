// コマンドの結合テストのうち、init・用意（setup のコマンド）・仮番号の振り直し。チケット・Epic・Iteration・Plan は commands-*.test.ts、照合は sync-reconcile.test.ts、lint は lint.test.ts、
// config は config.test.ts（validate と続けて動かす 1 件だけここに残す）

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { UsageError } from "../errors.js";
import { checkOutside } from "../git/outside.js";
import { readBranchingMode } from "../model/branching.js";
import { configSet, configShow, type ConfigShowView } from "./config.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { findCommand } from "./index.js";
import { init, validate } from "./setup.js";
import { sync } from "./sync.js";
import { ticketCreate, ticketUpdate } from "./ticket.js";
import {
  cleanups,
  fixture,
  initialized,
  initializedBothFixture,
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";

afterEach(runCleanups);

describe("init", () => {
  it("worktree・config・既定の workflow.yaml を置いて push し、2 回目は何も作らない", async () => {
    const f = await fixture();
    const ctx = await openContext({ cwd: f.cloneA, initialize: {} });
    const r = await runCommand(init, ctx, {});
    expect(r.data.worktree).toBe("orphan");
    expect(r.data.created).toEqual([
      "config.yaml",
      ".gitignore",
      ".gitattributes",
      "workflow.yaml",
    ]);
    expect(r.write).toMatchObject({ committed: true, pushed: true });
    // Project は置かず、Workflow を選ぶ設定も書かない（Workflow はカンバンに 1 つ）
    const config = await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8");
    expect(config).not.toContain("default_workflow");
    expect(config).not.toContain("default_project");
    expect((await git(ctx.repo.dataDir, ["ls-files", "projects"])).stdout).toBe("");
    const again = await openContext({ cwd: f.cloneA, initialize: {} });
    const r2 = await runCommand(init, again, {});
    expect(r2.data.worktree).toBe("existing");
    expect(r2.data.created).toEqual([]);
    expect(r2.write).toBeUndefined();
    // 別の clone は リモートから取り込み、何も書かないので書き込みの結果を返さない
    const b = await openContext({ cwd: f.cloneB, initialize: {} });
    expect(b.worktree).toBe("from_remote");
    expect(b.store.workflow?.exists).toBe(true);
    const rb = await runCommand(init, b, {});
    expect(rb.data).toMatchObject({ worktree: "from_remote", created: [] });
    expect(rb.write).toBeUndefined();
  });

  it("リモートがなくても init と起票ができる", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    // リモートのないリポジトリでの init を確かめるので、雛形（リモート付き）を写さずに init する
    const ctx = await initialized(local.dir);
    expect(ctx.repo.dataRemote).toBeNull();
    const r = await runCommand(ticketCreate, ctx, { title: "オフラインの起票" });
    expect(r.data.id).toBe("t1");
    expect(r.write).toMatchObject({ committed: true, pushed: false, provisional: false });
  });

  it("--branching を省くと、base を main にするだけの config を書く（プリセットを足す前と同じ）", async () => {
    const f = await fixture();
    const ctx = await openContext({ cwd: f.cloneA, initialize: {} });
    const r = await runCommand(init, ctx, {});
    expect(await ctx.store.readTeamConfigRaw()).toEqual({
      git: { remote: "origin", base_branch: "main" },
    });
    // main があるリポジトリでは、base のことは何も知らせない（main がないときは commands-default-branch.test.ts）
    expect(r.warnings.join("\n")).not.toContain("git.base_branch");
  });

  it("--branching のプリセットの決まりを書き、既にある config は書き換えずに警告する", async () => {
    const f = await fixture();
    const ctx = await openContext({ cwd: f.cloneA, initialize: {} });
    await runCommand(init, ctx, { branching: "github-flow" });
    const written = { git: { remote: "origin", base_branch: "main" } };
    expect(await ctx.store.readTeamConfigRaw()).toEqual(written);
    const again = await openContext({ cwd: f.cloneA, initialize: {} });
    const r = await runCommand(init, again, { branching: "github-flow", base_branch: "trunk" });
    expect(r.warnings.join("\n")).toContain("--branching github-flow wrote nothing");
    expect(await again.store.readTeamConfigRaw()).toEqual(written);
  });

  it("--base-branch はプリセットの base を替える", async () => {
    const f = await fixture();
    const ctx = await openContext({ cwd: f.cloneA, initialize: {} });
    await runCommand(init, ctx, { branching: "github-flow", base_branch: "trunk" });
    expect(ctx.store.teamConfig.git.base_branch).toBe("trunk");
    expect(readBranchingMode(ctx.store.teamConfig)).toEqual({ mode: "github-flow", base: "trunk" });
  });

  it("--branching feature は mode と unit を書き、unit を省くと epic。--unit は feature のときだけ受け、断るときは config を書かない", async () => {
    const f = await fixture();
    const ctx = await openContext({ cwd: f.cloneA, initialize: {} });
    for (const branching of [undefined, "github-flow"] as const)
      await expect(runCommand(init, ctx, { branching, unit: "iteration" })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: "The mode github-flow does not take --unit",
      });
    expect(await ctx.store.readTeamConfigRaw()).toEqual({});
    await runCommand(init, ctx, { branching: "feature" });
    expect(await ctx.store.readTeamConfigRaw()).toEqual({
      git: {
        remote: "origin",
        base_branch: "main",
        branching: { mode: "feature", unit: "epic" },
      },
    });
  });

  it("初期化していないリポジトリでは NOT_INITIALIZED になる", async () => {
    const f = await fixture();
    await expect(openContext({ cwd: f.cloneA })).rejects.toMatchObject({ code: "NOT_INITIALIZED" });
  });
});

describe("用意", () => {
  it("validate は本文の節の欠け（lint の指摘）を誤りにせず、config.set が 1 項目を変える", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A", body: "本文だけ\n" });
    // 雛形のまま（項目が空）
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s" });
    await expect(
      runCommand(ticketCreate, ctx, { title: "C", acceptance: ["a\nb"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      detail: expect.stringContaining("Write each item on one line"),
    });
    const v = await runCommand(validate, ctx, {});
    expect(v.data.ok).toBe(true);
    const c = await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    expect(c.data.commit.mode).toBe("each");
    expect(c.data.git.remote).toBe("origin");
    // 画面は配列をそのまま渡す。config.show の fields は値と一緒に既定値と説明を返す
    const list = await runCommand(configSet, ctx, {
      key: "verify.fast",
      value: ["mise", "run", "check"],
    });
    expect(list.data.verify["fast"]).toEqual(["mise", "run", "check"]);
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(shown.config.commit.mode).toBe("each");
    expect(shown.fields.find((x) => x.key === "commit.mode")?.default).toBe("batch");
    expect((await runCommand(configShow, ctx, {})).data).toMatchObject({
      commit: { mode: "each" },
    });
    await expect(
      runCommand(configSet, ctx, { key: "commit.mode", value: "nope" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("validate は読めない Run のファイルを指摘し、ほかの読み込みは止めない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A", summary: "s", acceptance: ["a"] });
    const run = {
      id: "r20261031-041500-3fa2",
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
      model: null,
      started_at: "2026-10-31T04:15:00Z",
      finished_at: "2026-10-31T05:00:00Z",
      result: "success",
      error: null,
      retries: 0,
      usage: { input: 10, output: null, cache_read: null, cache_write: null, estimated: true },
    };
    await mkdir(path.join(ctx.repo.dataDir, "runs"), { recursive: true });
    await writeFile(
      path.join(ctx.repo.dataDir, "runs/r20261031-041500-3fa2.json"),
      JSON.stringify(run),
    );
    await writeFile(path.join(ctx.repo.dataDir, "runs/r20261031-041600-0000.json"), "{");
    const v = await runCommand(validate, ctx, {});
    expect(v.data.ok).toBe(false);
    expect(v.data.issues.map((i) => [i.path, i.code])).toEqual([
      ["runs/r20261031-041600-0000.json", "json_error"],
    ]);
    expect(ctx.store.runs.get("r20261031-041500-3fa2")?.data.usage.estimated).toBe(true);
    expect(ctx.store.tickets.has("t1")).toBe(true);
  });

  it("入力の形が違えば UsageError、sprint は iteration のエイリアス", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await expect(runCommand(ticketCreate, ctx, { title: "" })).rejects.toBeInstanceOf(UsageError);
    expect(findCommand("sprint.create")?.name).toBe("iteration.create");
    expect(findCommand("ticket.nope")).toBeUndefined();
  });
});

describe("仮番号の振り直し（DT-5）", () => {
  it("オフラインで起票した仮番号がリモートの番号と衝突したら、sync が番号・ファイル名・参照・コミットの題を振り直して push する", async () => {
    const f = await initializedBothFixture();
    const a = await reopenInitialized(f);
    const b = await reopenInitialized(f, { cwd: f.cloneB });

    // A はオフラインで t1・t2（t1 に依存）を起票する。push できないので仮番号
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "nonexistent.git")]);
    const a1 = await runCommand(ticketCreate, a, { title: "A の 1" });
    expect(a1.data.id).toBe("t1");
    expect(a1.write).toMatchObject({ pushed: false, provisional: true });
    const a2 = await runCommand(ticketCreate, a, { title: "A の 2", depends_on: ["t1"] });
    expect(a2.data).toMatchObject({ id: "t2", depends_on: ["t1"] });
    expect(a.store.tickets.get("t2")?.data.provisional).toBe(true);

    // その間に B がオンラインで t1 を起票して push する
    const b1 = await runCommand(ticketCreate, b, { title: "B の 1" });
    expect(b1.data.id).toBe("t1");
    expect(b1.write).toMatchObject({ pushed: true });

    // A がオンラインに戻って sync する。A の t1 は衝突するので次の空き番号 t3 になり、t2 の依存も追従する
    await git(f.cloneA, ["remote", "set-url", "origin", f.remoteDir]);
    const synced = await runCommand(sync, a, {});
    expect(synced.data.renumbered).toEqual([{ from: "t1", to: "t3" }]);
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.pushed).toBe(true);
    expect(synced.data.confirmed.sort()).toEqual(["t2", "t3"]);
    expect(a.store.tickets.get("t1")?.data.title).toBe("B の 1");
    expect(a.store.tickets.get("t3")?.data.title).toBe("A の 1");
    expect(a.store.tickets.get("t3")?.data.provisional).toBeUndefined();
    expect(a.store.tickets.get("t2")?.data.depends_on).toEqual(["t3"]);
    await expect(
      readFile(path.join(a.repo.dataDir, "tickets", "t3.md"), "utf8"),
    ).resolves.toContain("id: t3");
    const log = (await git(a.repo.dataDir, ["log", "--format=%s"])).stdout.trim().split("\n");
    expect(log).toContain("File t3: A の 1");
    expect(log).toContain("File t1: B の 1");
    expect(log.some((m) => m === "File t1: A の 1")).toBe(false);

    // B が取り込むと同じ 3 件が見える
    await runCommand(sync, b, {});
    expect([...b.store.tickets.values()].map((t) => `${t.id}:${t.data.title}`).sort()).toEqual([
      "t1:B の 1",
      "t2:A の 2",
      "t3:A の 1",
    ]);
    expect(b.store.tickets.get("t2")?.data.depends_on).toEqual(["t3"]);
  });

  it("仮番号でない競合はこれまでどおり報告し、何も書き換えない", async () => {
    const f = await initializedBothFixture();
    const a = await reopenInitialized(f);
    const b = await reopenInitialized(f, { cwd: f.cloneB });
    await runCommand(ticketCreate, a, { title: "共通" });
    await runCommand(sync, b, {});
    // 同じチケットの同じ項目を両方で変えて、まとめてコミットしてから push を競わせる
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A が変えた" });
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "B が変えた" });
    expect((await runCommand(sync, b, {})).data.pushed).toBe(true);
    const synced = await runCommand(sync, a, {});
    expect(synced.data.conflicts).toEqual(["tickets/t1.md"]);
    expect(synced.data.renumbered).toEqual([]);
    expect(a.store.tickets.get("t1")?.data.title).toBe("A が変えた");
  });
});

/**
 * fn の間の git の起動を、引数ごとに記録して返す（起動した順。1 件が 1 回の起動）。
 * 記録する git を PATH の先頭に置く（runGit は呼ぶたびに process.env を読む）。fn が終わったら PATH を戻す
 */
async function countingGit<T>(
  root: string,
  fn: () => Promise<T>,
): Promise<{ value: T; asked: string[] }> {
  const bin = await mkdtemp(path.join(root, "counting-bin-"));
  const calls = path.join(bin, "git-calls.log");
  const saved = process.env["PATH"];
  await writeFile(
    path.join(bin, "git"),
    `#!/bin/sh\necho "$*" >> '${calls}'\nPATH='${saved ?? ""}' exec git "$@"\n`,
    { mode: 0o755 },
  );
  process.env["PATH"] = bin + path.delimiter + (saved ?? "");
  try {
    const value = await fn();
    const asked = (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean);
    return { value, asked };
  } finally {
    process.env["PATH"] = saved;
  }
}

// 書き込みの操作 1 回の中で、間に状態が変わりえない問い合わせ（主体と作者の git config・まとめ待ちがあるかの status・rev-parse HEAD）は
// 1 回の結果を使い回す（t1075）。上限は今の起動の数で、足したら落ちる：同じ問い合わせを足すなら、間に状態が変わりうる理由を
// 呼び出し元（git/write.ts の withWriteLock・writeLocked、git/sync.ts の integrate、commands/define.ts の runCommand）のコメントに書いて上限を直す。
// CLI と同じに数えるため、文脈を開くところ（主体のユーザ名を git config から決める）から数える
describe("書き込みの操作の git の起動", () => {
  /** 数えた起動のうち、引数（hooksPath などの -c を除く）が args で始まるもの */
  const callsOf = (asked: string[], args: string) =>
    asked.filter((line) => ` ${line.replace(/(^| )-c \S+/g, "")} `.includes(` ${args} `));

  it("dg ticket create（すぐにコミットして push する）は git を 19 回以下しか起動せず、作者の git config と変更の前の HEAD を聞き直さない", async () => {
    const f = await initializedFixture();
    const { value: created, asked } = await countingGit(f.root, async () => {
      const ctx = await openContext({ cwd: f.cloneA, actor: { kind: "human" } });
      return runCommand(ticketCreate, ctx, { title: "A" });
    });
    expect(created.write).toMatchObject({ committed: true, pushed: true, attempts: 1 });
    expect(created.warnings).toEqual([]);
    expect(asked.length).toBeLessThanOrEqual(19);
    // 主体のユーザ名（文脈を開くとき）と作者（書き込みの入口）は、同じ 1 回の git config で読む
    expect(callsOf(asked, "config")).toHaveLength(1);
    // まとめ待ちがあるかは、ロックの入口で読んだ作業ツリーの変更で分かる
    expect(callsOf(asked, "status --porcelain --untracked-files=normal")).toEqual([]);
    // 変更の前の HEAD は、取り込み（rebase）の後に読んだ 1 回を使う
    expect(callsOf(asked, "rev-parse HEAD")).toHaveLength(1);
    // 残る重なり：外の変更の確かめ（HEAD と作業ツリーの変更）は、入口・ロックの入口・ロックを放す前の 3 回
    expect(callsOf(asked, "rev-parse --verify --quiet HEAD")).toHaveLength(3);
    expect(callsOf(asked, "status --porcelain=v1 -z --untracked-files=all")).toHaveLength(3);

    // 聞き直さなかった値で書いた後も、次の操作は dg 自身の書き込みを外の変更と取り違えない
    const next = await reopenInitialized(f);
    expect((await runCommand(ticketCreate, next, { title: "B" })).data.id).toBe("t2");
    expect(await checkOutside(next.repo)).toEqual({ kind: "clean", initial: false });
  });

  it("dg ticket update（まとめ待ちに残す）は git を 10 回以下しか起動せず、ロックを放す前の基準の記録で HEAD を聞き直さない", async () => {
    const f = await initializedFixture();
    const a = await reopenInitialized(f);
    await runCommand(ticketCreate, a, { title: "A" });
    const { value: updated, asked } = await countingGit(f.root, async () => {
      const ctx = await openContext({ cwd: f.cloneA, actor: { kind: "human" } });
      return runCommand(ticketUpdate, ctx, { ticket: "t1", title: "まとめ待ち" });
    });
    expect(updated.write).toMatchObject({ committed: false, pushed: false });
    expect(asked.length).toBeLessThanOrEqual(10);
    // HEAD は入口とロックの入口の 2 回。作業ツリーの変更は、書いた後の基準の記録でも読み直す（3 回）
    expect(callsOf(asked, "rev-parse --verify --quiet HEAD")).toHaveLength(2);
    expect(callsOf(asked, "status --porcelain=v1 -z --untracked-files=all")).toHaveLength(3);

    // 基準には、入口で読んだ HEAD と書いた後の作業ツリーの変更が入った：続く操作は外の変更と取り違えない
    const next = await reopenInitialized(f);
    expect(await checkOutside(next.repo)).toEqual({ kind: "clean", initial: false });
    // まとめ待ちがあるときの即時の操作は、入口で読んだ変更から「ある」と分かり、status を聞き直さずに先にコミットする
    const { value: created, asked: withPending } = await countingGit(f.root, () =>
      runCommand(ticketCreate, next, { title: "B" }),
    );
    expect(created.warnings).toEqual(["Committed the pending changes first"]);
    expect(created.write).toMatchObject({ committed: true, pushed: true });
    expect(callsOf(withPending, "status --porcelain --untracked-files=normal")).toEqual([]);
    // まとめ待ちのコミットが HEAD を動かしたので、取り込みの前に読み直す（取り込みの後の 1 回と合わせて 2 回）
    expect(callsOf(withPending, "rev-parse HEAD")).toHaveLength(2);
    expect(next.store.tickets.get("t1")?.data.title).toBe("まとめ待ち");
    expect((await git(next.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    expect(await checkOutside(next.repo)).toEqual({ kind: "clean", initial: false });
  });
});

// 同じ問い合わせ（status・show-ref・rev-parse HEAD）は、間に書き込みのない範囲で 1 回の結果を使い回す（t1046）。
// 残る重なりの理由は、呼び出し元（git/write.ts の withWriteLock、sync.ts の syncLocked・reconcileLocked・syncResult）のコメントにある
describe("sync の git の起動", () => {
  it("何もすることのない sync は git を 20 回以下しか起動せず、続く sync も外の変更と取り違えない", async () => {
    const f = await fixture();
    // CLI と同じく、マージドライバのコマンドを渡す（登録を確かめる git config も数える）
    const mergeDriver = [process.execPath, path.join(f.root, "dg.js"), "merge-driver"];
    await writeFile(mergeDriver[1]!, "");
    const a = await initialized(f.cloneA, { mergeDriver });
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, a, {});
    const idle = await openContext({ cwd: f.cloneA, actor: a.actor, mergeDriver });
    const { value: synced, asked } = await countingGit(f.root, () => runCommand(sync, idle, {}));
    expect(synced.data).toMatchObject({ fetched: true, integrated: false, pushed: false });
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    expect(synced.warnings).toEqual([]);
    // CLI の dg sync は、このほかにリポジトリを開くときの 4 回を起動する（合わせて 24 回以下）
    expect(asked.length).toBeLessThanOrEqual(20);
    expect(asked.filter((line) => line.includes(" show-ref "))).toHaveLength(1);
    expect(asked.filter((line) => line.includes(" merge-base "))).toHaveLength(1);

    // 取り込みのロックは基準を記録し直さずに放した。まとめ待ちの変更の後も、次の sync は dg 自身の書き込みを外の変更と取り違えない
    await runCommand(ticketUpdate, idle, { ticket: "t1", title: "まとめ待ち" });
    const next = await runCommand(sync, idle, {});
    expect(next.data).toMatchObject({ pushed: true });
    expect(next.warnings).toEqual([]);
    expect((await runCommand(sync, idle, {})).warnings).toEqual([]);
  });

  it("何もしない取り込みのロックの間に dg の外で変えたファイルは、基準に入らず、次の書くコマンドが OUTSIDE_CHANGES で見つける", async () => {
    const f = await fixture();
    // 上のテストと同じく、マージドライバのコマンドを渡す（登録の直しで何もしない取り込みから外れないように）
    const mergeDriver = [process.execPath, path.join(f.root, "dg.js"), "merge-driver"];
    await writeFile(mergeDriver[1]!, "");
    const a = await initialized(f.cloneA, { mergeDriver });
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, a, {});
    const idle = await openContext({ cwd: f.cloneA, actor: a.actor, mergeDriver });
    // ロックの中の取り込み（rebase）の後、push の前に数える rev-list の 1 回目で、チケットのファイルを dg の外で書き換える git を PATH の先頭に置く
    const bin = path.join(f.root, "editing-bin");
    const edited = path.join(f.root, "edited");
    const ticket = path.join(idle.repo.dataDir, "tickets", "t1.md");
    const saved = process.env["PATH"];
    await mkdir(bin);
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" rev-list "*) if [ ! -e '${edited}' ]; then : > '${edited}'; echo 'outside' >> '${ticket}'; fi;; esac\nPATH='${saved ?? ""}' exec git "$@"\n`,
      { mode: 0o755 },
    );
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    cleanups.push(async () => {
      process.env["PATH"] = saved;
    });
    const synced = await runCommand(sync, idle, {});
    process.env["PATH"] = saved;
    // 取り込みは何も変えず（ロックを放す前に基準を記録し直さない道）、その間に書き換えが起きた
    expect(synced.data).toMatchObject({ fetched: true, integrated: false, pushed: false });
    expect(await readFile(ticket, "utf8")).toContain("outside");
    // 書き換えは基準に入っていないので、続く照合のロックの入口が見つけて照合を書かない
    expect(synced.warnings).toEqual([
      expect.stringContaining("the reconcile was skipped because it could not write"),
    ]);
    expect(synced.warnings[0]).toContain("(Uncommitted changes: tickets/t1.md)");
    // 次の書くコマンドも見つけて書かずに止まる
    await expect(
      runCommand(ticketUpdate, idle, { ticket: "t1", title: "書かない" }),
    ).rejects.toMatchObject({
      code: "OUTSIDE_CHANGES",
      detail: "Uncommitted changes: tickets/t1.md",
    });
  });
});
