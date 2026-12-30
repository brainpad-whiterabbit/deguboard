// git.data_remote にデータのリポジトリの URL を書く（t1261）。dg は URL を手元のリモートの名前に結び、なければ足す。
// 比べ方と結び方の組み合わせは model/remote-url.test.ts が網羅し、ここは git を通す経路の代表を確かめる

import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addDataRemote, git, type Fixture } from "../../test/helpers/git-fixture.js";
import { fixture, runCleanups } from "../../test/helpers/commands-context.js";
import type { OperationError } from "../errors.js";
import { resolveDataRemote, resolveRepoPaths } from "../git/repo.js";
import { DATA_REMOTE_NAME } from "../model/remote-url.js";
import { resolveConfigDataRemote } from "../storage/remote-name.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { createLocalClient } from "./local.js";
import { configSet } from "./config.js";
import { init } from "./setup.js";
import { sync } from "./sync.js";
import { ticketCreate, ticketList } from "./ticket.js";
import { uninstall } from "./uninstall.js";

afterEach(runCleanups);

const actor = { kind: "human" as const, user: "eiki" };

/** bare リモートのブランチの先端。なければ undefined */
async function tipOf(bare: string, branch: string): Promise<string | undefined> {
  const r = await git(bare, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]);
  return r.stdout.trim() || undefined;
}

const headOf = async (ctx: CommandContext) =>
  (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();

const urlOf = async (cwd: string, name: string) =>
  (await git(cwd, ["remote", "get-url", name])).stdout.trim();

const remotesOf = async (cwd: string) => (await git(cwd, ["remote"])).stdout.trim().split("\n");

/** clone A がデータのリモート data（名前）で init し、チケットを 1 件起票した形。clone B はまだ init していない */
async function boardByName(): Promise<{ f: Fixture; dataDir: string; a: CommandContext }> {
  const f = await fixture();
  const dataDir = await addDataRemote(f, [f.cloneA]);
  const first = await openContext({ cwd: f.cloneA, initialize: { dataRemote: "data" }, actor });
  await runCommand(init, first, { data_remote: "data" });
  const a = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, a, { title: "A" });
  return { f, dataDir, a };
}

/** チームの git.data_remote を URL にする（今の置き場所へ push する）。次の文脈を返す */
async function setTeamUrl(ctx: CommandContext, url: string): Promise<CommandContext> {
  const changed = await runCommand(configSet, ctx, { key: "git.data_remote", value: url });
  expect(changed.write).toMatchObject({ committed: true, pushed: true });
  return openContext({ cwd: ctx.repo.topLevel, actor });
}

