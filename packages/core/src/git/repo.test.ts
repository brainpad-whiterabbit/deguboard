import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { DATA_REMOTE_NAME, displayRemoteUrl, type KnownRemote } from "../model/remote-url.js";
import {
  bindUrlDataRemote,
  type DataRemoteIo,
  defaultUser,
  forgetIdentityConfig,
  listRemotes,
  osUserName,
  remotesAddedByDg,
  requireIdentity,
  resolveRepoPaths,
} from "./repo.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

// 主体のユーザ名と作者は、同じ 1 回の git config（--get-regexp）で読み、1 回の操作の中で覚える（t1075）。
// 1 つずつ --get で読んでいたときと同じ値になること（最後の値・空の値・前後の空白）と、捨てるまで読み直さないことを確かめる
describe("主体と作者の git config", () => {
  async function repoOf() {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    await git(local.dir, ["config", "user.name", "  名前 A  "]);
    await git(local.dir, ["config", "user.email", "a@example.com"]);
    return { dataDir: local.dir };
  }

  it("同じキーが複数あれば最後の値を使い、空の値はないものとして次の出どころへ進む", async () => {
    const repo = await repoOf();
    await git(repo.dataDir, ["config", "--add", "user.name", "名前 B"]);
    await git(repo.dataDir, ["config", "deguboard.user", ""]);
    expect(await defaultUser(repo)).toEqual({ user: "名前 B", source: "user.name" });
    expect(await requireIdentity(repo)).toEqual({ name: "名前 B", email: "a@example.com" });
  });

  it("覚えた値は捨てるまで使い、捨てた後は読み直す", async () => {
    const repo = await repoOf();
    expect(await defaultUser(repo)).toEqual({ user: "名前 A", source: "user.name" });
    await git(repo.dataDir, ["config", "deguboard.user", "deg"]);
    await git(repo.dataDir, ["config", "--unset", "user.email"]);
    // 同じ操作の中（捨てる前）は、文脈を開くときに読んだ値を使う
    expect(await defaultUser(repo)).toEqual({ user: "名前 A", source: "user.name" });
    expect(await requireIdentity(repo)).toEqual({ name: "名前 A", email: "a@example.com" });
    // 別の GitRepo（別の操作の文脈）は覚えた値を共有しない
    await expect(requireIdentity({ ...repo })).rejects.toMatchObject({ code: "IDENTITY_MISSING" });
    forgetIdentityConfig(repo);
    expect(await defaultUser(repo)).toEqual({ user: "deg", source: "git-config" });
    await expect(requireIdentity(repo)).rejects.toMatchObject({ code: "IDENTITY_MISSING" });
  });
});

describe("画面に出すリモートの URL", () => {
  it("https の認証情報（user:token@ と利用者名だけの token@）を落とし、ほかは書いたまま返す", () => {
    expect(displayRemoteUrl("https://user:token@github.com/owner/repo.git\n")).toBe(
      "https://github.com/owner/repo.git",
    );
    expect(displayRemoteUrl("https://token@example.com:8443/owner/repo")).toBe(
      "https://example.com:8443/owner/repo",
    );
    expect(displayRemoteUrl("https://user:p@ss@example.com/owner/repo")).toBe(
      "https://example.com/owner/repo",
    );
    expect(displayRemoteUrl("https://github.com/owner/repo.git")).toBe(
      "https://github.com/owner/repo.git",
    );
  });

  it("ssh は利用者名を残してパスワードだけを落とし、scp 形式とローカルのパスはそのまま返す", () => {
    expect(displayRemoteUrl("ssh://git@github.com:22/owner/repo.git")).toBe(
      "ssh://git@github.com:22/owner/repo.git",
    );
    expect(displayRemoteUrl("ssh://git:secret@host/owner/repo.git")).toBe(
      "ssh://git@host/owner/repo.git",
    );
    expect(displayRemoteUrl("git@github.com:owner/repo.git")).toBe("git@github.com:owner/repo.git");
    expect(displayRemoteUrl("/tmp/remote.git")).toBe("/tmp/remote.git");
    expect(displayRemoteUrl("file:///tmp/remote.git")).toBe("file:///tmp/remote.git");
  });
});

