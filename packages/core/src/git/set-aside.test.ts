// 結合：コミットしていない変更を退けて取り込む間の割り込みと失敗（SY-10。set-aside.ts と sync.ts の integrate）。
// dg は退けた変更を共有の stash の一覧（リポジトリの全部の worktree で 1 つ）に置かず、自分の ref と印に残す。確かめること：
//   - 取り込みの間に人がコードの作業で stash を積んでも外しても、結果は変わらず、人の stash も変わらない
//   - fetch の間に dg の外で積まれたコミットを、退けるときに外さない
//   - 退けた変更を戻せなかったとき・退けた後に dg が落ちたとき、手元の変更は失われず、次の書き込みは黙って通らない
//     （自分で戻すか、戻せなければ書かずに止める）。自分で戻した後、その間の人の変更は外の変更として見つける
//   - 追跡していないファイルと同じパスを相手が足していて rebase が始まらないとき、成功にしない
//   - まだ送っていないコミットに競合の印が残っているとき、それを見つける
// 文が示すコマンドを文から取り出して動かす確かめは packages/cli/src/sync-uncommitted-conflict.test.ts。
// 判定の組み合わせは unresolved-judge.test.ts

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFixture,
  git,
  openRepo,
  revOf,
  type Fixture,
  type OpenedRepo,
} from "../../test/helpers/git-fixture.js";
import { baselineAfterPutBack, checkOutside, recordBaseline } from "./outside.js";
import { runGit } from "./run.js";
import { SET_ASIDE_REF, setAside, setAsidePending } from "./set-aside.js";
import { fetchData, integrate, markedInUnpushed, push } from "./sync.js";
import { withWriteLock } from "./write.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const MINE = "a: 3\n";

/**
 * x.yaml と y.yaml を両方の clone に行き渡らせ、相手が theirs のファイルを変えて送り、自分は x.yaml をコミットせずに変える。
 * theirs が x.yaml なら、戻すときにぶつかる。人がコードの作業で積んだ stash を 1 つ置く
 */
async function pendingOnX(theirs: "x.yaml" | "y.yaml") {
  const f: Fixture = await createFixture();
  cleanups.push(f.cleanup);
  const a = await openRepo(f.cloneA);
  const data = a.repo.dataDir;
  await writeFile(path.join(data, "x.yaml"), "a: 1\n");
  await writeFile(path.join(data, "y.yaml"), "b: 1\n");
  await git(data, ["add", "-A"]);
  await git(data, ["commit", "-qm", "a1"]);
  await push(a.repo);
  const b = await openRepo(f.cloneB);
  await writeFile(path.join(b.repo.dataDir, theirs), "a: 2\n");
  await git(b.repo.dataDir, ["commit", "-qam", "b1"]);
  await push(b.repo);
  await writeFile(path.join(data, "x.yaml"), MINE);
  await humanStash(f, "人の作業 1");
  // dg がロックを放す前に記録する、外の変更の基準（まとめ待ちの x.yaml を含む）
  await recordBaseline(a.repo);
  expect((await fetchData(a.repo)).ok).toBe(true);
  return { f, a, data, head: await revOf(data) };
}

/** 人がコードの worktree で、作業の途中を stash に積む */
async function humanStash(f: Fixture, message: string) {
  await writeFile(path.join(f.cloneA, "wip.txt"), `${message}\n`);
  await git(f.cloneA, ["add", "wip.txt"]);
  await git(f.cloneA, ["stash", "push", "-q", "-m", message]);
}

/** stash の一覧（人が付けた題。git が前に付ける「On <ブランチ>: 」は除く） */
const stashes = async (dir: string) =>
  (await git(dir, ["stash", "list", "--format=%s"])).stdout
    .split("\n")
    .filter(Boolean)
    .map((subject) => subject.replace(/^On [^:]+: /, ""));
const status = async (dir: string) => (await git(dir, ["status", "--porcelain"])).stdout;
const read = (dir: string, file: string) => readFile(path.join(dir, file), "utf8");
const refKept = async (a: OpenedRepo) =>
  (
    await runGit(a.repo.dataDir, ["rev-parse", "--verify", "--quiet", SET_ASIDE_REF], {
      allowFailure: true,
    })
  ).code === 0;

