// フレーム「案内の実行」（test/viewpoints.yaml の guidance-run）のテスト用：エラーや警告の文が示すコマンドを、文から取り出して動かす。
// テストにコマンドを書き写すと、文のコマンドが変わっても（引用符が抜けても）テストは通り続けるので、動かす語は文から取る。
// テストが渡すのは、どのコマンドかを選ぶ先頭の語（start）と、人が埋める所（<branch> など）に入れる値だけ

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface ShownOptions {
  /**
   * 人が埋める所（文の中の <branch> のような山括弧の語）に入れる値。キーは山括弧ごと書く。値は 1 つの引数として渡る
   * （人がシェルに合わせて囲んで打つのと同じ）。文にある所を埋めなければ落ち、文にない所を渡しても落ちる
   */
  fill?: Record<string, string>;
  /**
   * コマンドの後に、区切りの記号なしで続く地の文の始まり（"git pull origin main in the worktree of main" の " in the worktree of"）。
   * 地の文とコマンドの境目は機械では決められないので、要る文だけテストが渡す。文になければ落ちる
   */
  until?: string;
}

/** 引用符の外でコマンドを終える記号。「.」と「:」は、後ろが空白か文の終わりのときだけ（パスやブランチ名の中のものは終わりにしない） */
const ENDS = new Set(["(", ")", ",", ";", "\n"]);

/** 引用符の外にあると、シェルが語のまま渡さない文字（展開・置き換え・つなぎ・リダイレクト・ワイルドカード）。あれば落とす */
const SPECIAL = new Set(["$", "`", "|", "&", "<", ">", "*", "?", "~", "!", "#", "\\", "{", "}"]);

/** 人が埋める所（<branch>・<remote|local>・<message by the repository's convention>） */
const PLACEHOLDER = /<[^<>]+>/g;

/** 埋める所の代わりに置く語（シェルがそのまま渡す字だけ）。語に分けた後で値に置き換える */
const slot = (i: number) => `__FILL_${i}__`;

/**
 * from から始まるコマンドの終わりを探し、コマンドの文字列を返す。引用符の中は終わりにも特別な文字にも数えない。
 * 閉じていない引用符と、引用符の外の特別な文字（SPECIAL）は落とす：そのまま打つとシェルが別の意味に読む
 */
function spanFrom(text: string, from: number, until: string | undefined): string {
  let quote: "'" | '"' | null = null;
  let end = text.length;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (quote === '"' && (c === "$" || c === "`" || c === "\\"))
        throw new Error(
          `二重引用符の中に、シェルが展開する ${c} がある：${text.slice(from, i + 1)}`,
        );
      continue;
    }
    // shellQuote は ' を '\'' でつなぐ。引用符の外の \' は 1 文字の ' として読む
    if (c === "\\" && text[i + 1] === "'") {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    const next = text[i + 1];
    const atSentenceEnd = (c === "." || c === ":") && (next === undefined || /\s/.test(next));
    if (ENDS.has(c) || atSentenceEnd || (until !== undefined && text.startsWith(until, i))) {
      end = i;
      break;
    }
    if (SPECIAL.has(c))
      throw new Error(
        `引用符の外に、シェルがそのまま渡さない ${c} がある：${text.slice(from, i + 1)}`,
      );
  }
  if (quote !== null) throw new Error(`引用符が閉じていない：${text.slice(from)}`);
  if (until !== undefined && !text.startsWith(until, end))
    throw new Error(`コマンドの後に「${until}」が続いていない：${text.slice(from, end)}`);
  return text.slice(from, end).trim();
}

/** コマンドの文字列を、シェル（sh）が読むとおりの語の列にする。語の分け方と引用符の外し方は、自前で書かずに sh に任せる */
async function wordsOf(command: string): Promise<string[]> {
  // set -f：ワイルドカードを広げない（引用符の外のものは spanFrom が落としている）。語は NUL で区切って受け取る
  const script = 'set -f; eval "set -- $1"; printf "%s\\0" "$@"';
  const { stdout } = await exec("sh", ["-c", script, "sh", command]);
  return stdout.split("\0").slice(0, -1);
}