// 2 つの dg が同時にデータのリモートを足すとき（t1264）。git config の lock の取り合いは確率でしか起きないので、
// git の代わり（DataRemoteIo）を渡して、足すのと印を付けるのが失敗する順序を決めて確かめる
describe("URL のデータのリモートを足す（bindUrlDataRemote）", () => {
  const url = "https://github.com/acme/kanban.git";
  const lock = "error: could not lock config file .git/config: File exists";

  /** 手元のリモートを持つ git の代わり。add と mark は、渡した関数が決めた結果を返す（省けば成功して手元に書く） */
  function fakeGit(
    start: KnownRemote[],
    on: {
      add?: (nth: number, remotes: KnownRemote[]) => string | null | undefined;
      mark?: (nth: number) => boolean;
    } = {},
  ) {
    const remotes = [...start];
    const calls = { read: 0, add: 0, mark: 0, waits: [] as number[] };
    const io: DataRemoteIo = {
      read: async () => {
        calls.read++;
        return remotes.map((r) => ({ ...r }));
      },
      add: async (name, addUrl) => {
        calls.add++;
        const failure = on.add?.(calls.add, remotes);
        if (failure !== undefined) return failure;
        remotes.push({ name, url: addUrl, addedByDg: false });
        return null;
      },
      mark: async (name) => {
        calls.mark++;
        if (on.mark && !on.mark(calls.mark)) return false;
        remotes.find((r) => r.name === name)!.addedByDg = true;
        return true;
      },
      wait: async (ms) => {
        calls.waits.push(ms);
      },
    };
    return { io, remotes, calls };
  }

  it("当たるリモートがなければ足して印を付ける（待たない）", async () => {
    const g = fakeGit([]);
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(g.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: true }]);
    expect(g.calls).toMatchObject({ read: 1, add: 1, waits: [] });
  });

  it("別の dg が同じリモートを先に足していて git remote add が失敗したら、読み直して当たるそのリモートを使う", async () => {
    // 負けた側：足そうとした間に、別の dg が同じ名前で足し終えた（印は別の dg が付ける前）
    const g = fakeGit([], {
      add: (_nth, remotes) => {
        remotes.push({ name: DATA_REMOTE_NAME, url, addedByDg: false });
        return `error: remote ${DATA_REMOTE_NAME} already exists.`;
      },
    });
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(g.calls).toMatchObject({ read: 2, add: 1 });
    // 印は負けた側も付ける（勝った側の印の書き込みが失敗していても残る）
    expect(g.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: true }]);
  });

  it("別の dg の書き込みが済む前に読み直しても止まらず、待って繰り返し、足し終えたリモートを使う", async () => {
    // 1・2 回目は lock で足せず、読み直してもまだない。3 回目の前に別の dg が足し終える
    const g = fakeGit([], {
      add: (nth, remotes) => {
        if (nth === 2) remotes.push({ name: DATA_REMOTE_NAME, url, addedByDg: true });
        return lock;
      },
    });
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(g.calls).toMatchObject({ read: 3, add: 2, mark: 0 });
    expect(g.calls.waits).toHaveLength(2);
  });

  it("lock が外れたら、繰り返しの中で自分で足す", async () => {
    const g = fakeGit([], { add: (nth) => (nth < 3 ? lock : undefined) });
    expect(await bindUrlDataRemote(g.io, url, "init")).toBe(DATA_REMOTE_NAME);
    expect(g.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: true }]);
    expect(g.calls.add).toBe(3);
  });

  it("足しも読み直しもできないときだけ、git の理由を付けて止まる", async () => {
    const g = fakeGit([], { add: () => lock });
    await expect(bindUrlDataRemote(g.io, url, "config")).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: expect.stringContaining(`git remote add ${DATA_REMOTE_NAME} failed`),
      detail: lock,
    });
    // 足すたびにその前と、最後に足せなかった後に読み直している
    expect(g.calls.read).toBe(g.calls.add + 1);
    expect(g.calls.add).toBeGreaterThan(1);
    expect(g.calls.waits).toHaveLength(g.calls.add);
    expect(g.remotes).toEqual([]);
  });

  it("最後に足せなかった後の読み直しで当たるリモートがあれば、止まらずに使う", async () => {
    // 足すのを何回試すかは、足せないままのときの回数から取る
    const counting = fakeGit([], { add: () => lock });
    await bindUrlDataRemote(counting.io, url, "config").catch(() => undefined);
    const last = counting.calls.add;
    const g = fakeGit([], {
      add: (nth, remotes) => {
        if (nth === last) remotes.push({ name: DATA_REMOTE_NAME, url, addedByDg: true });
        return lock;
      },
    });
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
  });

  it("読み直したら足す名前が人の足した別の URL のリモートでふさがっていれば、止めずにその理由（taken）を返す", async () => {
    const g = fakeGit([], {
      add: (_nth, remotes) => {
        remotes.push({ name: DATA_REMOTE_NAME, url: "/srv/other.git", addedByDg: false });
        return `error: remote ${DATA_REMOTE_NAME} already exists.`;
      },
    });
    expect(await bindUrlDataRemote(g.io, url, "config")).toEqual({
      kind: "taken",
      name: DATA_REMOTE_NAME,
    });
  });

  it("印の書き込みが一度失敗しても、繰り返して印を残す", async () => {
    const g = fakeGit([], { mark: (nth) => nth > 1 });
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(g.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: true }]);
    expect(g.calls).toMatchObject({ mark: 2 });
    expect(g.calls.waits).toHaveLength(1);
  });

  it("印を書けないままでも止めずに続け、次に読んだ dg が印を付ける（URL を変えても人の足したリモートとして止まらない）", async () => {
    const g = fakeGit([], { mark: () => false });
    expect(await bindUrlDataRemote(g.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(g.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: false }]);
    // 次の dg：足さずに使い、印を付ける
    const next = fakeGit(g.remotes);
    expect(await bindUrlDataRemote(next.io, url, "config")).toBe(DATA_REMOTE_NAME);
    expect(next.remotes).toEqual([{ name: DATA_REMOTE_NAME, url, addedByDg: true }]);
    expect(next.calls).toMatchObject({ add: 0, mark: 1 });
    // その後に URL を変えたら、前のリモートを残して次の名前で足す
    const moved = fakeGit(next.remotes);
    const other = "https://github.com/acme/kanban2.git";
    expect(await bindUrlDataRemote(moved.io, other, "config")).toBe(`${DATA_REMOTE_NAME}-2`);
  });

  it("印のあるリモートと、dg の足す名前でないリモートを使うときは、何も書かない", async () => {
    for (const held of [
      { name: DATA_REMOTE_NAME, url, addedByDg: true },
      { name: "kanban", url, addedByDg: false },
    ]) {
      const g = fakeGit([held]);
      expect(await bindUrlDataRemote(g.io, url, "config")).toBe(held.name);
      expect(g.calls).toMatchObject({ read: 1, add: 0, mark: 0, waits: [] });
    }
  });
});