/** 退けた変更の印も ref も残っていない */
async function expectNothingSetAside(a: OpenedRepo) {
  expect(await setAsidePending(a.repo)).toBe(false);
  expect(await refKept(a)).toBe(false);
}

describe("取り込みの間に、人がコードの作業で stash を積む・外す", () => {
  const interrupts = {
    積む: { run: (f: Fixture) => humanStash(f, "人の作業 2"), left: ["人の作業 2", "人の作業 1"] },
    外す: {
      run: async (f: Fixture) => void (await git(f.cloneA, ["stash", "drop", "-q"])),
      left: [] as string[],
    },
  };
  const cases = (["y.yaml", "x.yaml"] as const).flatMap((theirs) =>
    (["afterSetAside", "afterRebase"] as const).flatMap((at) =>
      (["積む", "外す"] as const).map((what) => [theirs, at, what] as const),
    ),
  );

  it.each(cases)(
    "相手の変更 %s、割り込み %s で %s：結果も手元の変更も変わらず、人の stash は人が残したとおり",
    async (theirs, at, what) => {
      const { f, a, data, head } = await pendingOnX(theirs);
      const result = await integrate(a.repo, {
        setAside: true,
        hooks: { [at]: () => interrupts[what].run(f) },
      });
      if (theirs === "x.yaml") {
        // ぶつかる：取り込む前に戻して、競合として返す
        expect(result).toEqual({ ok: false, conflicts: ["x.yaml"], uncommitted: true });
        expect(await revOf(data)).toBe(head);
      } else {
        expect(result).toMatchObject({ ok: true, changed: true });
        expect(await read(data, "y.yaml")).toBe("a: 2\n");
      }
      // 手元の変更は作業ツリーにあり、人の作業（wip.txt）はデータの作業ツリーに入っていない
      expect(await read(data, "x.yaml")).toBe(MINE);
      expect(await status(data)).toBe(" M x.yaml\n");
      expect(await stashes(data)).toEqual(interrupts[what].left);
      await expectNothingSetAside(a);
    },
  );

  it("入口で HEAD を読んだ後（fetch の間）に dg の外で積まれたコミットを、退けるときに外さない（古い HEAD に戻さない）", async () => {
    const { a, data, head } = await pendingOnX("y.yaml");
    // 人が別のファイルを直接コミットする。x.yaml の変更はコミットせずに残る
    await writeFile(path.join(data, "z.yaml"), "c: 1\n");
    await git(data, ["add", "z.yaml"]);
    await git(data, ["commit", "-qm", "外のコミット"]);
    // 呼び出し側（dg sync）は、fetch の前に読んだ HEAD を渡す
    const result = await integrate(a.repo, { setAside: true, known: { related: true, head } });
    expect(result).toMatchObject({ ok: true, changed: true });
    // 外のコミットは、取り込んだ相手のコミットの上に残っている
    expect((await git(data, ["log", "--format=%s", "origin/deguboard..HEAD"])).stdout).toBe(
      "外のコミット\n",
    );
    expect(await read(data, "z.yaml")).toBe("c: 1\n");
    expect(await read(data, "y.yaml")).toBe("a: 2\n");
    expect(await read(data, "x.yaml")).toBe(MINE);
    expect(await status(data)).toBe(" M x.yaml\n");
    await expectNothingSetAside(a);
  });

  it("ステージした変更は、取り込みの後もステージしたまま戻る", async () => {
    const { a, data } = await pendingOnX("y.yaml");
    await git(data, ["add", "x.yaml"]);
    expect(await integrate(a.repo, { setAside: true })).toMatchObject({ ok: true, changed: true });
    expect(await status(data)).toBe("M  x.yaml\n");
    expect(await stashes(data)).toEqual(["人の作業 1"]);
  });
});

