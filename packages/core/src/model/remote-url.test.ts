import { describe, expect, it } from "vitest";
import {
  DATA_REMOTE_NAME,
  dataRemoteMissingText,
  decideDataRemote,
  looksLikeRemoteUrl,
  redactUrlCredentials,
  remoteRepoKey,
  remoteUrlHasCredentials,
  sameRemoteRepo,
  webUrlOf,
  type KnownRemote,
} from "./remote-url.js";

const remote = (name: string, url: string, addedByDg = false): KnownRemote => ({
  name,
  url,
  addedByDg,
});

// Web の URL も、ホストとパスを remoteRepoKey と同じに読む（t1269）
describe("リモートの Web の URL", () => {
  it("https・ssh・scp 形式の URL を https の URL に直し、認証情報・ポート・.git を落とす", () => {
    const want = "https://github.com/owner/repo";
    expect(webUrlOf("https://github.com/owner/repo.git")).toBe(want);
    expect(webUrlOf("https://user:token@github.com/owner/repo/\n")).toBe(want);
    expect(webUrlOf("git@github.com:owner/repo.git")).toBe(want);
    expect(webUrlOf("ssh://git@github.com:22/owner/repo.git")).toBe(want);
  });

  it("ローカルのパスや owner/repo の形でない URL は null", () => {
    expect(webUrlOf("/tmp/remote.git")).toBeNull();
    expect(webUrlOf("file:///tmp/remote.git")).toBeNull();
    expect(webUrlOf("C:\\repos\\remote.git")).toBeNull();
    expect(webUrlOf("https://github.com/repo.git")).toBeNull();
  });

  it("比べ方と同じリポジトリに読めるものは、同じ Web の URL になる", () => {
    for (const url of [
      "https://GitHub.com/owner/repo/",
      "github.com:owner/repo.git",
      "git://github.com/owner/repo.git",
    ])
      expect(webUrlOf(url), url).toBe("https://github.com/owner/repo");
    expect(webUrlOf("git@gitlab.example.com:team/sub/repo.git")).toBe(
      "https://gitlab.example.com/team/sub/repo",
    );
  });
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

describe("文の中の URL の認証情報を落とす（redactUrlCredentials。t1525）", () => {
  it.each([
    // 利用者名の位置に書いたトークン（git は認証の失敗の文に残す）
    [
      "fatal: could not read Password for 'https://dummy-token@example.com': terminal prompts disabled",
      "fatal: could not read Password for 'https://example.com': terminal prompts disabled",
    ],
    // パスワードの中の @、複数の行と URL
    [
      "remote: denied\nfatal: 'http://user:p@ss@example.com:8443/a/b.git/' and https://dummy@example.org/c",
      "remote: denied\nfatal: 'http://example.com:8443/a/b.git/' and https://example.org/c",
    ],
    // ssh は利用者名を残し、パスワードだけを落とす
    [
      "ssh://git:dummy@host/a.git and ssh://git@host/a.git",
      "ssh://git@host/a.git and ssh://git@host/a.git",
    ],
  ])("%s", (text, want) => {
    expect(redactUrlCredentials(text)).toBe(want);
  });

  it("認証情報のない URL・パスの中の @・scp 形式は書いたまま返す", () => {
    for (const text of [
      "fatal: unable to access 'https://example.com/@scope/a.git/': Failed to connect",
      "git@github.com: Permission denied (publickey).",
      "see https://example.com or mail admin@example.com",
      "",
    ])
      expect(redactUrlCredentials(text)).toBe(text);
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

  it("使うリモートが dg の足す名前で印がなければ、dg が足したものとして印を付けさせる（印の書き込みに失敗して残ったもの。t1264）", () => {
    for (const source of ["init", "config"] as const)
      for (const name of [DATA_REMOTE_NAME, `${DATA_REMOTE_NAME}-2`, `${DATA_REMOTE_NAME}-10`]) {
        // つなぎ方が違っても同じリポジトリなら同じ
        for (const held of [https, scp])
          expect(decideDataRemote(https, [origin, remote(name, held)], source), name).toEqual({
            kind: "use",
            name,
            markAsDg: true,
          });
        // 印があれば付け直さない
        expect(decideDataRemote(https, [remote(name, https, true)], source)).not.toHaveProperty(
          "markAsDg",
        );
      }
    // dg の足す名前でないリモート（人が足したもの）には印を付けない
    for (const name of [
      "kanban",
      `${DATA_REMOTE_NAME}-1`,
      `${DATA_REMOTE_NAME}-02`,
      `x${DATA_REMOTE_NAME}`,
    ])
      expect(decideDataRemote(https, [remote(name, https)], "config"), name).not.toHaveProperty(
        "markAsDg",
      );
    // 別の URL を指す印のないリモートは、今までどおり人の足したものとして止める
    expect(decideDataRemote(https, [remote(DATA_REMOTE_NAME, other)], "config")).toEqual({
      kind: "taken",
      name: DATA_REMOTE_NAME,
    });
    // 値を名前として使うときは印を付けない
    expect(
      decideDataRemote(DATA_REMOTE_NAME, [remote(DATA_REMOTE_NAME, https)], "config"),
    ).not.toHaveProperty("markAsDg");
    // 当たるリモートが複数あれば最初のものを使い、使わないリモートには触れない
    expect(
      decideDataRemote(https, [remote("kanban", scp), remote(DATA_REMOTE_NAME, https)], "config"),
    ).toEqual({ kind: "use", name: "kanban" });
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
    // 空白を含むパスは、そのまま打てるように囲む（t1525）
    const spaced = dataRemoteMissingText("/my repos/kanban.git");
    for (const text of [spaced.stopped, spaced.warning])
      expect(text).toContain("git remote add <name> '/my repos/kanban.git'");
    // エラーは止めたことを、警告は同期していないことを伝える
    for (const text of [name, url, secret]) {
      expect(text.stopped).toContain("so the data cannot be fetched or pushed");
      expect(text.stopped).toContain("then run the command again");
      expect(text.warning).toContain("so the data here is not synced");
    }
  });
});
