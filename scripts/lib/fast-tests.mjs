// mise run verify:fast のテストの段（scripts/test-fast.mjs）が回すテストを選ぶ。git を使うテストの見分け方の正本はこのファイル。
// git もファイルも読まない（ファイルの中身は read で受け取る）。振る舞いは test/scripts/fast-tests.test.ts が確かめる。
//
// マージ時の検査を速くするため、git を使うテストは、変えたファイルに関わる分と E2E だけを回す。git を使うテストは
// 件数では 3 分の 1 ほどでも、時間のほとんどを占める（2027-01-01 に 248 ファイルを 1 回測ると、git を呼んだ 85 ファイルが
// ファイルごとの時間の合計の 9 割）。回さなかった分は、audit の前とリリースの前の mise run verify:full が見る。
//
// 見分けは、ファイルの字面に git を使う印があるかで決める。外すのは印があるテストだけで、印がないテストと、字面から
// 決められないテストは回す。見分けを誤ったときに、回すべきテストが黙って抜けるのでなく、遅くなる側へ倒すため。
// - git を使う（git）：git の fixture（GIT_HELPERS）を、直接か、テスト用の補助のファイルを通して import する。または、
//   テストか補助のファイルが node:child_process を import し、"git" を 1 つ目の引数にした呼び出しを持つ
// - 見分けられない（unknown）：上の印はないが、子プロセスを起こす（node:child_process を import する。子が dg や
//   スクリプトなら、その中で git を呼ぶかは字面から分からない）、補助のファイルの import を解決できない、import() の先が
//   文字列でない、ファイルを読めない、のどれか
// - git なし（none）：どちらでもない。製品コードの import はたどらないので、fixture を使わずに製品コードの git の呼び出しを
//   直に動かすテストはここに入る（回る側なので、抜けはしない）
// たどるのは、テストからの相対 import のうち、テスト用のファイル（packages/<名前>/test/ と test/ の下）だけ。製品コード
// （packages/<名前>/src/）をたどらないのは、core のコマンドのほとんどが git のモジュールを import していて、たどると
// git を呼ばない判定のテストまで「git を使う」に入り、回すべきテストが抜けるため。
// コメントは読む前に外す。コメントの中の import や "git" を印と読むと、git を使わないテストを外してしまうため

/** git を使うテストが通る、テスト用の補助のファイル。製品コードの runGit で git を呼ぶので、字面の印では見分けられない */
export const GIT_HELPERS = ["packages/core/test/helpers/git-fixture.ts"];

/** いつも回す E2E のテストか */
export function isE2eTest(file) {
  return file.startsWith("test/e2e/");
}

/** 相対 import をたどる、テスト用のファイルか（製品コードの packages/<名前>/src/ の外にある test/ の下） */
function isTestSupport(file) {
  return /^(?:packages\/[^/]+\/)?test\//.test(file);
}

