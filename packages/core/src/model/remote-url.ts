// リモートの URL の見分け方・読み方（ホストとパスは remoteRepoKey だけが読む）・比べ方と、データのリモートの値（名前か URL）を手元のリモートに結ぶ判定。
// git もファイルも読まない（事実は呼び出し側の git/repo.ts が読んで渡す。ADR-033）。
// Stop のフックの速い経路（git/repo.ts と git/run.ts）も読むので、何も読まない shell-quote.ts のほかは import しない

import { shellQuote as q } from "../shell-quote.js";

/** URL で書いたデータのリモートが手元になくて dg が足すときの名前（ふさがっていれば DATA_REMOTE_NAME-2、-3 と続ける） */
export const DATA_REMOTE_NAME = "deguboard-data";

/**
 * データのリモートの値（`git.data_remote`・`--data-remote`）が、リモートの名前でなく URL（かパス）に見えるか。
 * 結ぶ判定（decideDataRemote）と dg setup check が同じ見分け方をする
 */
export function looksLikeRemoteUrl(nameOrUrl: string): boolean {
  return !nameOrUrl.startsWith("-") && /[/:]/.test(nameOrUrl);
}

/**
 * 画面と文に出すリモートの URL。認証情報だけを落とし、ほかは書いたまま返す（ローカルのパスも出す。設定画面のリモートの欄。UI-14）。
 * http(s) などは利用者の部分（`user:token@`）をまるごと落とす（トークンを利用者名の位置に書く URL もあるため）。
 * ssh は利用者名（git@）がつなぎ方の一部なので残し、パスワード（`:pw`）だけを落とす。scp 形式（git@host:path）はパスワードを書けないのでそのまま
 */
export function displayRemoteUrl(url: string): string {
  const trimmed = url.trim();
  // 利用者の部分は最初の / までの最後の @ まで（パスワードに @ を書いても残さない）
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)@(.*)$/i.exec(trimmed);
  if (!m) return trimmed;
  const [, scheme, userinfo, rest] = m as unknown as [string, string, string, string];
  return `${scheme}${shownUser(scheme, userinfo)}${rest}`;
}

/** 利用者の部分（@ の前）のうち出してよいもの。ssh の利用者名だけを @ を付けて返し、ほかは空 */
function shownUser(scheme: string, userinfo: string): string {
  const user = /ssh/i.test(scheme) ? userinfo.split(":")[0]! : "";
  return user ? `${user}@` : "";
}

/**
 * git の出力など、文の中にある URL の認証情報を displayRemoteUrl と同じ決まりで落とす。
 * git は接続の失敗では URL を自分で伏せるが、認証の失敗では利用者名を残す
 * （could not read Password for 'https://<token>@host'。t1525）。git と gh の失敗の文は、呼ぶ側ごとでなく
 * git/run.ts がまとめてこれを通す（t1553）
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s]*)@/gi,
    (_, scheme: string, userinfo: string) => `${scheme}${shownUser(scheme, userinfo)}`,
  );
}

/** URL が認証情報を含むか（displayRemoteUrl が落とすものがあるか）。config に書かせず、config の値からはリモートとして足さない（init の --data-remote はそのまま足す。decideDataRemote） */
export function remoteUrlHasCredentials(url: string): boolean {
  return displayRemoteUrl(url) !== url.trim();
}

/** ホストとパスで比べる URL の形（ほかの file:// などは書いたままの文字列で比べる） */
const NETWORK_PROTOCOLS = ["https:", "http:", "ssh:", "git+ssh:", "ssh+git:", "git:"];

/**
 * リモートの URL が指すリポジトリ（小文字にしたホストと、前後の / と末尾の .git を落としたパス）。
 * https・ssh:// と scp 形式（[user@]host:path）だけを直し、つなぎ方・利用者・ポートは落とす。ローカルのパスなどは null。
 * パスの大文字と小文字は区別する（区別しないホストもあるが、区別するホストで別のリポジトリを同じとみなさないため）
 */