describe("退けた変更を戻せなかったとき", () => {
  /**
   * ステージした新しいファイル（new.yaml）を退けた後、同じパスに追跡していないファイルができる（rebase の後の割り込み）。
   * git は追跡していないファイルを上書きしないので、取り込んだ後にも、取り込む前に戻した後にも、退けた変更を当てられない
   */
  async function blocked() {
    const s = await pendingOnX("y.yaml");
    await writeFile(path.join(s.data, "new.yaml"), "n: 1\n");
    await git(s.data, ["add", "new.yaml"]);
    await recordBaseline(s.a.repo);
    const failed = await integrate(s.a.repo, {
      setAside: true,
      hooks: { afterRebase: () => writeFile(path.join(s.data, "new.yaml"), "じゃま\n") },
    }).catch((e: unknown) => e);
    return { ...s, failed };
  }

  it("専用の失敗を投げ、退けた変更を dg の ref に残す（stash の一覧には置かず、stash を捨てる案内もしない）。次の書き込みは書かずに同じ失敗で止まる", async () => {
    const { a, data, head, failed } = await blocked();
    expect(failed).toMatchObject({
      code: "SYNC_CONFLICT",
      message: expect.stringContaining("dg puts the set-aside changes back by itself"),
      detail: expect.stringContaining("new.yaml"),
    });
    expect((failed as Error).message).not.toMatch(/drop/);
    // 取り込む前の HEAD に戻っている。退けた変更は作業ツリーにないが、印と ref が指している
    expect(await revOf(data)).toBe(head);
    expect(await setAsidePending(a.repo)).toBe(true);
    const kept = await revOf(data, SET_ASIDE_REF);
    expect((await git(data, ["show", `${kept}:x.yaml`])).stdout).toBe(MINE);
    expect((await git(data, ["show", `${kept}:new.yaml`])).stdout).toBe("n: 1\n");
    expect(await stashes(data)).toEqual(["人の作業 1"]);

    // 次の書き込み：黙って通らない（fn を呼ばない）。何度でも同じ
    for (const _ of [1, 2]) {
      let entered = false;
      await expect(
        withWriteLock(a.repo, async () => {
          entered = true;
        }),
      ).rejects.toMatchObject({
        code: "SYNC_CONFLICT",
        message: expect.stringContaining("dg puts the set-aside changes back by itself"),
      });
      expect(entered).toBe(false);
      expect(await setAsidePending(a.repo)).toBe(true);
    }
  });

  it("じゃまがなくなれば、次の書き込みの入口が自分で戻し、dg の外の変更とも報告しない", async () => {
    const { a, data, head } = await blocked();
    await rm(path.join(data, "new.yaml"));
    let entered = false;
    await withWriteLock(a.repo, async (entry) => {
      entered = true;
      entry.untouched = true;
    });
    expect(entered).toBe(true);
    expect(await revOf(data)).toBe(head);
    expect(await read(data, "x.yaml")).toBe(MINE);
    expect(await status(data)).toBe("A  new.yaml\n M x.yaml\n");
    await expectNothingSetAside(a);
    expect(await checkOutside(a.repo)).toEqual({ kind: "clean", initial: false });
    expect(await stashes(data)).toEqual(["人の作業 1"]);
  });

  it("人が別のやり方で片付けて dg の ref を消したら、次の書き込みは印を消して進む", async () => {
    const { a, data } = await blocked();
    await git(data, ["update-ref", "-d", SET_ASIDE_REF]);
    await expect(withWriteLock(a.repo, async () => "wrote")).rejects.toMatchObject({
      // 退けた変更（基準にあるまとめ待ち）が作業ツリーにないので、外の変更として止まる（黙っては通らない）
      code: "OUTSIDE_CHANGES",
    });
    expect(await setAsidePending(a.repo)).toBe(false);
  });
});

