// mise run test:related（scripts/test-related.mjs）が回すテストを、変えたファイルとテストファイルの一覧から選ぶ。
// git もファイルも読まない。振る舞いは test/scripts/related-tests.test.ts が確かめる（t1127）。
// import をたどらず名前だけで選ぶのは、vitest の --changed が import の木をたどると、core のコマンドを 1 つ変えただけで
// CLI・HTTP・画面のテストまで数百本を回し、作業の途中の確かめに数分かかったため。名前で選ばれないテスト（import で
// 関わるもの）は、audit の前とリリースの前の mise run verify:full の全体のテストが見る（dg pr ready が回す verify:fast は、
// git を使うテストのうち関わらないものを回さない）

/**
 * test:related の実行の印に vitest へ渡す環境変数。vitest.workers.ts の isRelatedRun が見てワーカー数を決める。
 * vitest.config.ts は DEGUBOARD_ の変数を外すが DEGUBOARD_TEST_ は残すので、この接頭辞にする
 */
export const RELATED_ENV = "DEGUBOARD_TEST_RELATED";

/** vitest.config.ts の include に当たるテストファイルか */
export function isTestFile(file) {
  return /^packages\/[^/]+\/src\/.+\.test\.tsx?$/.test(file) || /^test\/.+\.test\.ts$/.test(file);
}

/** 名前で対になるテストを探すソースのファイルか（型の宣言だけのファイルは除く） */
function isSourceFile(file) {
  return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(file) && !/\.d\.[mc]?ts$/.test(file);
}

/**
 * 名前では対にできないのにテストが読むファイルと、それを読むテストの対応。ソースでないファイルにも、ソースのファイルにも
 * 使い、ソースのファイルでは名前で対になるテストに足す。
 * guide の本文（guide-*.md）は、readGuide を確かめる core の guide.test.ts、dg guide の snapshot を持つ cli の
 * guide.test.ts、guide の frontmatter から Skill を組み立てる 2 つの skill のテストが読む（t1168。見直しの前の検査が
 * 古い snapshot を見逃したため）。dg next・dg brief のように guide を間接に読むテストは、全体のテストが見る。
 * 画面の文言は、l10n-screens.test.tsx が l10n の表（l10n-en.ts・l10n-core.ts）と主な画面（app.tsx・pages/*.tsx と、
 * 画面から分けて値や文言を決める pages/*.ts）を描いてスナップショット（__snapshots__/l10n-screens.*.txt）と突き合わせる（t1322。t1315 で英語のスナップショットが
 * 古いまま見直しの前の検査を通り、全体の検査で初めて落ちたため。pages/*.ts は t1446）。
 * web の全ソース（テストを除く）は、l10n.test.ts（鍵と訳の表が揃うか・日本語を直書きしないか）と write-commands.test.ts
 * （書き込みのコマンドを呼んでよいファイルか）が読む（t1425。t1412 が web のソースを分けて ready の全体の検査で初めて落ちたため）。
 * core と server のソース（テストを除く）も l10n.test.ts を選ぶ。l10n.test.ts は CORE_MESSAGES の鍵が core と server の
 * ソースの文にあるかを確かめ、エラーや警告の文を変えて訳の表を直し忘れると落ちる。どの文が鍵かはファイル名からわからず、
 * l10n.test.ts は 1 本で数秒なので、core と server の変更ごとに回す。write-commands.test.ts が core から読むのはコマンドの
 * 定義（findCommand）だけで、コマンドの名前や write を変える変更はまれなので、core では選ばず全体のテストに任せる。
 * 文書（CLAUDE.md・README.md・README.ja.md・docs/・guide の本文・Walkthrough の文書）は、check-docs.test.ts が実際のものを
 * 一時ディレクトリに写して lint:docs に通すので、文書だけの変更でも落ちる（ADR の番号や状態の行を期待の値に持つため）。
 * 文書を変えた PR の見直しの前の検査と verify:fast で回るように選ぶ。
 * パスは check-docs.test.ts が写すもの（COPIED）のうちの文書で、揃っていることは related-tests.test.ts が確かめる。
 * 載せたテストがリポジトリにあることは test/scripts/related-tests.test.ts が確かめる
 */
