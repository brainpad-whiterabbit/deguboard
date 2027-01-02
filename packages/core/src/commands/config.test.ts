// dg config（show・set・unset）の結合テスト：値の直し方と拒否、チームと個人のファイルへの書き込み、config.show --fields の中身、
// なくした項目の警告（validate と同じ文）。スキーマの単体は model/schema.test.ts、書く権限は governance.test.ts、
// データのリモートを変える書き込みは commands-data-remote*.test.ts と commands-no-data-remote.test.ts、base の記録は ticket-base.test.ts

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import { withWrite } from "../git/write.js";
import { configFields, defaultConfig, flattenConfig } from "../model/config.js";
import { REMOVED_CONFIG_KEYS } from "../storage/removed-config-keys.js";
import { configSet, configShow, configUnset, type ConfigShowView } from "./config.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { retroPerspective } from "./retro.js";
import { validate } from "./setup.js";
import { workflowSet } from "./workflow.js";
import { writtenForm } from "../workflow/resolve.js";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";

afterEach(runCleanups);

describe("config", () => {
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
      key: "worktree.setup",
      value: "mise, run,2026",
    });
    expect(list.data.worktree.setup).toEqual(["mise", "run", "2026"]);
    const one = await runCommand(configSet, ctx, { key: "worktree.setup", value: "true" });
    expect(one.data.worktree.setup).toEqual(["true"]);
    const empty = await runCommand(configSet, ctx, { key: "worktree.setup", value: "" });
    expect(empty.data.worktree.setup).toEqual([]);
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

  it("verify.<名前>.reuse に使い回し方を書け、コマンドを書き直しても残る。commit は配列の形に戻し、ない名前・ない値・ない場所は拒む（t1636）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const verifyOf = () => ctx.store.teamConfig.verify;
    await runCommand(configSet, ctx, { key: "verify.full", value: "mise, run, verify:full" });
    await runCommand(configSet, ctx, { key: "verify.full.reuse", value: "tree" });
    expect(verifyOf()).toEqual({
      full: { command: ["mise", "run", "verify:full"], reuse: "tree" },
    });
    // 使い回し方を添えた形の項目は、値を読める鍵（verify.<名前>.command）で出す
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(shown.fields.filter((f) => f.key.startsWith("verify.")).map((f) => f.key)).toEqual([
      "verify.full.command",
    ]);
    // コマンドは verify.<名前> でも verify.<名前>.command でも書け、使い回し方は残る
    await runCommand(configSet, ctx, { key: "verify.full", value: "make, full" });
    expect(verifyOf()).toEqual({ full: { command: ["make", "full"], reuse: "tree" } });
    await runCommand(configSet, ctx, { key: "verify.full.command", value: ["make", "all"] });
    expect(verifyOf()).toEqual({ full: { command: ["make", "all"], reuse: "tree" } });
    await runCommand(configSet, ctx, { key: "verify.full.reuse", value: "never" });
    expect(verifyOf()).toEqual({ full: { command: ["make", "all"], reuse: "never" } });
    // commit にする・reuse を消すと、配列の形に戻る。Workflow が指していても、使い回し方は戻せる
    await runCommand(workflowSet, ctx, {
      definition: {
        ...writtenForm(ctx.store.requireWorkflow().resolved),
        verify: { publish: "full" },
      },
    });
    await runCommand(configUnset, ctx, { key: "verify.full.reuse" });
    expect(verifyOf()).toEqual({ full: ["make", "all"] });
    await runCommand(configSet, ctx, { key: "verify.full.reuse", value: "tree" });
    await runCommand(configSet, ctx, { key: "verify.full.reuse", value: "commit" });
    expect(verifyOf()).toEqual({ full: ["make", "all"] });
    for (const [key, value] of [
      ["verify.ghost.reuse", "tree"],
      ["verify.full.reuse", "always"],
      ["verify.full.other", "x"],
      ["verify.full.reuse.more", "tree"],
      ["verify.full.command", ""],
    ] as const)
      await expect(
        runCommand(configSet, ctx, { key, value }),
        `${key}=${value}`,
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // コマンドだけは消せない（名前ごと消す）
    await expect(
      runCommand(configUnset, ctx, { key: "verify.full.command" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(verifyOf()).toEqual({ full: ["make", "all"] });
  });

  it("verify.<名前> に検証のコマンドを引数の配列で書け、名前とコマンドの形・個人の設定を拒む。Workflow は config にある名前だけを指せ、指されている名前は消せない（t1668）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // カンマ区切りの語が引数の配列になる（シェルの 1 行としては持たない）。1 語だけのコマンドも配列
    const set = await runCommand(configSet, ctx, {
      key: "verify.fast",
      value: "mise, run, verify:fast",
    });
    expect(set.data.verify).toEqual({ fast: ["mise", "run", "verify:fast"] });
    await runCommand(configSet, ctx, { key: "verify.pre_review-2", value: "make" });
    expect(ctx.store.config.verify["pre_review-2"]).toEqual(["make"]);
    // 名前の形（大文字・空白）と空のコマンドは拒む。`.` は項目の区切りなので、名前には入らない（verify.a.b は a の下の b になって形が合わない）
    for (const [key, value] of [
      ["verify.Fast", "make"],
      ["verify.a b", "make"],
      ["verify.a.b", "make"],
      ["verify.empty", ""],
    ] as const)
      await expect(runCommand(configSet, ctx, { key, value }), key).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    // チーム専用：個人の設定には書けない
    await expect(
      runCommand(configSet, ctx, { key: "verify.fast", value: "make", local: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // 設定画面には、今ある名前の分だけ項目を足して出す（スキーマの葉の項目にはない）
    expect(configFields().some((field) => field.key.startsWith("verify"))).toBe(false);
    const shown = (await runCommand(configShow, ctx, { fields: true })).data as ConfigShowView;
    expect(shown.fields.filter((field) => field.key.startsWith("verify."))).toMatchObject([
      { key: "verify.fast", type: "list", scope: "team", clears_to_default: false },
      { key: "verify.pre_review-2", type: "list", scope: "team" },
    ]);

    // Workflow は config にない名前を指せない（場所を出して拒み、何も書かない）
    const current = writtenForm(ctx.store.requireWorkflow().resolved);
    await expect(
      runCommand(workflowSet, ctx, {
        definition: { ...current, verify: { ready: "fast", merge: "full" } },
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      detail: expect.stringContaining(
        "verify.merge: full is not a name under verify in config.yaml (the names there are fast, pre_review-2)",
      ),
    });
    expect(ctx.store.requireWorkflow().resolved.verify).toEqual({});
    // ある名前は指せる（1 つでも、複数でも）。変わった項目に verify が出る
    const written = await runCommand(workflowSet, ctx, {
      definition: { ...current, verify: { ready: "fast", merge: ["pre_review-2", "fast"] } },
    });
    expect(written.data.after.verify).toEqual({ ready: "fast", merge: ["pre_review-2", "fast"] });
    expect(written.data.changed).toContain("verify");

    // 指されている名前は消せない（verify ごと消すのも、verify ごと書き換えて落とすのも）
    for (const key of ["verify.fast", "verify"])
      await expect(runCommand(configUnset, ctx, { key }), key).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        detail: expect.stringContaining("verify.ready: fast, verify.merge: fast"),
      });
    await expect(
      runCommand(configSet, ctx, { key: "verify", value: { other: ["make"] } }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // 指されている名前のコマンドは書き換えられる
    await runCommand(configSet, ctx, { key: "verify.fast", value: "make, fast" });
    expect(ctx.store.config.verify["fast"]).toEqual(["make", "fast"]);
    // Workflow から外せば消せる
    await runCommand(workflowSet, ctx, { definition: current });
    expect((await runCommand(configUnset, ctx, { key: "verify.fast" })).data.verify).toEqual({
      "pre_review-2": ["make"],
    });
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
          // 検査の設定（t1668 でなくした）。前の版の config set は節の全体を書いたので、空の一覧も混ざる
          actions: {
            test: ["mise", "run", "verify:fast"],
            light_test: ["mise", "run", "verify:light"],
            light_paths: ["docs/**"],
            pre_review_test: ["mise", "run", "verify:related"],
          },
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
    // なくした項目が残っていても、config の全体は既定に戻らず、ほかの項目は書ける（検証の名前も足せる）
    expect(ctx.store.teamConfigError).toBeUndefined();
    expect(ctx.store.config.merge.method).toBe(merge.method);
    expect(
      (await runCommand(configSet, ctx, { key: "verify.fast", value: "mise, run, verify:fast" }))
        .data.verify,
    ).toEqual({ fast: ["mise", "run", "verify:fast"] });
    await runCommand(configUnset, ctx, { key: "verify.fast" });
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
});
