// dg lint の References のパスの指摘：本文の `## References`（`## 参考`）からファイルのパスを拾い、今ないものを指摘する。
// 起票の時に開いて確かめる決まり（dg guide import に差し込む補足）が守られたかを dg が見る（t1290）。
// git もファイルも読まない（あるかを調べるのは commands/setup.ts の lint）

import { bodySection } from "./ticket.js";

/** 指摘する（これから変える）チケットの Status。done・abandoned は終わったので、後でファイルが動いても直さない */
const OPEN_STATUSES = new Set(["todo", "in_progress", "review"]);

/** これから作るファイルの印。パスの直後に `(new)`（全角の括弧も可）を書く */
const PLANNED_MARK = "(new)";
const PLANNED_AFTER = /^[ \t]*[(（]new[)）]/i;

/**
 * 斜線のないファイルの名前をパスとみなす拡張子。`ticket.update`・`guide.notes.plan` のような設定の名前や
 * コマンドの名前を拾わないよう、斜線のない語はこの拡張子のものだけにする
 */
const FILE_EXTENSIONS = new Set([
  "md",
  "mdx",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "css",
  "scss",
  "html",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "snap",
  "txt",
  "sh",
  "py",
  "lock",
]);

/** References の 1 つのパス */
export interface ReferencePath {
  /** 書かれたままの語（`#` の後と末尾の句点は落とす） */
  text: string;
  /** リポジトリの最上位からのパスの候補。どれかがあればある。斜線のない名前は、同じ行の前のパスのディレクトリと最上位の 2 つ */
  candidates: string[];
  /** これから作るファイルの印が付いている */
  planned: boolean;
}