export function remoteRepoKey(url: string): string | null {
  const trimmed = url.trim();
  // ホストが 1 文字のものは Windows のドライブ（C:\repos）なので scp 形式とみなさない
  const scp = /^(?:[^@/\s]+@)?([^@:/\s]{2,}):(?!\/\/)(.+)$/.exec(trimmed);
  let host: string;
  let pathname: string;
  if (scp) {
    host = scp[1]!;
    pathname = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!NETWORK_PROTOCOLS.includes(parsed.protocol)) return null;
    host = parsed.hostname;
    pathname = parsed.pathname;
  }
  const repoPath = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || !repoPath) return null;
  return `${host.toLowerCase()}/${repoPath}`;
}

/**
 * リモートの URL を Web で開ける URL（https://github.com/owner/repo）に直す。PR へのリンクに使う（UI-4）。
 * ホストとパスの読み方は remoteRepoKey と同じ（つなぎ方・認証情報・ポート・末尾の .git は落とす）。
 * パスが owner/repo の 2 段に満たないもの（ホストの直下のリポジトリ）と、ローカルのパスなどは null
 */
export function webUrlOf(url: string): string | null {
  const key = remoteRepoKey(url);
  if (key === null || key.split("/").length < 3) return null;
  return `https://${key}`;
}

/**
 * 2 つのリモートの URL が同じリポジトリを指すか。ホストとパスが同じなら、https と ssh・scp 形式の違い、認証情報、ポート、
 * 末尾の .git の違いは同じとみなす。ホストとパスに直せないもの（ローカルのパスなど）は、書いたままの文字列が同じときだけ
 */
export function sameRemoteRepo(a: string, b: string): boolean {
  const ka = remoteRepoKey(a);
  const kb = remoteRepoKey(b);
  if (ka !== null || kb !== null) return ka === kb;
  return a.trim() === b.trim();
}

/** 手元のリモート（判定に渡す事実）。url は git config に書いてあるままの値 */
export interface KnownRemote {
  name: string;
  url: string;
  /** dg が足したリモートか（足したときに git config に付ける印。人が足したリモートと見分ける） */
  addedByDg: boolean;
}

/**
 * データのリモートの値をどのリモートに結ぶか。
 * use はそのリモートを使う（markAsDg があれば、dg が足したものとして印も付ける）、add はその名前で足す、
 * missing はその名前のリモートがない（URL でもない）、
 * taken は足す名前が、dg の足していない別の URL のリモートでふさがっている、credentials は認証情報を含む URL なので足さない
 */
export type DataRemoteDecision =
  | { kind: "use"; name: string; markAsDg?: true }
  | { kind: "add"; name: string; url: string }
  | { kind: "missing" }
  | { kind: "taken"; name: string }
  | { kind: "credentials" };

/** dg が足すリモートの名前（DATA_REMOTE_NAME と、番号を付けた DATA_REMOTE_NAME-2 以降） */
const DG_REMOTE_NAME = new RegExp(`^${DATA_REMOTE_NAME}(-[2-9]|-[1-9][0-9]+)?$`);

/**
 * データのリモートの値（名前か URL）を、手元のリモートに結ぶ。
 * その名前のリモートがあればそれ。URL なら、同じリポジトリを指すリモート（sameRemoteRepo。複数あれば渡された順の最初）があればそれ、
 * なければ DATA_REMOTE_NAME で足す。その名前が dg の足したリモート（前の URL のもの）ならそれを残して番号を付けた次の名前で足し、
 * 人の足したリモートなら勝手に別の名前を選ばずに止める（taken）。
 * 使うリモートが dg の足す名前で、その URL を指すのに印がなければ、dg が足したものとみなして印を付けさせる（markAsDg）：
 * 足した dg の印の書き込みが、同時に動いた別の dg の git config の lock で失敗して残ったものなので、次に読んだ dg が直す。
 * 直さないと、後で URL を変えたときに人の足したリモートとして止まる。人がその名前で足したリモートと、印を付ける前の dg が
 * 足したリモートも見分けられないので、同じに印を付ける（docs/usage.md の「Keep the data in another repository」に書いた約束）。
 * source は値の出どころ：config の値は、認証情報を含む URL をリモートとして足さない（チームの config は共有される。dg config set も拒む）。
 * init の `--data-remote` は本人がその場で渡した値なので、git remote add と同じにそのまま足す
 */