export const DATA_FILE_TESTS = [
  {
    pattern:
      /^(?:CLAUDE\.md|README\.md|README\.ja\.md|docs\/.+|packages\/core\/src\/guide\/[^/]+\.md|packages\/vscode\/media\/walkthrough\/.+)$/,
    tests: ["test/scripts/check-docs.test.ts"],
  },
  {
    pattern: /^packages\/core\/src\/guide\/guide-[^/]+\.md$/,
    tests: [
      "packages/cli/src/guide.test.ts",
      "packages/cli/src/skill.test.ts",
      "packages/core/src/commands/skill-files.test.ts",
      "packages/core/src/guide/guide.test.ts",
    ],
  },
  {
    pattern:
      /^packages\/web\/src\/(?:l10n-en\.ts|l10n-core\.ts|app\.tsx|pages\/[^/]+\.tsx?|__snapshots__\/l10n-screens\.[^/]+\.txt)$/,
    tests: ["packages/web/src/l10n-screens.test.tsx"],
  },
  {
    pattern: /^packages\/web\/src\/.+\.tsx?$/,
    tests: ["packages/web/src/l10n.test.ts", "packages/web/src/write-commands.test.ts"],
  },
  {
    pattern: /^packages\/(?:core|server)\/src\/.+\.ts$/,
    tests: ["packages/web/src/l10n.test.ts"],
  },
];

/** DATA_FILE_TESTS で file を読むテストのうち、リポジトリにあるもの */
function dataFileReaders(file, testSet) {
  return DATA_FILE_TESTS.filter((entry) => entry.pattern.test(file)).flatMap((entry) =>
    entry.tests.filter((test) => testSet.has(test)),
  );
}

/** 拡張子を除いたパス（a/b/foo.ts → a/b/foo） */
function stem(file) {
  return file.replace(/\.[^./]+$/, "");
}

/**
 * 変えたファイル（changed）から回すテストを選ぶ。tests はリポジトリにあるテストファイルの一覧、sources はソースのファイルの
 * 一覧（どちらもルートからの / 区切りのパス）。変えたテストファイルと、変えたソースのファイルと名前で対になるテスト
 * （同じディレクトリの <名前>.test.ts(x)、同じディレクトリの <名前>-*.test.ts(x) のうち名前がより長く一致するソースのないもの、
 * test/ の下の <名前>.test.ts）と、DATA_FILE_TESTS で変えたファイル（ソースのファイルを含む）を読むテストを返す。
 * 名前で対になるテストがないソースのファイルは、DATA_FILE_TESTS でテストを選んでも unpaired に返し、ソースでもテストでもなく
 * DATA_FILE_TESTS でテストを選べないファイル（文書・設定など）は untested に返す。
 * <名前>-*.test.ts(x) を選ぶのは、flow-permission.test.ts のように 1 つのソースのテストを分けたファイルがあるため。
 * 分けたテストは、名前の前半が最も長く一致するソースだけの対に数える。hook-settings.test.ts は hook-settings.ts の対、
 * ticket-claim-again.test.ts は ticket-claim.ts の対なので、hook.ts や ticket.ts では選ばない。短いほうの対にも数えると、
 * ticket.ts に対になるテストがないことを知らせられない（t1543）
 */
export function selectRelatedTests(changed, tests, sources) {
  const testSet = new Set(tests);
  const sourceStems = new Set(sources.filter(isSourceFile).map(stem));
  const selected = new Set();
  const unpaired = [];
  const untested = [];
  for (const file of changed) {
    if (isTestFile(file)) {
      if (testSet.has(file)) selected.add(file);
      continue;
    }
    if (!isSourceFile(file)) {
      // 型の宣言（.d.ts）は型検査が見るので、テストを選べなくても知らせない
      if (/\.d\.[mc]?ts$/.test(file)) continue;
      const readers = dataFileReaders(file, testSet);
      if (readers.length === 0) untested.push(file);
      for (const test of readers) selected.add(test);
      continue;
    }
    const slash = file.lastIndexOf("/");
    const dir = slash === -1 ? "" : file.slice(0, slash + 1);
    const name = file.slice(slash + 1).replace(/\.[^.]+$/, "");
    const paired = tests.filter(
      (test) =>
        test === `${dir}${name}.test.ts` ||
        test === `${dir}${name}.test.tsx` ||
        (test.startsWith("test/") && test.endsWith(`/${name}.test.ts`)) ||
        isSplitTest(test, `${dir}${name}-`, sourceStems),
    );
    // DATA_FILE_TESTS のテストは文言や表の突き合わせで、ソースの振る舞いを確かめるとは限らない。それだけで選ばれたソースも
    // 名前で対になるテストがないと知らせる（t1399。config-list.tsx が l10n-screens.test.tsx だけで選ばれ、振る舞いの
    // テストが見直しの前の検査で回らないことに気づけなかったため）
    if (paired.length === 0) unpaired.push(file);
    for (const test of [...paired, ...dataFileReaders(file, testSet)]) selected.add(test);
  }
  return { tests: [...selected].sort(), unpaired, untested };
}

