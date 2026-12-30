// mise run check:exports（scripts/check-exports.mjs）の判定。宣言したファイルの外から使わない関数と定数の export を見つける（t1527）。
// 同じ指摘が見直しのたびに繰り返し出たので、見直しの前に機械で落とす。
//
// 見るのは packages/ の下の .ts・.tsx（テストの *.test.ts(x) と型だけの *.d.ts を除く）の、行頭の
// `export function`・`export async function`・`export const`（let・var も同じ）と、from のない `export { 名前 }` の名前。
// 型（type・interface）・class・enum・export default・再 export（`export … from`）は見ない。
// 型は消しても実行する中身が変わらず、export default は vite・vitest の設定のように道具が読むため。
// 分割代入の export（`export const { a, b } = …`・`export const [a, b] = …`）の名前も見ない（使わなくても指摘が漏れるだけ）。
//
// 「使っている」は、名前がほかのファイル（渡したファイルのすべて。テスト・scripts・設定も含む）に語として出てくること。
// 構文は読まない。開発用の依存を足さず、数百のファイルを 1 秒かけずに見るため。そのぶん次を受け入れる。
// - 同じ名前がほかのファイルの別のものとして出てくると見落とす（指摘が漏れるだけで、誤った指摘にはならない）
// - テストのファイルに名前が出るものは使っているとみなす（テストだけが使う export は指摘しない）
// - 入口のファイルが名前を挙げて再 export するもの（`export { 名前 } from`）は、名前が出るので使っているとみなす。
//   `export * from` は名前が出ないので、それだけでは使っているとみなさない
//
// コメントの中にだけ名前が出る場合は使っているとみなさない。ただし外すのは、行がコメントで始まる行
// （`//`・`/*`・JSDoc の `*`）だけにする。JSDoc の {@link 名前} や説明の文が名前を挙げるだけの export を
// 見落とさないため（2026-12-30 の時点で、行のコメントを外すと指摘が 6 件増えた）。
// コードの後ろに続くコメント（`x(); // 名前`）は外さない。文字列の中の `//`（URL など）をコメントと読み違えて、
// 使っている export を誤って指摘すると検査が通らなくなるため。こちらは見落とす側に倒す。
// コメントで始まるように見える行が、テンプレートリテラルの中身のこともある（`* ${名前}` の箇条書きなど）。そこで、
// そういう行でも `${` から行末までは外さない（本当のコメントの中の `${` の後ろの名前も使用に数え、見落とす側に倒す）。
// 残る誤った指摘は、コメントの印で始まるコードの行（行頭が `*` の計算式やジェネレーターのメソッド、`/* … */` や
// 塊のコメントを閉じる `*/` の後ろに続くコード）だけで名前を使う export。書式（mise run format）が計算式の `*` を
// 行末に寄せるなど、ふだんは現れない形なので受け入れる。当たったら、名前を別の行に出す
//
// 名前で呼ばれるので外から使う語が出てこない export（VS Code が呼ぶ拡張の activate など）は、理由つきの例外に書く。
// 例外が指す export が消えたか、ほかのファイルが使うようになったら、要らなくなった例外として指摘する

const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".cjs"];
const IDENT = "[A-Za-z_$][\\w$]*";
const DECLARATION = new RegExp(
  `^export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|var)\\s+(${IDENT})`,
);
// from のない `export { a, b as c };`。1 行に収まるものだけを見る（複数行のものはこのリポジトリになく、書式も 1 行に寄せる）
const LOCAL_LIST = /^export\s*\{([^}]*)\}\s*;?\s*$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

/** 名前が出てくるかを見るファイルか（コードの拡張子） */
export function isCodeFile(file) {
  return CODE_EXTS.some((ext) => file.endsWith(ext));
}

/** export を調べるファイルか（packages/ の下の .ts・.tsx。テストと .d.ts を除く） */
function isTargetFile(file) {
  return (
    file.startsWith("packages/") &&
    /\.tsx?$/.test(file) &&
    !/\.test\.tsx?$/.test(file) &&
    !file.endsWith(".d.ts")
  );
}

/** コメントで始まる行を、`${` から後ろだけにした行（`${` がなければ空。行番号は保つ） */
function codeLines(text) {
  return text.split("\n").map((line) => {
    if (!COMMENT_LINE.test(line)) return line;
    const start = line.indexOf("${");
    return start === -1 ? "" : line.slice(start);
  });
}

/** ファイルが export する関数と定数（名前・行・from のない一覧での export か） */
function exportedValues(text) {
  const found = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const declared = DECLARATION.exec(lines[i]);
    if (declared) {
      found.push({ name: declared[1], line: i + 1, list: false });
      continue;
    }
    const list = LOCAL_LIST.exec(lines[i]);
    if (!list) continue;
    for (const part of list[1].split(",")) {
      const item = part.trim();
      if (item === "" || item.startsWith("type ")) continue;
      // `a as b` は外から b で呼ぶ
      const name = item.split(/\s+as\s+/).pop();
      if (new RegExp(`^${IDENT}$`).test(name)) found.push({ name, line: i + 1, list: true });
    }
  }
  return found;
}

/**
 * files（リポジトリの根からのパス → 本文）から、ほかのファイルが使わない関数と定数の export と、要らなくなった例外を返す。
 * checked は調べた export の数
 */
export function findUnusedExports(files, exceptions) {
  // 語 → その語が（codeLines が残す所に）出てくるファイル。2 つあれば、宣言したファイルの外にも出てくる
  const users = new Map();
  const lined = new Map();
  for (const [file, text] of files) {
    if (!isCodeFile(file)) continue;
    const lines = codeLines(text);
    lined.set(file, lines);
    for (const word of new Set(lines.join("\n").match(new RegExp(IDENT, "g")) ?? [])) {
      const list = users.get(word);
      if (list === undefined) users.set(word, [file]);
      else if (list.length < 2) list.push(file);
    }
  }

  const unused = [];
  let checked = 0;
  for (const [file, text] of files) {
    if (!isTargetFile(file)) continue;
    for (const { name, line, list } of exportedValues(text)) {
      checked++;
      if ((users.get(name) ?? []).some((user) => user !== file)) continue;
      // ファイルの中で使っているか：宣言の 1 回（一覧での export は宣言と一覧の 2 回）より多く出てくるか
      const pattern = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
      const count = (lined.get(file) ?? []).join("\n").match(pattern)?.length ?? 0;
      unused.push({ file, name, line, usedInFile: count > (list ? 2 : 1) });
    }
  }

  const isExcepted = (found) =>
    exceptions.some((e) => e.file === found.file && e.name === found.name);
  return {
    checked,
    findings: unused.filter((found) => !isExcepted(found)),
    staleExceptions: exceptions.filter(
      (e) => !unused.some((found) => found.file === e.file && found.name === e.name),
    ),
  };
}