describe("git.data_remote に URL を書く", () => {
  it("チームの値が URL なら、同じ URL の手元のリモートの名前で fetch・push し、リモートを足さない", async () => {
    const { f, dataDir, a } = await boardByName();
    const a2 = await setTeamUrl(a, dataDir);
    expect(a2.store.teamConfig.git.data_remote).toBe(dataDir);
    expect(a2.repo).toMatchObject({ codeRemote: "origin", dataRemote: "data" });
    expect(await remotesOf(f.cloneA)).toEqual(["data", "origin"]);
    const created = await runCommand(ticketCreate, a2, { title: "B" });
    expect(created.write).toMatchObject({ pushed: true });
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(a2));
    const synced = await runCommand(sync, a2, {});
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, remote: "data" });
    expect(synced.warnings.filter((w) => w.includes("data remote"))).toEqual([]);
  });

  it("個人の値の URL は、ホストとパスが同じリモート（scp 形式と https の違いは同じとみなす）に結ぶ（ストアを開かない経路も同じ）", async () => {
    const { f, a } = await boardByName();
    await git(f.cloneA, ["remote", "add", "mirror", "git@example.com:acme/kanban.git"]);
    await runCommand(configSet, a, {
      key: "git.data_remote",
      value: "https://example.com/acme/kanban",
      local: true,
    });
    const ctx = await openContext({ cwd: f.cloneA, actor });
    expect(ctx.repo.dataRemote).toBe("mirror");
    expect(await resolveConfigDataRemote(await resolveRepoPaths(f.cloneA))).toMatchObject({
      dataRemote: "mirror",
    });
    expect(await remotesOf(f.cloneA)).toEqual(["data", "mirror", "origin"]);
  });

  it("URL に当たるリモートが手元になければ deguboard-data で足して続ける（init の後のクローンと、ストアを開かない経路）", async () => {
    const { f, dataDir, a } = await boardByName();
    await setTeamUrl(a, dataDir);
    // clone B は URL を渡して init する：足したリモートがチームの URL に結ばれるので、個人の設定に名前を書かない
    const first = await openContext({ cwd: f.cloneB, initialize: { dataRemote: dataDir }, actor });
    await runCommand(init, first, { data_remote: dataDir });
    const b = await openContext({ cwd: f.cloneB, actor });
    expect(b.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    expect(b.store.localConfig).toEqual({});
    // リモートを外しても、次のコマンドが足し直して送る（人が git remote add をしなくてよい）
    await git(f.cloneB, ["remote", "remove", DATA_REMOTE_NAME]);
    const again = await openContext({ cwd: f.cloneB, actor });
    expect(again.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    expect(await urlOf(f.cloneB, DATA_REMOTE_NAME)).toBe(dataDir);
    const created = await runCommand(ticketCreate, again, { title: "B" });
    expect(created.write).toMatchObject({ pushed: true });
    expect(created.warnings.filter((w) => w.includes("data remote"))).toEqual([]);
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(again));
    // ストアを開かない経路（Stop のフック）も同じ結び方で足す
    await git(f.cloneB, ["remote", "remove", DATA_REMOTE_NAME]);
    expect(await resolveConfigDataRemote(await resolveRepoPaths(f.cloneB))).toMatchObject({
      dataRemote: DATA_REMOTE_NAME,
    });
    expect(await urlOf(f.cloneB, DATA_REMOTE_NAME)).toBe(dataDir);
  });

  it("deguboard-data が人の足した別の URL のリモートなら、足さずに止めて別の名前で足す方法を案内し、足せば続く", async () => {
    const { f, dataDir, a } = await boardByName();
    await setTeamUrl(a, dataDir);
    // 人が deguboard-data の名前で別のリポジトリを足してあり、データのリポジトリを指すリモートはない
    const other = path.join(f.root, "other.git");
    await git(f.root, ["init", "--quiet", "--bare", other]);
    await git(f.cloneA, ["remote", "remove", "data"]);
    await git(f.cloneA, ["remote", "add", DATA_REMOTE_NAME, other]);

    const ctx = await openContext({ cwd: f.cloneA, actor });
    expect(ctx.repo.dataRemote).toBeNull();
    expect(await urlOf(f.cloneA, DATA_REMOTE_NAME)).toBe(other);
    expect(await remotesOf(f.cloneA)).toEqual([DATA_REMOTE_NAME, "origin"]);
    const guide = expect.stringContaining(`git remote add <name> ${dataDir}`);
    const listed = await runCommand(ticketList, ctx, {});
    expect(listed.warnings).toEqual([guide]);
    const head = await headOf(ctx);
    await expect(runCommand(sync, ctx, {})).rejects.toMatchObject({
      code: "DATA_REMOTE_MISSING",
      message: guide,
    });
    await expect(runCommand(ticketCreate, ctx, { title: "B" })).rejects.toMatchObject({
      code: "DATA_REMOTE_MISSING",
    });
    expect(await headOf(ctx)).toBe(head);
    expect(await tipOf(other, "deguboard")).toBeUndefined();
    // 何も変えずに調べる uninstall の計画も、リモートを足さない
    await uninstall({ cwd: f.cloneA, env: {}, actor: "human", dryRun: true });
    expect(await remotesOf(f.cloneA)).toEqual([DATA_REMOTE_NAME, "origin"]);

    // 案内どおり別の名前で足せば、その名前に結んで送る
    await git(f.cloneA, ["remote", "add", "kanban", dataDir]);
    const back = await openContext({ cwd: f.cloneA, actor });
    expect(back.repo.dataRemote).toBe("kanban");
    const created = await runCommand(ticketCreate, back, { title: "B" });
    expect(created.write).toMatchObject({ pushed: true });
    expect(created.warnings.filter((w) => w.includes("git remote add"))).toEqual([]);
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(back));
  });

  it("チームの URL を変えたら、前の URL で dg が足したリモートを残し、新しい URL のリモートを次の名前で足す", async () => {
    const { f, dataDir, a } = await boardByName();
    await setTeamUrl(a, dataDir);
    const first = await openContext({ cwd: f.cloneB, initialize: { dataRemote: dataDir }, actor });
    await runCommand(init, first, { data_remote: dataDir });
    const b = await openContext({ cwd: f.cloneB, actor });
    expect(b.repo.dataRemote).toBe(DATA_REMOTE_NAME);

    // B がデータを新しいリポジトリへ移す：config の変更は今の（前の）リモートへ push される
    const newDir = path.join(f.root, "data2.git");
    await git(f.root, ["init", "--quiet", "--bare", newDir]);
    const moved = await setTeamUrl(b, newDir);
    const next = `${DATA_REMOTE_NAME}-2`;
    expect(moved.repo.dataRemote).toBe(next);
    expect(await urlOf(f.cloneB, DATA_REMOTE_NAME)).toBe(dataDir);
    expect(await urlOf(f.cloneB, next)).toBe(newDir);
    // 続く sync は、手元のデータを新しいリモートへ送る（前のリモートは進まない）
    const oldTip = await tipOf(dataDir, "deguboard");
    expect((await runCommand(sync, moved, {})).data).toMatchObject({ pushed: true });
    expect(await tipOf(newDir, "deguboard")).toBe(await headOf(moved));
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);
    // 開き直しても足し直さない
    const again = await openContext({ cwd: f.cloneB, actor });
    expect(again.repo.dataRemote).toBe(next);
    expect(await remotesOf(f.cloneB)).toEqual([DATA_REMOTE_NAME, next, "origin"]);
  });

  // 判定の組み合わせは commands/data-remote-none.test.ts が網羅し、ここはチームの値が URL のときに名前へ結んで追跡 ref を見る経路（t1270）
  it("チームの値が URL でデータのブランチが push 済みなら、個人の値で手元だけにしていても、チームの値を none にする config set を拒む", async () => {
    const { f, dataDir, a } = await boardByName();
    const a2 = await setTeamUrl(a, dataDir);
    // 個人の値を none にして、このクローンのデータのリモートをなくす：拒む根拠は、チームの URL を結んだリモート data の追跡 ref だけになる
    await runCommand(configSet, a2, { key: "git.data_remote", value: "none", local: true });
    const ctx = await openContext({ cwd: f.cloneA, actor });
    expect(ctx.repo.dataRemote).toBeNull();
    const tip = await tipOf(dataDir, "deguboard");
    const head = await headOf(ctx);
    await expect(
      runCommand(configSet, ctx, { key: "git.data_remote", value: "none" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("data/deguboard"),
    });
    expect(await headOf(ctx)).toBe(head);
    expect(ctx.store.teamConfig.git.data_remote).toBe(dataDir);
    expect(await tipOf(dataDir, "deguboard")).toBe(tip);
  });

  // 同時に動いた別の dg との取り合い（t1264）。失敗する順序の組み合わせは git/repo.test.ts が git なしで網羅し、ここは git を通す代表
  it("git config の lock で足せない間は理由を出して止まり、印のないまま残った dg のリモートは次に読んだときに印を付ける", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, []);
    const paths = await resolveRepoPaths(f.cloneB);
    const markOf = async () =>
      (
        await git(f.cloneB, [
          "config",
          "--default",
          "",
          "--get",
          `remote.${DATA_REMOTE_NAME}.addedByDeguboard`,
        ])
      ).stdout.trim();
    // 別の git が config の lock を持ったまま：足せず、当たるリモートもないので止まる
    const lock = path.join(paths.commonDir, "config.lock");
    await writeFile(lock, "");
    await expect(resolveDataRemote(paths, dataDir)).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: expect.stringContaining(`git remote add ${DATA_REMOTE_NAME} failed`),
      detail: expect.stringContaining("config"),
    });
    await rm(lock);
    expect(await remotesOf(f.cloneB)).toEqual(["origin"]);
    // 足した dg が印を書けなかった形（リモートだけがある）：使って続け、印を付ける
    await git(f.cloneB, ["remote", "add", DATA_REMOTE_NAME, dataDir]);
    expect(await markOf()).toBe("");
    expect(await resolveDataRemote(paths, dataDir)).toBe(DATA_REMOTE_NAME);
    expect(await markOf()).toBe("true");
    // lock で印を書けなくても、当たるリモートがあれば止まらない
    await git(f.cloneB, ["config", "--unset", `remote.${DATA_REMOTE_NAME}.addedByDeguboard`]);
    await writeFile(lock, "");
    expect(await resolveDataRemote(paths, dataDir)).toBe(DATA_REMOTE_NAME);
    await rm(lock);
    expect(await markOf()).toBe("");
    // URL を変えた後は、印の付いた前のリモートを残して次の名前で足す
    expect(await resolveDataRemote(paths, dataDir)).toBe(DATA_REMOTE_NAME);
    const newDir = path.join(f.root, "data2.git");
    await git(f.root, ["init", "--quiet", "--bare", newDir]);
    expect(await resolveDataRemote(paths, newDir)).toBe(`${DATA_REMOTE_NAME}-2`);
    expect(await urlOf(f.cloneB, DATA_REMOTE_NAME)).toBe(dataDir);
  });

  it("新しいボードを --data-remote の URL で作ると、チームの git.data_remote に URL を書き、個人の設定には書かない（t1262）", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, []);
    const first = await openContext({ cwd: f.cloneA, initialize: { dataRemote: dataDir }, actor });
    await runCommand(init, first, { data_remote: dataDir });
    const a = await openContext({ cwd: f.cloneA, actor });
    expect(a.store.teamConfig.git.data_remote).toBe(dataDir);
    expect(a.store.localConfig).toEqual({});
    expect(a.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(a));
    // 別の名前のリモートで同じリポジトリを持つクローンは、チームの URL をそのリモートに結ぶ（足さない）
    await git(f.cloneB, ["remote", "add", "kanban", dataDir]);
    const second = await openContext({
      cwd: f.cloneB,
      initialize: { dataRemote: "kanban" },
      actor,
    });
    await runCommand(init, second, { data_remote: "kanban" });
    const b = await openContext({ cwd: f.cloneB, actor });
    expect(b.repo.dataRemote).toBe("kanban");
    expect(b.store.localConfig).toEqual({});
    expect(await remotesOf(f.cloneB)).toEqual(["kanban", "origin"]);
  });

  it("新しいボードを --data-remote の名前で作ると、チームの git.data_remote に名前を書く（t1262）", async () => {
    const f = await fixture();
    await addDataRemote(f, [f.cloneA]);
    const first = await openContext({ cwd: f.cloneA, initialize: { dataRemote: "data" }, actor });
    await runCommand(init, first, { data_remote: "data" });
    const a = await openContext({ cwd: f.cloneA, actor });
    expect(a.store.teamConfig.git.data_remote).toBe("data");
    expect(a.store.localConfig).toEqual({});
  });

  it("認証情報を含む URL で新しいボードを作ると、手元のリモートは渡した URL で足し、チームの設定には認証情報を落とした URL を書く（t1262）", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, []);
    // 認証情報は仮の値。https の URL を手元の bare リポジトリに読み替えて、ネットワークなしで fetch・push を通す
    const given = "https://user:PLACEHOLDER-TOKEN@example.com/acme/kanban.git";
    await git(f.cloneA, ["config", `url.${dataDir}.insteadOf`, given]);
    const first = await openContext({ cwd: f.cloneA, initialize: { dataRemote: given }, actor });
    await runCommand(init, first, { data_remote: given });
    const a = await openContext({ cwd: f.cloneA, actor });
    // get-url は insteadOf を展開するので、git config に書いた値を見る
    const added = await git(f.cloneA, ["config", "--get", `remote.${DATA_REMOTE_NAME}.url`]);
    expect(added.stdout.trim()).toBe(given);
    expect(a.store.teamConfig.git.data_remote).toBe("https://example.com/acme/kanban.git");
    expect(a.store.localConfig).toEqual({});
    expect(a.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    // push したチームの config にも認証情報がない
    const shown = await git(dataDir, ["show", "deguboard:config.yaml"]);
    expect(shown.stdout).not.toContain("PLACEHOLDER-TOKEN");
    expect(shown.stdout).toContain("https://example.com/acme/kanban.git");
  });

  it("認証情報を含む URL は、config set（チームと個人）と画面の保存（プロセス内の CommandClient）で拒み、文に認証情報を出さない", async () => {
    const { f, a } = await boardByName();
    const secret = "s3cr3t-token";
    const value = `https://user:${secret}@example.com/acme/kanban.git`;
    for (const local of [false, true]) {
      const error = (await runCommand(configSet, a, {
        key: "git.data_remote",
        value,
        local,
      }).catch((e: unknown) => e)) as OperationError;
      expect(error).toMatchObject({ code: "VALIDATION_FAILED" });
      // 次の手には認証情報を落とした URL を出す
      expect(error.detail).toContain("https://example.com/acme/kanban.git");
      expect(`${error.message} ${error.detail}`).not.toContain(secret);
    }
    // トークンを利用者名の位置に書く URL と、ssh のパスワードも拒む
    for (const other of [`https://${secret}@example.com/acme/kanban`, `ssh://git:${secret}@h/a/b`])
      await expect(
        runCommand(configSet, a, { key: "git.data_remote", value: other }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const client = createLocalClient({ cwd: f.cloneA, user: "eiki" });
    await expect(client.run("config.set", { key: "git.data_remote", value })).rejects.toMatchObject(
      { code: "VALIDATION_FAILED" },
    );
    await expect(
      client.run("config.set", { key: "git.data_remote", value, local: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const after = await openContext({ cwd: f.cloneA, actor });
    expect(after.store.teamConfig.git.data_remote).toBe("data");
    expect(after.store.localConfig).toEqual({});
    // 利用者名だけの ssh の URL は認証情報ではないので書ける
    await runCommand(configSet, a, {
      key: "git.data_remote",
      value: "ssh://git@example.com/acme/kanban.git",
      local: true,
    });
  });
});