/**
 * test:related が「回す・知らせる・何もしない」のどれにするかを決める。changed は分岐点からの差分と未追跡のファイル
 * （消したファイルを含む）、files は今あるファイル（追跡しているものと未追跡のもの）の一覧。消したファイルは回せないので、
 * files にない changed を外してから選ぶ。messages は標準エラーに 1 行ずつ出す知らせで、tests が空なら vitest を起動せずに
 * 成功で終わる。振る舞いは test/scripts/related-tests.test.ts が確かめる（t1132）
 */
export function planRelatedRun(changed, files) {
  const present = new Set(files);
  const selected = selectRelatedTests(
    changed.filter((file) => present.has(file)),
    files.filter(isTestFile),
    files.filter(isSourceFile),
  );
  const messages = [];
  if (selected.unpaired.length > 0) {
    messages.push(
      `test:related: no name-paired test for ${selected.unpaired.join(", ")} (the full tests in mise run verify:full, run before the audit and before a release, cover them)`,
    );
  }
  if (selected.untested.length > 0) {
    messages.push(
      `test:related: no test selected for ${selected.untested.join(", ")} (neither source nor test files; the full tests in mise run verify:full, run before the audit and before a release, cover any test that reads them)`,
    );
  }
  if (selected.tests.length === 0) messages.push("test:related: no related tests to run");
  return { tests: selected.tests, messages };
}

/** dg config show を読めないときに比べる相手 */
export const FALLBACK_BASE_REF = "origin/main";

/**
 * 比べる相手（<git.remote>/<git.base_branch>）を `dg --json config show` の出力から決める。config を変えた repo で
 * origin/main と比べ続けないように config から読む（t1168）。出力が読めないとき（dg を build していないなど）は
 * FALLBACK_BASE_REF と比べ、そのことを message で知らせる。label は message の頭に付けるタスクの名前
 * @param {string | undefined} output
 * @param {string} [label]
 * @returns {{ ref: string, message?: string }}
 */
export function resolveBaseRef(output, label = "test:related") {
  try {
    const git = JSON.parse(output ?? "").data?.git;
    if (isName(git?.remote) && isName(git?.base_branch)) {
      return { ref: `${git.remote}/${git.base_branch}` };
    }
  } catch {
    // 読めない出力は下の FALLBACK_BASE_REF に落とす
  }
  return {
    ref: FALLBACK_BASE_REF,
    message: `${label}: cannot read git.remote and git.base_branch from dg config show (run mise run build); comparing with ${FALLBACK_BASE_REF}`,
  };
}

/** 空でない文字列か */
function isName(value) {
  return typeof value === "string" && value !== "";
}

/**
 * test が prefix（<名前>-）で始まる同じディレクトリの <名前>-*.test.ts(x) で、名前がより長く一致するソース
 * （同じ名前か、- の区切りまでの前半が同じ）がないか
 */
function isSplitTest(test, prefix, sourceStems) {
  const match = /^(.+)\.test\.tsx?$/.exec(test);
  if (!match || !test.startsWith(prefix)) return false;
  const testStem = match[1];
  if (testStem.slice(prefix.length).includes("/")) return false;
  return ![...sourceStems].some(
    (source) => source.startsWith(prefix) && `${testStem}-`.startsWith(`${source}-`),
  );
}