// readRemotes は git config --get-regexp の 1 行ずつを、キーの最後の . で名前と変数に分ける（t1270）。
// URL が 2 つあるリモートは、git config --add で remote.<名前>.url を足して作る
describe("手元のリモートを読む（listRemotes・remotesAddedByDg）", () => {
  async function repoOf() {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    return { topLevel: local.dir };
  }

  it("URL が 2 つあるリモートは最初の URL（fetch が使う URL）を読み、2 つ目を別のリモートとみなさない", async () => {
    const repo = await repoOf();
    await git(repo.topLevel, ["remote", "add", "data", "https://example.com/acme/first.git"]);
    await git(repo.topLevel, [
      "config",
      "--add",
      "remote.data.url",
      "https://example.com/acme/second.git",
    ]);
    await git(repo.topLevel, ["config", "remote.data.addedByDeguboard", "true"]);
    expect(await listRemotes(repo)).toEqual([
      { name: "data", url: "https://example.com/acme/first.git" },
    ]);
    expect(await remotesAddedByDg(repo)).toEqual(["data"]);
  });

  it("名前に . を含むリモートを名前のまま読み、印もそのリモートのものとして読む", async () => {
    const repo = await repoOf();
    await git(repo.topLevel, ["remote", "add", "team.data", "https://example.com/acme/kanban.git"]);
    await git(repo.topLevel, ["config", "remote.team.data.addedByDeguboard", "true"]);
    // 名前の最後の部分が変数の名前（url）と同じでも、名前の一部として読む
    await git(repo.topLevel, ["remote", "add", "my.url", "https://example.com/acme/mirror.git"]);
    await git(repo.topLevel, ["remote", "add", "origin", "https://example.com/acme/code.git"]);
    expect(await listRemotes(repo)).toEqual([
      { name: "my.url", url: "https://example.com/acme/mirror.git" },
      { name: "origin", url: "https://example.com/acme/code.git" },
      { name: "team.data", url: "https://example.com/acme/kanban.git" },
    ]);
    expect(await remotesAddedByDg(repo)).toEqual(["team.data"]);
  });
});

