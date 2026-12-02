import { describe, expect, it } from "vitest";
import {
  DATA_REMOTE_NAME,
  dataRemoteMissingText,
  decideDataRemote,
  looksLikeRemoteUrl,
  remoteRepoKey,
  remoteUrlHasCredentials,
  sameRemoteRepo,
  type KnownRemote,
} from "./remote-url.js";

const remote = (name: string, url: string, addedByDg = false): KnownRemote => ({
  name,
  url,
  addedByDg,
});

describe("リモートの URL の比べ方", () => {
  it("https・ssh・scp 形式を、小文字のホストと .git を落としたパスに直す（つなぎ方・利用者・ポートは落とす）", () => {
    const want = "github.com/acme/kanban";
    for (const url of [
      "https://github.com/acme/kanban.git",
      "https://github.com/acme/kanban",
      "https://GitHub.com/acme/kanban/",
      "http://github.com/acme/kanban.git",
      "https://user:token@github.com/acme/kanban.git\n",
      "https://github.com:8443/acme/kanban.git",
      "git@github.com:acme/kanban.git",
      "git@github.com:acme/kanban",
      "github.com:acme/kanban.git",
      "git@github.com:/acme/kanban.git",
      "ssh://git@github.com/acme/kanban.git",
      "ssh://git@github.com:22/acme/kanban.git",
      "git+ssh://git@github.com/acme/kanban",
      "git://github.com/acme/kanban.git",
    ])
      expect(remoteRepoKey(url), url).toBe(want);
    // パスの階層が深いもの（GitLab のサブグループ）も同じ
    expect(remoteRepoKey("git@gitlab.example.com:team/sub/kanban.git")).toBe(
      remoteRepoKey("https://gitlab.example.com/team/sub/kanban"),
    );
  });

  it("ローカルのパス・file://・Windows のドライブ・パスのない URL はホストとパスに直さない", () => {
    for (const url of [
      "/tmp/remote.git",
      "../remote.git",
      "file:///tmp/remote.git",
      "C:\\repos\\remote.git",
      "C:/repos/remote.git",
      "https://github.com/",
      "data",
    ])
      expect(remoteRepoKey(url), url).toBeNull();
  });

  it.each([
    // [a, b, 同じリポジトリか]
    ["https://github.com/acme/kanban.git", "git@github.com:acme/kanban.git", true],
    ["https://github.com/acme/kanban", "ssh://git@github.com:22/acme/kanban.git", true],
    ["git@github.com:acme/kanban.git", "ssh://git@github.com/acme/kanban", true],
    ["https://github.com/acme/kanban.git", "https://github.com/acme/kanban.git", true],
    // ホストかパスが違えば別（パスの大文字と小文字は区別する）
    ["https://github.com/acme/kanban.git", "https://gitlab.com/acme/kanban.git", false],
    ["https://github.com/acme/kanban.git", "https://github.com/acme/board.git", false],
    ["https://github.com/acme/kanban.git", "https://github.com/other/kanban.git", false],
    ["https://github.com/acme/kanban.git", "https://github.com/acme/Kanban.git", false],
    ["https://github.com/acme/kanban.git", "https://github.com/acme/kanban/sub.git", false],
    // ホストとパスに直せないものは、書いたままの文字列が同じときだけ
    ["/srv/data.git", "/srv/data.git", true],
    ["/srv/data.git", " /srv/data.git\n", true],
    ["/srv/data.git", "/srv/data", false],
    ["/srv/data.git", "file:///srv/data.git", false],
    // 直せるものと直せないものは別
    ["/github.com/acme/kanban", "https://github.com/acme/kanban", false],
  ] as const)("%s と %s が同じリポジトリか: %s", (a, b, same) => {
    expect(sameRemoteRepo(a, b)).toBe(same);
    expect(sameRemoteRepo(b, a)).toBe(same);
  });

  it("認証情報を含む URL を見分ける（ssh の利用者名と scp 形式は認証情報ではない）", () => {
    for (const url of [
      "https://user:token@github.com/acme/kanban.git",
      "https://token@github.com/acme/kanban.git",
      "http://user:p@ss@example.com/acme/kanban",
      "ssh://git:secret@host/acme/kanban.git",
    ])
      expect(remoteUrlHasCredentials(url), url).toBe(true);
    for (const url of [
      "https://github.com/acme/kanban.git",
      "ssh://git@github.com:22/acme/kanban.git",
      "git@github.com:acme/kanban.git",
      "/srv/data.git",
      "file:///srv/data.git",
      "data",
      "",
    ])
      expect(remoteUrlHasCredentials(url), url).toBe(false);
  });

  it("名前と URL を見分ける", () => {
    for (const name of ["data", "deguboard-data", "upstream_2", "-x/y"])
      expect(looksLikeRemoteUrl(name), name).toBe(false);
    for (const url of ["/srv/data.git", "git@github.com:acme/kanban.git", "https://h/a/b", "a/b"])
      expect(looksLikeRemoteUrl(url), url).toBe(true);
  });
});