/** 語の候補。日本語の文字・空白・区切り（、・括弧・コロン・引用符など）で切れる */
const WORD = /[A-Za-z0-9_.\-/@+~*?#{}$[\]=!%&]+/g;
/** URL（`https://…` など）。パスとみなさないので先に消す */
const URL = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
/** バッククォートで囲んだ部分 */
const CODE_SPAN = /`([^`\n]*)`/g;

/** 語がパスか。パスなら正規化した語、でなければ undefined */
function asPath(word: string): string | undefined {
  let w = word.replace(/#.*$/, "").replace(/\.+$/, "");
  if (w.startsWith("./")) w = w.slice(2);
  if (w === "") return undefined;
  // npm のパッケージ（@scope/name）、絶対パス・ホーム、オプション、グロブ・占位・変数、上のディレクトリは見ない
  if (/^[@/~-]/.test(w) || w.includes("..") || w.includes("//")) return undefined;
  if (/[*?{}$[\]=!%&+]/.test(w)) return undefined;
  const last = w.slice(w.lastIndexOf("/") + 1);
  if (w.includes("/")) {
    if (w.endsWith("/")) return w;
    return /\.[A-Za-z][A-Za-z0-9]*$/.test(last) ? w : undefined;
  }
  const dot = last.lastIndexOf(".");
  // `.gitignore` のような拡張子だけの名前は、設定の名前と見分けられないので見ない
  if (dot <= 0) return undefined;
  const ext = last.slice(dot + 1);
  if (!FILE_EXTENSIONS.has(ext)) return undefined;
  // Node.js・Next.js のような製品の名前はファイルとみなさない
  if (ext === "js" && /^[A-Z][a-z]*$/.test(last.slice(0, dot))) return undefined;
  return w;
}

/** 行の頭から before の末尾までで、括弧（半角・全角）が閉じていないか */
function insideParens(before: string): boolean {
  let depth = 0;
  for (const ch of before) {
    if (ch === "(" || ch === "（") depth++;
    else if ((ch === ")" || ch === "）") && depth > 0) depth--;
  }
  return depth > 0;
}

/**
 * 本文の References の節からファイルのパスを拾う。パスとみなすのは、斜線を含みファイルの拡張子か末尾の斜線で終わる語と、
 * 括弧の外で斜線がなく決まった拡張子（FILE_EXTENSIONS）で終わる語。URL、空白を含むバッククォートの中（コマンド）、チケット ID、
 * グロブ、`@` で始まる語（npm のパッケージ）、コードブロックの中は拾わない。同じパスは 1 つにまとめる
 */
export function referencePaths(body: string): ReferencePath[] {
  const section = bodySection(body, "references");
  if (section === undefined) return [];
  const found = new Map<string, ReferencePath>();
  let fenced = false;
  for (const raw of section.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    // 空白を含むバッククォートの中はコマンドなので空白に置き換え、含まないものは外して語として読む。
    // 置き換えは同じ長さにして、印を探す位置を保つ
    const line = raw
      .replace(URL, (u) => " ".repeat(u.length))
      .replace(CODE_SPAN, (span, inner: string) =>
        /\s/.test(inner) ? " ".repeat(span.length) : ` ${inner} `,
      );
    let dir: string | undefined;
    for (const m of line.matchAll(WORD)) {
      const p = asPath(m[0]);
      if (p === undefined) continue;
      // 括弧の中の斜線のない名前は、前のパスの説明（出力するファイルの名前など）なのでパスとみなさない
      if (!p.includes("/") && insideParens(line.slice(0, m.index))) continue;
      const planned = PLANNED_AFTER.test(line.slice(m.index + m[0].length));
      const candidates = p.includes("/") || dir === undefined ? [p] : [`${dir}${p}`, p];
      if (p.includes("/")) dir = p.slice(0, p.lastIndexOf("/") + 1);
      const prev = found.get(p);
      if (prev) prev.planned ||= planned;
      else found.set(p, { text: p, candidates, planned });
    }
  }
  return [...found.values()];
}

/** References のパスの指摘の 1 件（チケットごと） */
export interface ReferencePathFinding {
  code: "lint_reference_missing";
  ticket: string;
  /** ないパス（書かれたままの語） */
  missing: string[];
  message: string;
}

/** 指摘するチケットの、References から拾ったパス */
export interface TicketReferences {
  id: string;
  paths: ReferencePath[];
}

/** todo・in_progress・review のチケットの References を 1 回ずつ解析する（候補と指摘はこの結果から作る） */
export function openTicketReferences(
  tickets: Iterable<{ id: string; status: string; body: string }>,
): TicketReferences[] {
  const result: TicketReferences[] = [];
  for (const t of tickets) {
    if (OPEN_STATUSES.has(t.status)) result.push({ id: t.id, paths: referencePaths(t.body) });
  }
  return result;
}

/** あるかを調べる先：パスの候補をすべて、重ねずに返す */
export function referencePathCandidates(refs: readonly TicketReferences[]): string[] {
  const all = new Set<string>();
  for (const t of refs) for (const r of t.paths) for (const c of r.candidates) all.add(c);
  return [...all];
}

/**
 * References のパスのうち、どの候補も existing にないものをチケットごとに 1 件にまとめて指摘する。
 * 印（PLANNED_MARK）の付いたパスは指摘しない。existing はリポジトリの最上位からのパスで、ディレクトリは末尾の斜線の有無を問わない
 */
export function referencePathFindings(
  refs: readonly TicketReferences[],
  existing: ReadonlySet<string>,
): ReferencePathFinding[] {
  const has = (p: string) => existing.has(p) || existing.has(p.replace(/\/$/, ""));
  const findings: ReferencePathFinding[] = [];
  for (const t of refs) {
    const missing = t.paths.filter((r) => !r.planned && !r.candidates.some(has)).map((r) => r.text);
    if (missing.length === 0) continue;
    findings.push({
      code: "lint_reference_missing",
      ticket: t.id,
      missing,
      message: `## References names paths that are not in the repository: ${missing.join(", ")}. Fix the path, or write ${PLANNED_MARK} right after a path that the ticket will create`,
    });
  }
  return findings;
}