describe("変更を退けた後、戻す前に dg が落ちたとき", () => {
  it("rebase の前に落ちた：次の書き込みの入口が作業ツリーに戻し、外の変更とも報告しない", async () => {
    const { a, data, head } = await pendingOnX("x.yaml");
    // 落ちた dg と同じ所まで進める：退けて、印と ref を残したまま
    expect(await setAside(a.repo)).toMatchObject({ head });
    expect(await status(data)).toBe("");
    expect(await setAsidePending(a.repo)).toBe(true);

    await withWriteLock(a.repo, async (entry) => {
      entry.untouched = true;
    });
    expect(await read(data, "x.yaml")).toBe(MINE);
    expect(await status(data)).toBe(" M x.yaml\n");
    await expectNothingSetAside(a);
    expect(await checkOutside(a.repo)).toEqual({ kind: "clean", initial: false });
    expect(await stashes(data)).toEqual(["人の作業 1"]);
  });

  it("rebase の後に落ちた（取り込んだ変更とぶつかる）：次の書き込みは、両側の中身を競合として作業ツリーに戻し、書かずに止まる", async () => {
    const { a, data } = await pendingOnX("x.yaml");
    await setAside(a.repo);
    await git(data, ["rebase", "-q", "origin/deguboard"]);
    const rebased = await revOf(data);

    let entered = false;
    await expect(
      withWriteLock(a.repo, async () => {
        entered = true;
      }),
    ).rejects.toMatchObject({
      code: "SYNC_CONFLICT",
      message: expect.stringContaining("x.yaml"),
    });
    expect(entered).toBe(false);
    expect(await revOf(data)).toBe(rebased);
    expect(await status(data)).toBe("UU x.yaml\n");
    // 手元の中身も相手の中身も、競合の印の間に残っている
    const text = await read(data, "x.yaml");
    expect(text).toContain("a: 3\n");
    expect(text).toContain("a: 2\n");
    expect(await stashes(data)).toEqual(["人の作業 1"]);
  });

  it("rebase の後に落ちた（ぶつからない）：次の書き込みが自分で戻す。その間に人が足したファイルとコミットは基準に入れず、dg の外の変更として見つける", async () => {
    const { a, data } = await pendingOnX("y.yaml");
    await setAside(a.repo);
    await git(data, ["rebase", "-q", "origin/deguboard"]);
    // 落ちた後に、人が新しいファイルを置き、別のファイルを直接コミットする
    await writeFile(path.join(data, "extra.yaml"), "e: 1\n");
    await writeFile(path.join(data, "z.yaml"), "c: 1\n");
    await git(data, ["add", "z.yaml"]);
    await git(data, ["commit", "-qm", "外のコミット"]);

    const stopped = await withWriteLock(a.repo, async () => undefined).catch((e: unknown) => e);
    expect(stopped).toMatchObject({ code: "OUTSIDE_CHANGES" });
    const detail = (stopped as { detail: string }).detail;
    expect(detail).toContain("Uncommitted changes: extra.yaml.");
    expect(detail).toContain('"外のコミット": z.yaml');
    // 退けた変更は戻っていて、外の変更には数えない
    expect(await read(data, "x.yaml")).toBe(MINE);
    expect(await status(data)).toBe(" M x.yaml\n?? extra.yaml\n");
    await expectNothingSetAside(a);
  });

  it("追跡しているファイルに別の変更があるところには戻さず、書かずに止まる（変更は dg の ref に残る）", async () => {
    const { a, data } = await pendingOnX("y.yaml");
    await setAside(a.repo);
    await writeFile(path.join(data, "y.yaml"), "b: 9\n");
    await expect(withWriteLock(a.repo, async () => undefined)).rejects.toMatchObject({
      code: "SYNC_CONFLICT",
      detail: "The deguboard worktree has other uncommitted changes",
    });
    expect(await read(data, "y.yaml")).toBe("b: 9\n");
    expect(await setAsidePending(a.repo)).toBe(true);
    expect((await git(data, ["show", `${SET_ASIDE_REF}:x.yaml`])).stdout).toBe(MINE);
  });
});

describe("baselineAfterPutBack（入口が自分で戻した後の、外の変更の基準）", () => {
  const baseline = { head: "h0", dirty: { "x.yaml": "x0", "gone.yaml": "g0", "new.txt": "n0" } };

  it("戻した変更のファイルだけを今の中身にし、ほかのファイルは前の基準のままにする（人の変更を基準に入れない）", () => {
    expect(
      baselineAfterPutBack({
        baseline,
        files: ["x.yaml", "gone.yaml"],
        // x.yaml は取り込んだ変更と統合されて中身が変わり、gone.yaml は相手も同じ変更をしていて変更がなくなった。
        // new.txt は人が書き換え、other.yaml は人が足した
        now: { "x.yaml": "x1", "new.txt": "n1", "other.yaml": "o1" },
        rebasedOnto: undefined,
      }),
    ).toEqual({ head: "h0", dirty: { "x.yaml": "x1", "new.txt": "n0" } });
  });

  it("落ちた dg の rebase が手元のコミットを積み直していたときだけ、HEAD を追跡 ref の先端に進める", () => {
    expect(
      baselineAfterPutBack({ baseline, files: [], now: {}, rebasedOnto: "tip" }),
    ).toMatchObject({ head: "tip" });
  });
});