export function decideDataRemote(
  value: string,
  remotes: readonly KnownRemote[],
  source: "init" | "config",
): DataRemoteDecision {
  if (remotes.some((r) => r.name === value)) return { kind: "use", name: value };
  if (!looksLikeRemoteUrl(value)) return { kind: "missing" };
  const same = remotes.find((r) => sameRemoteRepo(r.url, value));
  if (same)
    return !same.addedByDg && DG_REMOTE_NAME.test(same.name)
      ? { kind: "use", name: same.name, markAsDg: true }
      : { kind: "use", name: same.name };
  if (source === "config" && remoteUrlHasCredentials(value)) return { kind: "credentials" };
  const byName = new Map(remotes.map((r) => [r.name, r]));
  for (let n = 1; ; n++) {
    const name = n === 1 ? DATA_REMOTE_NAME : `${DATA_REMOTE_NAME}-${n}`;
    const held = byName.get(name);
    if (!held) return { kind: "add", name, url: value };
    if (!held.addedByDg) return { kind: "taken", name };
  }
}

/**
 * 設定したデータのリモート（config の git.data_remote の値）がこのクローンで使えないときの文。
 * stopped は push の要る操作を止めるエラー（DATA_REMOTE_MISSING）の文、warning は済んだ操作（読むだけ・手元にだけ書く）に足す警告。
 * 値が名前ならその名前で足す方法を、URL なら結べなかった理由（足す名前がふさがっている・認証情報を含む）と次の手を示す。
 * URL は認証情報を落として出す。文はまるごと書く（画面の訳の鍵になる。web の l10n-core.ts）
 */
export function dataRemoteMissingText(value: string): { stopped: string; warning: string } {
  if (!looksLikeRemoteUrl(value))
    return {
      stopped: `The data remote ${value} (config's git.data_remote) is not in this clone, so the data cannot be fetched or pushed. Add it with git remote add ${q(value)} <URL of the data repository>, then run the command again`,
      warning: `The data remote ${value} (config's git.data_remote) is not in this clone, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Add it with git remote add ${q(value)} <URL of the data repository>`,
    };
  const url = displayRemoteUrl(value);
  if (remoteUrlHasCredentials(value))
    return {
      stopped: `No remote of this clone points to ${url} (config's git.data_remote), and dg does not add a remote from a URL that carries credentials, so the data cannot be fetched or pushed. Write the URL without the credentials (dg config set git.data_remote ${q(url)}) and keep them in git's credential helper, then run the command again`,
      warning: `No remote of this clone points to ${url} (config's git.data_remote), and dg does not add a remote from a URL that carries credentials, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Write the URL without the credentials (dg config set git.data_remote ${q(url)}) and keep them in git's credential helper`,
    };
  return {
    stopped: `No remote of this clone points to ${url} (config's git.data_remote), and dg did not add one because the name it would use (${DATA_REMOTE_NAME}, or the next numbered one) is already a remote with another URL that dg did not add, so the data cannot be fetched or pushed. Add it under another name with git remote add <name> ${q(url)}, then run the command again`,
    warning: `No remote of this clone points to ${url} (config's git.data_remote), and dg did not add one because the name it would use (${DATA_REMOTE_NAME}, or the next numbered one) is already a remote with another URL that dg did not add, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Add it under another name with git remote add <name> ${q(url)}`,
  };
}
