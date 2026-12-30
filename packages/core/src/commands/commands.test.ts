// コマンドの結合テストのうち、init・用意（setup のコマンド）・仮番号の振り直し。チケット・Epic・Iteration・Plan は commands-*.test.ts、照合は sync-reconcile.test.ts

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { UsageError } from "../errors.js";
import { checkOutside } from "../git/outside.js";
import { withWrite } from "../git/write.js";
import { readBranchingMode } from "../model/branching.js";
import { configFields, defaultConfig, flattenConfig } from "../model/config.js";
import { REMOVED_CONFIG_KEYS } from "../storage/removed-config-keys.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { epicClose, epicCreate } from "./epic.js";
import { findCommand } from "./index.js";
import { iterationAdd, iterationCreate } from "./iteration.js";
import { lint } from "./lint.js";
import { planClose, planCreate } from "./plan.js";
import { retroPerspective } from "./retro.js";
import {
  configSet,
  configShow,
  configUnset,
  init,
  validate,
  type ConfigShowView,
} from "./setup.js";
import { sync } from "./sync.js";
import { ticketCheck, ticketCreate, ticketMove, ticketUpdate } from "./ticket.js";
import {
  cleanups,
  fixture,
  initialized,
  initializedBothFixture,
  initializedFixture,
  reopenInitialized,
  runCleanups,
  setDependsOn,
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
    await runCommand(init, ctx, {});
    expect(await ctx.store.readTeamConfigRaw()).toEqual({
      git: { remote: "origin", base_branch: "main" },
    });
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
  it("validate と lint が指摘を出し、config.set が 1 項目を変える", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A", body: "本文だけ\n" });
    // 雛形のまま（項目が空）
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s" });
    // 概要にだけチェックリストがあっても、受け入れ条件は空
    await runCommand(ticketCreate, ctx, {
      title: "C",
      body: "## 概要\n\n- [ ] x\n\n## 受け入れ条件\n\n- [ ] \n",
    });
    // 項目があれば指摘しない。済みの項目と占位の … も項目として数える
    await runCommand(ticketCreate, ctx, { title: "D", acceptance: ["a"] });
    await runCommand(ticketCreate, ctx, {
      title: "E",
      body: "## 概要\n\ns\n\n## 受け入れ条件\n\n- [x] 済み\n- [ ] …\n",
    });
    await expect(
      runCommand(ticketCreate, ctx, { title: "F", acceptance: ["a\nb"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      detail: expect.stringContaining("Write each item on one line"),
    });
    // done のチケットは未チェックが残っていても（F）、全部付いていても（G）指摘しない。未チェックは照合で done に進めたときだけ sync が警告する
    await runCommand(ticketCreate, ctx, { title: "F", acceptance: ["a", "b", "c"] });
    await runCommand(ticketCheck, ctx, { ticket: "t6", items: [2] });
    await runCommand(ticketMove, ctx, { ticket: "t6", status: "done", override: "PR なし" });
    await runCommand(ticketCreate, ctx, { title: "G", acceptance: ["a"] });
    await runCommand(ticketCheck, ctx, { ticket: "t7", all: true });
    await runCommand(ticketMove, ctx, { ticket: "t7", status: "done", override: "PR なし" });
    // 英語の名前の節も日本語と同じに読む（H は指摘なし、I は項目が空）
    await runCommand(ticketCreate, ctx, {
      title: "H",
      body: "## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] a\n",
    });
    await runCommand(ticketCreate, ctx, {
      title: "I",
      body: "## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] \n",
    });
    const v = await runCommand(validate, ctx, {});
    expect(v.data.ok).toBe(true);
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      ["t1", "lint_summary_missing", "The body has no ## Summary (or ## 概要)"],
      [
        "t1",
        "lint_acceptance_missing",
        "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
      ],
      ["t2", "lint_acceptance_empty", "The acceptance criteria have no items"],
      ["t3", "lint_acceptance_empty", "The acceptance criteria have no items"],
      ["t9", "lint_acceptance_empty", "The acceptance criteria have no items"],
    ]);
    const c = await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    expect(c.data.commit.mode).toBe("each");
    expect(c.data.git.remote).toBe("origin");
    // 画面は配列をそのまま渡す。config.show の fields は値と一緒に既定値と説明を返す
    const list = await runCommand(configSet, ctx, {
      key: "actions.test",
      value: ["mise", "run", "check"],
    });
    expect(list.data.actions.test).toEqual(["mise", "run", "check"]);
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

  it("config.set は文字列の項目に数字だけ・true だけの値を文字列のまま保存し、真偽値・数値・リストの項目は変換して保存する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // 文字列の項目：数字だけ・true・false だけでも文字列のまま
    const year = await runCommand(configSet, ctx, { key: "git.base_branch", value: "2026" });
    expect(year.data.git.base_branch).toBe("2026");
    const t = await runCommand(configSet, ctx, { key: "git.remote", value: "true" });
    expect(t.data.git.remote).toBe("true");
    const fl = await runCommand(configSet, ctx, { key: "worktree.root", value: "false" });
    expect(fl.data.worktree.root).toBe("false");
    // 真偽値の項目："true"・"false" は真偽値に直し、ほかの文字列は拒む
    const on = await runCommand(configSet, ctx, { key: "merge.delete_branch", value: "true" });
    expect(on.data.merge.delete_branch).toBe(true);
    const off = await runCommand(configSet, ctx, { key: "merge.delete_branch", value: "false" });
    expect(off.data.merge.delete_branch).toBe(false);
    await expect(
      runCommand(configSet, ctx, { key: "merge.delete_branch", value: "yes" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // 数値の項目（work.parallel）：数字の文字列は数値に直し、範囲（1〜10）の外と整数でない値は拒む
    const p = await runCommand(configSet, ctx, { key: "work.parallel", value: "5" });
    expect(p.data.work.parallel).toBe(5);
    for (const value of ["0", "11", "2.5", "many", ""])
      await expect(
        runCommand(configSet, ctx, { key: "work.parallel", value }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // 個人の設定（--local）でも書け、範囲の外は拒む
    const mine = await runCommand(configSet, ctx, {
      key: "work.parallel",
      value: "2",
      local: true,
    });
    expect(mine.data.work.parallel).toBe(2);
    await expect(
      runCommand(configSet, ctx, { key: "work.parallel", value: "11", local: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // スキーマにない項目（looseObject が通す）も数値に直す
    const n = await runCommand(configSet, ctx, { key: "git.depth", value: "3" });
    expect((n.data.git as Record<string, unknown>).depth).toBe(3);
    // リストの項目：カンマ区切りで配列に。数字だけ・true だけの要素も文字列のまま、空文字は空の配列
    const list = await runCommand(configSet, ctx, {
      key: "actions.test",
      value: "mise, run,2026",
    });
    expect(list.data.actions.test).toEqual(["mise", "run", "2026"]);
    const one = await runCommand(configSet, ctx, { key: "actions.test", value: "true" });
    expect(one.data.actions.test).toEqual(["true"]);
    const empty = await runCommand(configSet, ctx, { key: "actions.test", value: "" });
    expect(empty.data.actions.test).toEqual([]);
    // 読み直しても保存した値のまま
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.git).toMatchObject({ base_branch: "2026", remote: "true", depth: 3 });
    expect(shown.merge.delete_branch).toBe(false);
  });

  it("config.set は enum の項目（commit.mode）を空・null・値の省略にしても既定に戻さず弾き、値は変わらない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    for (const value of ["", null, undefined]) {
      await expect(runCommand(configSet, ctx, { key: "commit.mode", value })).rejects.toMatchObject(
        { code: "VALIDATION_FAILED" },
      );
    }
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.commit.mode).toBe("each");
  });

  it("config.set は空にすると既定に戻る項目（clears_to_default）を空にすると既定に戻し、既定が空の項目は空のまま、配列の項目は空の配列にする", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const defaults = defaultConfig();
    // 空の扱いは項目の定義の clears_to_default で決まる（既定が空でない文字列の項目だけ true）
    const byKey = new Map(configFields().map((x) => [x.key, x]));
    expect(byKey.get("priority.high")?.clears_to_default).toBe(true);
    expect(byKey.get("models.light")?.clears_to_default).toBe(false);
    expect(byKey.get("review.heavy_categories")?.clears_to_default).toBe(false);
    // priority.* を書き換えてから空にすると、Core の既定の文に戻る
    await runCommand(configSet, ctx, { key: "priority.high", value: "独自の基準" });
    const cleared = await runCommand(configSet, ctx, { key: "priority.high", value: "" });
    expect(cleared.data.priority.high).toBe(defaults.priority.high);
    // 読み直しても既定のまま。キーを消すので config.yaml には書かれない
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.priority.high).toBe(defaults.priority.high);
    // 既定が空の項目（models.*）は空のまま
    await runCommand(configSet, ctx, { key: "models.light", value: "sonnet" });
    const light = await runCommand(configSet, ctx, { key: "models.light", value: "" });
    expect(light.data.models.light).toBe("");
    // 配列の項目は空にすると空の配列（既定の空に一致）
    await runCommand(configSet, ctx, { key: "review.heavy_categories", value: "security" });
    const list = await runCommand(configSet, ctx, { key: "review.heavy_categories", value: "" });
    expect(list.data.review.heavy_categories).toEqual([]);
  });

  it("config.set --local は個人の設定（deguboard-local/config.yaml）に書き、各コマンドは個人 > チーム > 既定 の値を使い、コミットも push もしない（t437）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(configSet, ctx, { key: "models.light", value: "team-light" });
    await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    const head = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout;
    const status = (await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout;
    const remoteHead = (await git(f.remoteDir, ["rev-parse", "deguboard"])).stdout;
    const teamFile = await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8");

    const set = await runCommand(configSet, ctx, {
      key: "models.light",
      value: "my-light",
      local: true,
    });
    expect(set.data.models.light).toBe("my-light");
    expect(set.write).toBeUndefined();
    await runCommand(configSet, ctx, { key: "commit.mode", value: "manual", local: true });
    await runCommand(configSet, ctx, { key: "notify.approvals", value: "false", local: true });
    // 個人のファイルに入り、チームのファイル・コミット・リモートは変わらない
    const localFile = path.join(ctx.repo.localDir, "config.yaml");
    const text = await readFile(localFile, "utf8");
    expect(text).toContain("light: my-light");
    expect(text).toContain("mode: manual");
    expect(text).toContain("approvals: false");
    expect(await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8")).toBe(teamFile);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
    expect((await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout).toBe(status);
    expect((await git(f.remoteDir, ["rev-parse", "deguboard"])).stdout).toBe(remoteHead);
    // 開き直した文脈（ほかのコマンド）も重ねた値を読む。チームの値はそのまま
    const again = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
    expect(again.config.models.light).toBe("my-light");
    expect(again.config.commit.mode).toBe("manual");
    expect(again.config.notify.approvals).toBe(false);
    expect(again.store.teamConfig.models.light).toBe("team-light");
    expect(again.store.teamConfig.commit.mode).toBe("each");
    // 別の clone には届かない（Git に入らない）
    const other = await openContext({ cwd: f.cloneB, initialize: {} });
    expect(other.store.localConfig).toEqual({});
    expect(other.config.models.light).not.toBe("my-light");
    // 文字列の項目に空文字を入れると個人の上書きを外す（既定が空でない git.remote）
    await runCommand(configSet, ctx, { key: "git.remote", value: "mine", local: true });
    expect(ctx.store.config.git.remote).toBe("mine");
    const cleared = await runCommand(configSet, ctx, {
      key: "git.remote",
      value: "",
      local: true,
    });
    expect(cleared.data.git.remote).toBe("origin");
    expect(await readFile(localFile, "utf8")).not.toContain("remote");
  });

  it("config.set --local はチーム専用・未知の項目と不正な値を VALIDATION_FAILED で拒み、個人のファイルに書かない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const localFile = path.join(ctx.repo.localDir, "config.yaml");
    for (const [key, value] of [
      ["merge.delete_branch", "true"],
      ["metrics.read_transcripts", "true"],
      ["git.base_branch", "develop"],
      ["review.heavy_categories", "security"],
      ["nope.key", "x"],
      ["commit.mode", "nope"],
    ]) {
      await expect(runCommand(configSet, ctx, { key, value, local: true })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    await expect(readFile(localFile, "utf8")).rejects.toThrow();
    // チームの値も変わっていない
    expect(ctx.store.config.merge.delete_branch).toBe(false);
    expect(ctx.store.config.commit.mode).toBe("batch");
  });

  it("config.unset は --local で個人の上書きを外してチームの値に戻し、--local なしでチームの値を既定に戻す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const localFile = path.join(ctx.repo.localDir, "config.yaml");
    await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    await runCommand(configSet, ctx, { key: "commit.mode", value: "manual", local: true });
    await runCommand(configSet, ctx, { key: "models.heavy", value: "opus", local: true });
    expect(ctx.store.config.commit.mode).toBe("manual");
    const head = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout;

    const unsetLocal = await runCommand(configUnset, ctx, { key: "commit.mode", local: true });
    expect(unsetLocal.data.commit.mode).toBe("each");
    expect(unsetLocal.write).toBeUndefined();
    expect(await readFile(localFile, "utf8")).not.toContain("commit");
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
    // 上書きが残らなければ個人のファイルを消す
    await runCommand(configUnset, ctx, { key: "models.heavy", local: true });
    await expect(readFile(localFile, "utf8")).rejects.toThrow();
    expect(ctx.store.localConfig).toEqual({});
    // チーム専用の項目は --local で外せない（個人の設定には入らない）
    await expect(
      runCommand(configUnset, ctx, { key: "merge.delete_branch", local: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // --local なしはチームの config.yaml からキーを消して既定に戻す。ほかの書き込みと同じ経路（withWrite）を通る
    const unsetTeam = await runCommand(configUnset, ctx, { key: "commit.mode" });
    expect(unsetTeam.data.commit.mode).toBe("batch");
    expect(unsetTeam.write).toBeDefined();
    expect(await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8")).not.toContain(
      "commit",
    );
    // 選択肢の項目も unset なら既定に戻せる（set の空は弾く）。配列の項目は空の配列に
    await runCommand(configSet, ctx, { key: "review.heavy_categories", value: "security" });
    const list = await runCommand(configUnset, ctx, { key: "review.heavy_categories" });
    expect(list.data.review.heavy_categories).toEqual([]);
    // なくした項目（前の版の config.yaml に残った actor.human_only・merge.approval_overrides・auto.merge・auto.decisions・flow.skip）も、
    // unset でファイルから消せる。残っていても読まない（誤りにもしない）
    const file = path.join(ctx.repo.dataDir, "config.yaml");
    await runCommand(configSet, ctx, { key: "actor.human_only", value: ["epic.close"] });
    await runCommand(configSet, ctx, { key: "merge.approval_overrides", value: ["review"] });
    await runCommand(configSet, ctx, { key: "auto.merge", value: "true" });
    await runCommand(configSet, ctx, { key: "auto.decisions", value: "assign, plan" });
    await runCommand(configSet, ctx, { key: "flow.skip", value: "audit" });
    const before = await readFile(file, "utf8");
    for (const word of ["human_only", "auto:", "decisions:", "flow:", "skip:"])
      expect(before).toContain(word);
    expect((await runCommand(validate, ctx, {})).data.ok).toBe(true);
    await runCommand(configUnset, ctx, { key: "actor.human_only" });
    await runCommand(configUnset, ctx, { key: "merge.approval_overrides" });
    await runCommand(configUnset, ctx, { key: "auto.merge" });
    await runCommand(configUnset, ctx, { key: "auto.decisions" });
    await runCommand(configUnset, ctx, { key: "flow.skip" });
    const text = await readFile(file, "utf8");
    for (const word of ["human_only", "approval_overrides", "auto:", "decisions:", "flow:"])
      expect(text).not.toContain(word);
  });

  it("個人のファイルにあるチーム専用・未知の項目と読めない値は無視して validate が警告し、チームの set は個人の上書きを写さない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await mkdir(ctx.repo.localDir, { recursive: true });
    await writeFile(
      path.join(ctx.repo.localDir, "config.yaml"),
      [
        "commit:",
        "  mode: each",
        "merge:",
        "  delete_branch: true",
        "push:",
        "  mode: なし",
        "unknown_key: 1",
        "",
      ].join("\n"),
    );
    const reopened = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
    expect(reopened.config.commit.mode).toBe("each");
    expect(reopened.config.merge.delete_branch).toBe(false);
    expect(reopened.config.push.mode).toBe("auto");
    const v = await runCommand(validate, reopened, {});
    expect(v.data.ok).toBe(true);
    expect(v.data.issues.map((i) => [i.severity, i.path, i.code, i.message])).toEqual([
      [
        "warning",
        "deguboard-local/config.yaml",
        "local_config_ignored",
        "Ignored the personal setting merge.delete_branch",
      ],
      [
        "warning",
        "deguboard-local/config.yaml",
        "local_config_ignored",
        "Ignored the personal setting push.mode",
      ],
      [
        "warning",
        "deguboard-local/config.yaml",
        "local_config_ignored",
        "Ignored the personal setting unknown_key",
      ],
    ]);
    // 同じ最上位（commit）のチームの項目を変えても、個人の上書き（each）はチームのファイルに写らない
    await runCommand(configSet, reopened, { key: "commit.extra", value: "1" });
    const teamText = await readFile(path.join(reopened.repo.dataDir, "config.yaml"), "utf8");
    expect(teamText).toContain("extra: 1");
    expect(teamText).not.toContain("each");
    expect(reopened.store.teamConfig.commit.mode).toBe("batch");
    expect(reopened.store.config.commit.mode).toBe("each");
    // 個人の set は、前から無視されていた項目を残したまま書ける
    await runCommand(configSet, reopened, { key: "models.light", value: "l", local: true });
    const localText = await readFile(path.join(reopened.repo.localDir, "config.yaml"), "utf8");
    expect(localText).toContain("unknown_key: 1");
    expect(localText).toContain("light: l");
    // YAML として読めなければ警告して無視し、チームの値で動く
    await writeFile(path.join(ctx.repo.localDir, "config.yaml"), "commit: [\n");
    const broken = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
    expect(broken.config.commit.mode).toBe("batch");
    const bv = await runCommand(validate, broken, {});
    expect(bv.data.ok).toBe(true);
    expect(bv.data.issues.map((i) => [i.severity, i.code])).toEqual([["warning", "yaml_error"]]);
  });

  describe("チームの config.yaml の 1 項目だけの書き込み", () => {
    /** 前の版の項目・未知の項目・空の一覧を混ぜた、人が書いた形の config */
    const WRITTEN = {
      git: { remote: "origin", base_branch: "main", label_bases: ["hotfix=main"], extra: 1 },
      merge: { base_methods: [] },
      commit: { mode: "each" },
      models: { light: "haiku", claude: { heavy: "opus" } },
    };

    async function written() {
      const f = await initializedFixture();
      const ctx = await reopenInitialized(f);
      await withWrite(ctx, () => ctx.store.writeConfig(WRITTEN), { message: "元の config を書く" });
      const read = () => readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8");
      return { ctx, read, before: await read() };
    }

    it("config.set は、頼んだ項目のほかをファイルに足さず、消さない（今ある節・まだない節・入れ子・既定と同じ値・なくした項目のある節）", async () => {
      const { ctx, read, before } = await written();
      const steps: [string, unknown, string, string][] = [
        // 今ある節：同じ節のなくした項目と未知の項目は残り、ほかの項目の既定は入らない
        ["git.base_branch", "trunk", "  base_branch: main\n", "  base_branch: trunk\n"],
        ["git.base_branch", "main", "  base_branch: trunk\n", "  base_branch: main\n"],
        // 入れ子：同じ入れ子の、書いていない項目は入らない
        ["models.claude.heavy", "sonnet", "    heavy: opus\n", "    heavy: sonnet\n"],
      ];
      let text = before;
      for (const [key, value, from, to] of steps) {
        const r = await runCommand(configSet, ctx, { key, value });
        expect(text).toContain(from);
        text = text.replace(from, to);
        expect(await read()).toBe(text);
        // 戻りは、既定で補ったチームの値のまま
        expect(flattenConfig(r.data)[key]).toBe(value);
        expect(r.data.work).toEqual(defaultConfig().work);
      }
      // まだない節：その項目だけの節を足す。既定と同じ値でも、頼まれた項目は書く
      const parallel = defaultConfig().work.parallel;
      await runCommand(configSet, ctx, { key: "work.parallel", value: String(parallel) });
      expect(await read()).toBe(`${text}work:\n  parallel: ${parallel}\n`);
    });

    it("config.unset は、頼んだ項目だけを消す（残る節・最後の 1 項目の節・入れ子・書いていない項目）", async () => {
      const { ctx, read, before } = await written();
      let text = before;
      for (const [key, from] of [
        ["models.light", "  light: haiku\n"],
        // 節の最後の 1 項目を消すと、空の節を残さない
        ["commit.mode", "commit:\n  mode: each\n"],
        ["models.claude.heavy", "models:\n  claude:\n    heavy: opus\n"],
      ] as const) {
        const r = await runCommand(configUnset, ctx, { key });
        expect(text).toContain(from);
        text = text.replace(from, "");
        expect(await read()).toBe(text);
        expect(flattenConfig(r.data)[key]).toEqual(flattenConfig(defaultConfig())[key]);
      }
      // 書いていない項目（今ある節と、まだない節）は何も変えない
      for (const key of ["git.branching.mode", "work.parallel"]) {
        await runCommand(configUnset, ctx, { key });
        expect(await read()).toBe(text);
      }
    });

    it("スキーマに合わない値は、ファイルを変えずに弾く", async () => {
      const { ctx, read, before } = await written();
      await expect(
        runCommand(configSet, ctx, { key: "work.parallel", value: "0" }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await read()).toBe(before);
    });

    it("--local の書き込みも、個人の config.yaml に頼んだ項目だけを書く", async () => {
      const { ctx, read, before } = await written();
      const local = () => readFile(path.join(ctx.repo.localDir, "config.yaml"), "utf8");
      await runCommand(configSet, ctx, { key: "commit.mode", value: "manual", local: true });
      await runCommand(configSet, ctx, { key: "models.light", value: "l", local: true });
      expect(await local()).toBe("commit:\n  mode: manual\nmodels:\n  light: l\n");
      await runCommand(configUnset, ctx, { key: "models.light", local: true });
      expect(await local()).toBe("commit:\n  mode: manual\n");
      expect(await read()).toBe(before);
    });
  });

  it("なくした項目がチームの config.yaml に残っていれば validate と config.show が名前を挙げて警告し、案内した config unset で消える（残り方の組み合わせは storage/removed-config-keys.test.ts）", async () => {
    const f = await initializedFixture();
    const writer = await reopenInitialized(f);
    expect((await runCommand(validate, writer, {})).data.issues).toEqual([]);
    expect((await runCommand(configShow, writer, {})).warnings).toEqual([]);
    // 前の版の dg が書いた形を、dg の書き込みとして直に書く
    const { git: gitConfig, merge, models } = writer.store.teamConfig;
    const agentModels = { light: "haiku", standard: "sonnet", heavy: "opus" };
    await withWrite(
      writer,
      () =>
        writer.store.writeConfig({
          git: {
            ...gitConfig,
            label_bases: ["hotfix=main"],
            label_prefixes: ["hotfix=hotfix"],
            promotions: ["develop=main"],
          },
          merge: { ...merge, base_methods: ["main=merge"] },
          models: { ...models, "claude-code": agentModels, codex: agentModels },
        }),
      { message: "前の版の項目を書く" },
    );

    const ctx = await reopenInitialized(f);
    const found = (await runCommand(validate, ctx, {})).data;
    // 警告なので、validate は通る
    expect(found.ok).toBe(true);
    expect(found.issues.map((i) => [i.severity, i.code, i.message.split(" ")[0]])).toEqual(
      REMOVED_CONFIG_KEYS.map((key) => ["warning", "removed_config_key", key]),
    );
    const texts = found.issues.map((i) => `config.yaml: ${i.message}`);
    expect((await runCommand(configShow, ctx, {})).warnings).toEqual(texts);
    expect((await runCommand(configShow, ctx, { fields: true })).warnings).toEqual(texts);
    // 読めないファイルの数（VS Code の状態の表示）には数えない
    expect(ctx.store.issues).toEqual([]);

    // 警告の文が案内するコマンドの項目をそのまま渡すと、その項目だけが消える
    // （codex の警告の移し方は同じ tier の claude-code の値の有無で変わるので、残る項目の名前で比べる）
    const keyOf = (warning: string) => warning.split(" ")[1];
    for (const [index, issue] of found.issues.entries()) {
      const key = /`dg config unset ([^`]+)`/.exec(issue.message)![1]!;
      await runCommand(configUnset, ctx, { key });
      expect((await runCommand(configShow, ctx, {})).warnings.map(keyOf)).toEqual(
        texts.slice(index + 1).map(keyOf),
      );
    }
    const text = await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8");
    for (const key of REMOVED_CONFIG_KEYS) expect(text).not.toContain(key.split(".")[1]);
    expect((await runCommand(validate, ctx, {})).data.issues).toEqual([]);

    // 個人の config.yaml に書いたものは、前からの「無視した」警告が名前を挙げる（同じ項目を 2 回は知らせない）
    await mkdir(ctx.repo.localDir, { recursive: true });
    await writeFile(
      path.join(ctx.repo.localDir, "config.yaml"),
      "git:\n  label_bases: [hotfix=main]\n",
    );
    const personal = await reopenInitialized(f);
    expect((await runCommand(validate, personal, {})).data.issues.map((i) => i.message)).toEqual([
      "Ignored the personal setting git.label_bases",
    ]);
  });

  it("config.show --fields はこのクローンのリモートの名前と、認証情報を落とした URL を名前の順で返す（URL の形の組み合わせは git/repo.test.ts）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await git(ctx.repo.topLevel, [
      "remote",
      "add",
      "upstream",
      "https://user:token@example.com/owner/repo.git",
    ]);
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    const origin = (await git(ctx.repo.topLevel, ["remote", "get-url", "origin"])).stdout.trim();
    expect(shown.remotes).toEqual([
      { name: "origin", url: origin },
      { name: "upstream", url: "https://example.com/owner/repo.git" },
    ]);
  });

  it("config.show --fields は保存済みの git.data_remote に当たるリモートを、チームの値と個人を重ねた値のそれぞれで返す（https の値は ssh のリモートに当たる。t1266）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await git(ctx.repo.topLevel, [
      "remote",
      "add",
      "kanban",
      "ssh://git:secret@example.com/acme/kanban.git",
    ]);
    // 個人の設定に https の URL を書く（チームの値は空のまま）。手元のリモートは同じリポジトリの ssh
    await ctx.store.writeLocalConfig("git.data_remote", "https://example.com/acme/kanban");
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    const origin = (await git(ctx.repo.topLevel, ["remote", "get-url", "origin"])).stdout.trim();
    expect(shown.data_remotes).toEqual({
      team: { kind: "url", name: "origin", url: origin, from_code: true },
      // URL は認証情報を落として返す
      config: {
        kind: "url",
        name: "kanban",
        url: "ssh://git@example.com/acme/kanban.git",
        from_code: false,
      },
    });
    // 当たるリモートのない URL と、ない名前。確かめるだけで、リモートは足さない
    await ctx.store.writeLocalConfig("git.data_remote", "git@example.com:acme/other.git");
    const byUrl = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(byUrl.data_remotes.config).toEqual({ kind: "by_url" });
    await ctx.store.writeLocalConfig("git.data_remote", "gone");
    const missing = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(missing.data_remotes.config).toEqual({ kind: "missing", name: "gone" });
    expect((await git(ctx.repo.topLevel, ["remote"])).stdout.trim().split("\n").sort()).toEqual([
      "kanban",
      "origin",
    ]);
  });

  it("config.show --fields は項目ごとの scope と、チームの値・個人の上書きを返す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(configSet, ctx, { key: "models.light", value: "team-light" });
    await runCommand(configSet, ctx, { key: "models.light", value: "my-light", local: true });
    await runCommand(configSet, ctx, { key: "notify.approvals", value: "false", local: true });
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(shown.config.models.light).toBe("my-light");
    expect(shown.team.models.light).toBe("team-light");
    expect(shown.local).toEqual({ "models.light": "my-light", "notify.approvals": false });
    const byKey = new Map(shown.fields.map((x) => [x.key, x]));
    expect(byKey.get("models.light")?.scope).toBe("local");
    expect(byKey.get("merge.delete_branch")?.scope).toBe("team");
    // 空にすると既定に戻るか（設定画面が読む）。既定が空でない文字列の項目だけ true
    expect(byKey.get("git.remote")?.clears_to_default).toBe(true);
    expect(byKey.get("models.light")?.clears_to_default).toBe(false);
    expect(byKey.get("merge.delete_branch")?.clears_to_default).toBe(false);
    // 既定は、チームと個人の値を変えても既定のまま返す。葉の項目は fields の default と同じ値で、
    // fields に入らない振り返りの観点（retro.perspectives）の既定も返す（画面が既定のままかを比べる）
    expect(shown.defaults).toEqual(defaultConfig());
    expect(shown.defaults.models.light).toBe(byKey.get("models.light")?.default);
    expect(flattenConfig(shown.defaults)).toMatchObject(
      Object.fromEntries(
        shown.fields.filter((x) => x.default !== undefined).map((x) => [x.key, x.default]),
      ),
    );
    expect(shown.defaults.retro.perspectives.outcome).toBeDefined();
    await runCommand(retroPerspective, ctx, { id: "outcome", name: "Outcome" });
    const rewritten = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(rewritten.team.retro.perspectives.outcome?.name).toBe("Outcome");
    expect(rewritten.defaults.retro.perspectives).toEqual(shown.defaults.retro.perspectives);
    // --fields なしは重ねた値だけ
    expect((await runCommand(configShow, ctx, {})).data).toMatchObject({
      models: { light: "my-light" },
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

  it("lint は閉じた Epic に残る終わっていないチケットと、すべて終わったのに開いている Epic・Plan を指摘する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    await runCommand(epicCreate, ctx, { title: "閉じた", summary: "s" });
    await runCommand(epicCreate, ctx, { title: "終わった", summary: "s" });
    await runCommand(epicCreate, ctx, { title: "途中", summary: "s" });
    await runCommand(ticketCreate, ctx, { title: "A", summary: "s", acceptance, epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s", acceptance, epic: "e2" });
    await runCommand(ticketCreate, ctx, { title: "C", summary: "s", acceptance, epic: "e3" });
    await runCommand(ticketCreate, ctx, { title: "D", summary: "s", acceptance, epic: "e3" });
    await runCommand(epicClose, ctx, { epic: "e1", force: true });
    await runCommand(planCreate, ctx, { tickets: ["t2"] });
    await runCommand(planCreate, ctx, { tickets: ["t3"] });
    for (const ticket of ["t2", "t3"])
      await runCommand(ticketMove, ctx, { ticket, status: "done", override: "PR なし" });
    await runCommand(planClose, ctx, { plan: "p2" });
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      ["e1", "lint_epic_closed_unfinished", "Unfinished tickets t1 remain in a closed Epic"],
      ["e2", "lint_epic_finished_open", "All tickets are finished, but the Epic is open"],
      ["p1", "lint_plan_finished_open", "All tickets are finished, but the Plan is open"],
    ]);
  });

  it("lint は todo のチケットの References のうち、作業ツリーにないパスを指摘し、ある・印の付いたパスと done のチケットは指摘しない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await mkdir(path.join(ctx.repo.topLevel, "src"), { recursive: true });
    await writeFile(path.join(ctx.repo.topLevel, "src", "here.ts"), "");
    const body =
      "## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] a\n\n## References\n\n- src/here.ts、src/gone.ts\n- src/made.ts (new)\n- `dg lint --help`、t1\n";
    await runCommand(ticketCreate, ctx, { title: "A", body });
    await runCommand(ticketCreate, ctx, { title: "B", body });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "PR なし" });
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      [
        "t1",
        "lint_reference_missing",
        "## References names paths that are not in the repository: src/gone.ts. Fix the path, or write (new) right after a path that the ticket will create",
      ],
    ]);
    // 印は dg lint --help にも書く（dg guide import と同じ印）
    expect(lint.summary).toContain(
      "Write (new) right after the path of a file that the ticket will create",
    );
  });

  it("lint は Plan を作った後の depends_on の変更でできた after とまたぐ循環を、開いた Plan だけ経路つきで指摘する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    await runCommand(ticketCreate, ctx, { title: "A", summary: "s", acceptance });
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s", acceptance });
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2"], after: { t1: "t2" } });
    // 作ったときは循環しないが、後から t2 が t1 を待つようにするとまたぐ循環になる。dg の書き込みは拒否するので、直接の編集で作る
    await setDependsOn(ctx, "t2", "[t1]");
    await ctx.store.rescan();
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      [
        "p1",
        "lint_plan_wait_cycle",
        "after and depends_on form a cycle: t1 →(after) t2 →(depends_on) t1",
      ],
    ]);
    // 終わったチケットは待ちにならないので、そこを通る循環は指摘しない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned" });
    const through = await runCommand(lint, ctx, {});
    expect(through.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
    // Plan の外の t3 まで回る循環は経路つきで指摘し、t3 が終わると（終わったチケットへの depends_on は待ちにならないので）指摘しない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "todo" });
    await runCommand(ticketCreate, ctx, {
      title: "C",
      summary: "s",
      acceptance,
      depends_on: ["t1"],
    });
    await setDependsOn(ctx, "t2", "[t3]");
    await ctx.store.rescan();
    const outer = await runCommand(lint, ctx, {});
    expect(outer.data.issues.map((i) => i.message)).toEqual([
      "after and depends_on form a cycle: t1 →(after) t2 →(depends_on) t3 →(depends_on) t1",
    ]);
    await runCommand(ticketMove, ctx, { ticket: "t3", status: "done", override: "PR なし" });
    const outerDone = await runCommand(lint, ctx, {});
    expect(outerDone.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
    // 閉じた Plan は指摘しない
    await runCommand(planClose, ctx, { plan: "p1" });
    const closed = await runCommand(lint, ctx, {});
    expect(closed.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
  });

  it("lint.require_iteration が true のときだけ、Iteration に入らずに todo・abandoned 以外に進んだチケットを指摘し、閉じた Epic の done は除く", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    await runCommand(epicCreate, ctx, { title: "閉じた", summary: "s" });
    await runCommand(epicCreate, ctx, { title: "開いた", summary: "s" });
    await runCommand(iterationCreate, ctx, { name: "Sprint 1" });
    // t1: todo / t2: abandoned / t3: in_progress / t4: Iteration に入った in_progress
    // t5: 閉じた Epic の done / t6: 開いた Epic の done / t7: Epic のない done / t8: 閉じた Epic の in_progress
    for (const title of ["A", "B", "C", "D"])
      await runCommand(ticketCreate, ctx, { title, summary: "s", acceptance });
    await runCommand(ticketCreate, ctx, { title: "E", summary: "s", acceptance, epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "F", summary: "s", acceptance, epic: "e2" });
    await runCommand(ticketCreate, ctx, { title: "G", summary: "s", acceptance });
    await runCommand(ticketCreate, ctx, { title: "H", summary: "s", acceptance, epic: "e1" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t4"] });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned" });
    for (const ticket of ["t3", "t4", "t8"])
      await runCommand(ticketMove, ctx, { ticket, status: "in_progress" });
    for (const ticket of ["t5", "t6", "t7"])
      await runCommand(ticketMove, ctx, { ticket, status: "done", override: "PR なし" });
    await runCommand(epicClose, ctx, { epic: "e1", force: true });
    const missing = async () =>
      (await runCommand(lint, ctx, {})).data.issues
        .filter((i) => i.code === "lint_iteration_missing")
        .map((i) => [i.id, i.message]);
    // 既定（false）では指摘しない
    expect(ctx.store.config.lint.require_iteration).toBe(false);
    expect(await missing()).toEqual([]);
    const c = await runCommand(configSet, ctx, { key: "lint.require_iteration", value: "true" });
    expect(c.data.lint.require_iteration).toBe(true);
    expect(await missing()).toEqual([
      ["t3", "Moved to in_progress without being in an Iteration"],
      ["t6", "Moved to done without being in an Iteration"],
      ["t7", "Moved to done without being in an Iteration"],
      ["t8", "Moved to in_progress without being in an Iteration"],
    ]);
    await runCommand(configSet, ctx, { key: "lint.require_iteration", value: "false" });
    expect(await missing()).toEqual([]);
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