describe("追跡していないファイルと同じパスを、相手が足しているとき", () => {
  it("取り込みは成功とせず、重なったファイルを競合として返す。どちらの中身も残る", async () => {
    const f = await createFixture();
    cleanups.push(f.cleanup);
    const a = await openRepo(f.cloneA);
    const data = a.repo.dataDir;
    await writeFile(path.join(data, "x.yaml"), "a: 1\n");
    await git(data, ["add", "-A"]);
    await git(data, ["commit", "-qm", "a1"]);
    await push(a.repo);
    const b = await openRepo(f.cloneB);
    await writeFile(path.join(b.repo.dataDir, "labels.yaml"), "ui: {}\n");
    await git(b.repo.dataDir, ["add", "-A"]);
    await git(b.repo.dataDir, ["commit", "-qm", "b1"]);
    await push(b.repo);
    // 自分も、コミットせずに同じファイルを初めて作る（追跡していない）。追跡しているファイルの変更もある
    await writeFile(path.join(data, "labels.yaml"), "api: {}\n");
    await writeFile(path.join(data, "x.yaml"), MINE);
    const head = await revOf(data);
    await fetchData(a.repo);

    expect(await integrate(a.repo, { setAside: true })).toEqual({
      ok: false,
      conflicts: ["labels.yaml"],
      uncommitted: true,
      untracked: true,
    });
    expect(await revOf(data)).toBe(head);
    expect(await read(data, "labels.yaml")).toBe("api: {}\n");
    expect(await read(data, "x.yaml")).toBe(MINE);
    expect(await status(data)).toBe(" M x.yaml\n?? labels.yaml\n");
    expect((await git(data, ["show", "origin/deguboard:labels.yaml"])).stdout).toBe("ui: {}\n");
    await expectNothingSetAside(a);
  });
});

describe("まだ送っていないコミットの競合の印", () => {
  const marked = "<<<<<<< Updated upstream\na: 2\n=======\na: 3\n>>>>>>> Stashed changes\n";

  it("まだ送っていないコミットが変えたファイルの、今の中身に印が残るものだけを返す（送ったものと、後のコミットで直したものは返さない）", async () => {
    const f = await createFixture();
    cleanups.push(f.cleanup);
    const a = await openRepo(f.cloneA);
    const data = a.repo.dataDir;
    const commit = async (files: Record<string, string>, message: string) => {
      for (const [file, text] of Object.entries(files))
        await writeFile(path.join(data, file), text);
      await git(data, ["add", "-A"]);
      await git(data, ["commit", "-qm", message]);
    };
    // 送ったコミットの印は見ない（ここで読むのは、これから送る分だけ）
    await commit({ "pushed.yaml": marked, "x.yaml": "a: 1\n" }, "a1");
    await push(a.repo);
    await fetchData(a.repo);
    expect(await markedInUnpushed(a.repo)).toEqual([]);

    await commit({ "x.yaml": marked, "config.yaml": marked, "fine.yaml": "ok: 1\n" }, "a2");
    // チケットの本文に書いた印は、競合とみなさない（unresolved-judge.ts の hasConflictMarkers）
    await commit({ "t1.md": `---\nid: t1\n---\n\n${marked}` }, "a3");
    expect(await markedInUnpushed(a.repo)).toEqual(["config.yaml", "x.yaml"]);

    await commit({ "x.yaml": MINE }, "a4");
    expect(await markedInUnpushed(a.repo)).toEqual(["config.yaml"]);
    await commit({ "config.yaml": "commit:\n  mode: manual\n" }, "a5");
    expect(await markedInUnpushed(a.repo)).toEqual([]);
  });
});