describe("データのリモートの値を手元のリモートに結ぶ判定（decideDataRemote）", () => {
  const https = "https://github.com/acme/kanban.git";
  const scp = "git@github.com:acme/kanban.git";
  const other = "https://github.com/acme/other.git";
  const origin = remote("origin", "https://github.com/acme/app.git");

  it("名前は、その名前のリモートがあれば使い、なければ足さずに missing（今までどおり）", () => {
    for (const source of ["init", "config"] as const) {
      expect(decideDataRemote("data", [origin, remote("data", scp)], source)).toEqual({
        kind: "use",
        name: "data",
      });
      expect(decideDataRemote("origin", [origin], source)).toEqual({ kind: "use", name: "origin" });
      expect(decideDataRemote("data", [origin], source)).toEqual({ kind: "missing" });
      expect(decideDataRemote("data", [], source)).toEqual({ kind: "missing" });
    }
    // URL に見える値でも、その名前のリモートがあれば名前として使う（/ を含む名前のリモート）
    expect(decideDataRemote("team/data", [remote("team/data", scp)], "config")).toEqual({
      kind: "use",
      name: "team/data",
    });
  });

  it("URL は、ホストとパスが同じリモートがあればその名前を使う（https と scp 形式の違い・コードのリモートでも）", () => {
    for (const source of ["init", "config"] as const) {
      expect(decideDataRemote(https, [origin, remote("kanban", scp)], source)).toEqual({
        kind: "use",
        name: "kanban",
      });
      expect(decideDataRemote(scp, [origin, remote("kanban", https)], source)).toEqual({
        kind: "use",
        name: "kanban",
      });
    }
    expect(decideDataRemote("git@github.com:acme/app.git", [origin], "config")).toEqual({
      kind: "use",
      name: "origin",
    });
    // 複数が当たれば、渡された順の最初
    expect(decideDataRemote(https, [remote("b", scp), remote("a", https)], "config")).toEqual({
      kind: "use",
      name: "b",
    });
    // ローカルのパスは同じ文字列のリモート
    expect(decideDataRemote("/srv/data.git", [remote("data", "/srv/data.git")], "config")).toEqual({
      kind: "use",
      name: "data",
    });
  });

  it("当たるリモートがなければ deguboard-data で足す", () => {
    for (const source of ["init", "config"] as const) {
      expect(decideDataRemote(https, [origin], source)).toEqual({
        kind: "add",
        name: DATA_REMOTE_NAME,
        url: https,
      });
      expect(decideDataRemote("/srv/data.git", [], source)).toEqual({
        kind: "add",
        name: DATA_REMOTE_NAME,
        url: "/srv/data.git",
      });
    }
  });

  it("deguboard-data が人の足した別の URL のリモートなら、足さずに taken", () => {
    for (const source of ["init", "config"] as const)
      expect(decideDataRemote(https, [origin, remote(DATA_REMOTE_NAME, other)], source)).toEqual({
        kind: "taken",
        name: DATA_REMOTE_NAME,
      });
  });

  it("deguboard-data が前の URL で dg の足したリモートなら、それを残して次の番号の名前で足す", () => {
    const first = remote(DATA_REMOTE_NAME, other, true);
    expect(decideDataRemote(https, [origin, first], "config")).toEqual({
      kind: "add",
      name: `${DATA_REMOTE_NAME}-2`,
      url: https,
    });
    const second = remote(`${DATA_REMOTE_NAME}-2`, "https://github.com/acme/third.git", true);
    expect(decideDataRemote(https, [first, second], "config")).toEqual({
      kind: "add",
      name: `${DATA_REMOTE_NAME}-3`,
      url: https,
    });
    // 次の番号の名前が人の足したリモートなら止める
    expect(
      decideDataRemote(https, [first, remote(`${DATA_REMOTE_NAME}-2`, "/srv/x.git")], "config"),
    ).toEqual({ kind: "taken", name: `${DATA_REMOTE_NAME}-2` });
    // 前の URL に戻したら、前のリモートを使う（足さない）
    expect(decideDataRemote(other, [first, second], "config")).toEqual({
      kind: "use",
      name: DATA_REMOTE_NAME,
    });
  });

  it("認証情報を含む URL は、config の値なら当たるリモートを使うが足さず、init の値ならそのまま足す", () => {
    const withToken = "https://user:token@github.com/acme/kanban.git";
    expect(decideDataRemote(withToken, [remote("kanban", scp)], "config")).toEqual({
      kind: "use",
      name: "kanban",
    });
    expect(decideDataRemote(withToken, [origin], "config")).toEqual({ kind: "credentials" });
    expect(decideDataRemote(withToken, [origin], "init")).toEqual({
      kind: "add",
      name: DATA_REMOTE_NAME,
      url: withToken,
    });
  });
});

describe("データのリモートが使えないときの文（dataRemoteMissingText）", () => {
  it("名前は git remote add <名前> を、URL は別の名前で足す方法を案内し、認証情報は出さない", () => {
    const name = dataRemoteMissingText("data");
    for (const text of [name.stopped, name.warning])
      expect(text).toContain("git remote add data <URL of the data repository>");
    const url = dataRemoteMissingText("git@github.com:acme/kanban.git");
    for (const text of [url.stopped, url.warning]) {
      expect(text).toContain(`the name it would use (${DATA_REMOTE_NAME}, or the next numbered`);
      expect(text).toContain("git remote add <name> git@github.com:acme/kanban.git");
    }
    const secret = dataRemoteMissingText("https://user:s3cr3t@github.com/acme/kanban.git");
    for (const text of [secret.stopped, secret.warning]) {
      expect(text).not.toContain("s3cr3t");
      expect(text).toContain("carries credentials");
      expect(text).toContain("dg config set git.data_remote https://github.com/acme/kanban.git");
    }
    // エラーは止めたことを、警告は同期していないことを伝える
    for (const text of [name, url, secret]) {
      expect(text.stopped).toContain("so the data cannot be fetched or pushed");
      expect(text.stopped).toContain("then run the command again");
      expect(text.warning).toContain("so the data here is not synced");
    }
  });
});