// node は、git がないときも作業フォルダがないときも ENOENT を返す（t1564）
describe("リポジトリを開けないときの文", () => {
  async function tempDir(): Promise<string> {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "deguboard-repo-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("フォルダがない・フォルダでないときは、git がないと言わずにそのことを伝える", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "file");
    await writeFile(file, "");
    for (const [cwd, message] of [
      [path.join(dir, "missing"), `The directory ${path.join(dir, "missing")} does not exist. `],
      [path.join(file, "below"), `The directory ${path.join(file, "below")} does not exist. `],
      [file, `${file} is not a directory. `],
    ] as const)
      await expect(resolveRepoPaths(cwd)).rejects.toMatchObject({
        code: "GIT_ERROR",
        message: expect.stringContaining(message),
      });
  });

  it("フォルダがあれば、git が PATH にないときと、リポジトリの外のときの文は変わらない", async () => {
    const dir = await tempDir();
    const empty = path.join(dir, "bin");
    await mkdir(empty);
    const before = process.env["PATH"];
    process.env["PATH"] = empty;
    try {
      await expect(resolveRepoPaths(dir)).rejects.toMatchObject({
        code: "GIT_ERROR",
        message: "git not found. Install git 2.30 or later",
      });
    } finally {
      process.env["PATH"] = before;
    }
    await expect(resolveRepoPaths(dir)).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: expect.stringContaining(`${dir} is not inside a Git repository. `),
    });
  });
});

describe("OS のユーザ名", () => {
  const fail = () => {
    throw new Error("ENOENT: no such file or directory, uv_os_get_passwd");
  };

  it("os.userInfo() が名前を返せばそれを使う", () => {
    expect(osUserName(() => ({ username: "eiki" }), { USER: "env-u" })).toBe("eiki");
  });

  it("os.userInfo() が例外を投げれば USER、USERNAME、unknown の順に代わりの値を使う", () => {
    expect(osUserName(fail, { USER: "env-u", USERNAME: "win-u" })).toBe("env-u");
    expect(osUserName(fail, { USERNAME: "win-u" })).toBe("win-u");
    expect(osUserName(fail, {})).toBe("unknown");
    expect(osUserName(() => ({ username: "" }), {})).toBe("unknown");
  });

  it("既定の引数では例外を投げずに空でない名前を返す", () => {
    expect(osUserName()).not.toBe("");
  });
});