/**
 * text（エラーの message と detail、警告など）から、start で始まるコマンドを取り出し、シェルが読む語の列にして返す。
 * 落ちるとき：start で始まるコマンドが文にない・同じ start の違うコマンドが 2 つ以上ある（どれを動かすか決められない）・
 * 引用符が閉じていない・引用符の外にシェルが別の意味に読む文字がある・埋める所と fill が合わない
 */
export async function shownCommand(
  text: string,
  start: string,
  opts: ShownOptions = {},
): Promise<string[]> {
  const spans = new Set<string>();
  for (let at = text.indexOf(start); at !== -1; at = text.indexOf(start, at + 1)) {
    // 語の途中（"dg sync" の中の "g sync"、"forgit push"）と、start の後に語が続くもの（"git push" に対する "git pushed"）は数えない
    const before = at === 0 ? " " : text[at - 1]!;
    const after = text[at + start.length];
    if (/[\w-]/.test(before) || (after !== undefined && /[\w-]/.test(after))) continue;
    const holders: string[] = [];
    // 埋める所は、終わりを探す前に代わりの語にする（< と > を特別な文字として落とさないため）
    const replaced = text.slice(at).replace(PLACEHOLDER, (holder) => {
      holders.push(holder);
      return slot(holders.length - 1);
    });
    const span = spanFrom(replaced, 0, opts.until);
    // コマンドの中に残った代わりの語だけを、埋める所に戻す（コマンドより後ろの文の <...> は関係ない）
    spans.add(span.replace(/__FILL_(\d+)__/g, (_, i: string) => holders[Number(i)]!));
  }
  if (spans.size === 0) throw new Error(`「${start}」で始まるコマンドが文にない：\n${text}`);
  if (spans.size > 1)
    throw new Error(
      `「${start}」で始まるコマンドが ${spans.size} 通りある（start を長くして選ぶ）：\n${[...spans].join("\n")}`,
    );
  const [span] = [...spans] as [string];
  const fill = opts.fill ?? {};
  const holders = [...new Set(span.match(PLACEHOLDER) ?? [])];
  const unfilled = holders.filter((h) => !(h in fill));
  if (unfilled.length > 0)
    throw new Error(`埋める所 ${unfilled.join(" ")} の値を渡していない：${span}`);
  const unused = Object.keys(fill).filter((k) => !holders.includes(k));
  if (unused.length > 0) throw new Error(`埋める所 ${unused.join(" ")} がコマンドにない：${span}`);
  const words = await wordsOf(span.replace(PLACEHOLDER, (holder) => slot(holders.indexOf(holder))));
  return words.map((word) =>
    word.replace(/__FILL_(\d+)__/g, (_, i: string) => fill[holders[Number(i)]!]!),
  );
}

/** 動かした結果。dg は --json の出力を読んだもの、git は終了コードと出力 */
export interface Runners {
  /** dg の引数（先頭の "dg" を除いた語）を動かす。テストが、入口（CLI）と呼んだ場所・利用者を決めて渡す */
  dg: (args: string[]) => Promise<unknown>;
  /** git を動かす場所（文が「in the worktree of main」のように言う場所。-C を持つコマンドは、ここに関わらず -C の先で動く） */
  cwd: string;
}

/**
 * 取り出した語の列を動かす。先頭の語が git なら cwd で git を（シェルを通さず、語の列のまま）、dg なら渡された dg を動かす。
 * ほかのコマンドと、git の失敗は落とす。エディタを開く git（rebase --continue・マージのメッセージ）は、開かずに既定の文を使わせる
 */
export async function runShown(words: string[], runners: Runners): Promise<unknown> {
  const [head, ...args] = words;
  if (head === "dg") return runners.dg(args);
  if (head !== "git")
    throw new Error(`git でも dg でもないコマンドは動かせない：${words.join(" ")}`);
  return exec("git", args, {
    cwd: runners.cwd,
    env: { ...process.env, GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" },
  });
}