/** コメントを外す。文字列の中の // も外れるが、印を見落とす側（回す側）にしか倒れない */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/** a/b/../c と ./ を畳んだ、ルートからの / 区切りのパス。ルートの外へ出たら undefined */
function normalize(file) {
  const parts = [];
  for (const part of file.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/**
 * text の import を読む。型だけの import（import type）は動かないので数えない。
 * @returns {{ specifiers: string[], dynamic: boolean }} dynamic は、先が文字列でない import() があるか
 */
function readImports(text) {
  const specifiers = [];
  for (const match of text.matchAll(
    /\b(?:import|export)\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
  )) {
    if (match[1] === undefined) specifiers.push(match[2]);
  }
  for (const match of text.matchAll(/\bimport\s*\(?\s*["']([^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  return { specifiers, dynamic: /\bimport\s*\(\s*[^"'\s)]/.test(text) };
}

/** import の指定（./x.js など）が指す、今あるファイル。なければ undefined */
function resolveImport(from, specifier, read) {
  const slash = from.lastIndexOf("/");
  const base = normalize(`${slash === -1 ? "" : from.slice(0, slash)}/${specifier}`);
  if (base === undefined) return undefined;
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    base.replace(/\.mjs$/, ".mts"),
    `${base}.ts`,
    `${base}/index.ts`,
  ];
  return candidates.find((candidate) => read(candidate) !== undefined);
}

/**
 * テストファイル 1 つが git を使うかを、字面から見分ける。read はルートからの / 区切りのパスを受けて中身を返し、
 * ファイルがなければ undefined を返す。reason は見分けた根拠（英語。--list で人とエージェントが読む）
 * @param {string} test
 * @param {(file: string) => string | undefined} read
 * @returns {{ kind: "git" | "unknown" | "none", reason: string }}
 */
export function classifyTest(test, read) {
  const seen = new Set([test]);
  const queue = [test];
  /** @type {string | undefined} */
  let unknown;
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.pop());
    if (GIT_HELPERS.includes(file)) {
      return { kind: "git", reason: `imports the git fixture ${file}` };
    }
    const raw = read(file);
    if (raw === undefined) {
      unknown ??= `cannot read ${file}`;
      continue;
    }
    const text = stripComments(raw);
    const { specifiers, dynamic } = readImports(text);
    if (specifiers.some((specifier) => /^(?:node:)?child_process$/.test(specifier))) {
      if (/\(\s*["'`]git["'`]\s*[,)]/.test(text)) {
        return { kind: "git", reason: `${file} starts git as a child process` };
      }
      unknown ??= `${file} starts a child process`;
    }
    if (dynamic) unknown ??= `${file} has an import() whose target is not a string`;
    for (const specifier of specifiers) {
      if (!specifier.startsWith(".")) continue;
      const slash = file.lastIndexOf("/");
      const target = normalize(`${slash === -1 ? "" : file.slice(0, slash)}/${specifier}`);
      // ルートの外と製品コードはたどらない
      if (target === undefined || !isTestSupport(target)) continue;
      const resolved = resolveImport(file, specifier, read);
      if (resolved === undefined) {
        unknown ??= `cannot resolve ${specifier} imported by ${file}`;
      } else if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return unknown === undefined
    ? { kind: "none", reason: "no sign of git" }
    : { kind: "unknown", reason: unknown };
}

/**
 * verify:fast が回すテストを決める。tests は vitest が回すテストファイルの一覧、related は変えたファイルに関わるテスト
 * （scripts/lib/related-tests.mjs の planRelatedRun が選んだもの）。git を使うと見分けたテストは、E2E か related のときだけ回す。
 * git なしと、見分けられないテストはすべて回す。
 * groups は、tests の全部を 1 つずつどれかに分けたもの（--list と知らせの行が使う）：
 * none（git なし）・unknown（見分けられない）・e2e・related（git を使い、変えたファイルに関わる）は回し、skipped は回さない
 * @param {string[]} tests
 * @param {string[]} related
 * @param {(file: string) => string | undefined} read
 */
export function planFastRun(tests, related, read) {
  const relatedSet = new Set(related);
  /** @type {Record<"none" | "unknown" | "e2e" | "related" | "skipped", { file: string, reason: string }[]>} */
  const groups = { none: [], unknown: [], e2e: [], related: [], skipped: [] };
  for (const file of tests.toSorted()) {
    const { kind, reason } = classifyTest(file, read);
    // E2E は git を使うかによらず回すので、先に分ける
    const group = isE2eTest(file)
      ? "e2e"
      : kind !== "git"
        ? kind
        : relatedSet.has(file)
          ? "related"
          : "skipped";
    groups[group].push({ file, reason });
  }
  const run = [...groups.none, ...groups.unknown, ...groups.e2e, ...groups.related]
    .map((entry) => entry.file)
    .sort();
  const message =
    `verify:fast: running ${run.length} of ${tests.length} test files ` +
    `(${groups.none.length} without git, ${groups.unknown.length} that cannot be told apart, ` +
    `${groups.e2e.length} E2E, ${groups.related.length} using git and related to the changed files); ` +
    `skipping ${groups.skipped.length} that use git and are not related ` +
    `(mise run verify:full runs them; node scripts/test-fast.mjs --list names each file)`;
  return { run, groups, message };
}
