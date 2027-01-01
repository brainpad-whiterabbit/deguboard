// mise run lint:viewpoints（scripts/check-viewpoints.mjs）が、test/viewpoints.yaml の観点・コンテナ・テストタイプ・フレームと、
// 要件の ID・テストファイルの対応の食い違いを見つける。ファイルは読まず、中身と一覧を受け取る。
// 項目の意味は test/viewpoints.yaml の先頭のコメント、振る舞いは test/scripts/viewpoints.test.ts が確かめる（t1606）。
// 観点そのものが足りているかは機械では分からないので見ない。まだテストを移していないフレームと、フレームに入れていない
// テストファイルと、わざとどの観点にも書かない要件は、食い違いにせず数と ID だけを返す
import { LineCounter, isMap, isScalar, isSeq, parse, parseDocument } from "yaml";
import { isTestFile } from "./related-tests.mjs";

/** フレームに対応させるテストファイルか（全体のテストに、mise run test が回さない画面と VS Code の実機のテストを足したもの） */
export function isFrameTestFile(file) {
  return (
    isTestFile(file) ||
    /^test\/layout\/.+\.layout\.ts$/.test(file) ||
    /^test\/vscode\/.+\.vscode\.ts$/.test(file)
  );
}

/** docs/requirements.md が定義する要件の ID（箇条書きの「- XX-N」。scripts/check-docs.mjs と同じ読み方） */
function requirementIdsOf(text) {
  return new Set([...text.matchAll(/^- ([A-Z]{2,3}-\d+)(?![0-9])/gm)].map((m) => m[1]));
}

/**
 * 観点の ID と、フレームごとの観点とテストファイルを読む（mise run test:related がテストを足すのに使う）。
 * 形の食い違いは checkViewpoints が見つけるので、ここでは一覧でない項目を空とみなす。YAML として読めなければ投げる
 */
export function readFrames(text) {
  const data = parse(text);
  const list = (value) => (Array.isArray(value) ? value.map(String) : []);
  return {
    viewpoints: Object.keys(data?.viewpoints ?? {}),
    frames: Object.entries(data?.frames ?? {}).map(([id, frame]) => ({
      id,
      viewpoints: list(frame?.viewpoints),
      tests: list(frame?.tests),
    })),
  };
}

/** 食い違い（行の順）と、落とさずに知らせる数と ID を返す */
export function checkViewpoints({ text, requirementsText, testFiles }) {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const findings = [];
  const report = (offset, message) => {
    findings.push({ line: Math.max(lines.linePos(offset ?? 0).line, 1), message });
  };
  const requirementIds = requirementIdsOf(requirementsText);
  const tests = new Set(testFiles);
  const usedRequirements = new Map();
  const usedTests = new Set();
  let framesWithoutTests = 0;
  const result = () => ({
    findings: findings.sort((a, b) => a.line - b.line),
    unassignedTests: [...tests].filter((file) => !usedTests.has(file)).sort(),
    framesWithoutTests,
    unassignedRequirements: [...requirementIds].filter((id) => !usedRequirements.has(id)),
  });

  if (doc.errors.length > 0) {
    for (const error of doc.errors) report(error.pos[0], `YAML として読めない（${error.message}）`);
    return result();
  }

  /** 最上位の項目を { id, at, node } の並びで読む */
  const section = (key) => {
    const node = doc.get(key, true);
    if (!isMap(node)) {
      report(node?.range?.[0], `${key} がないか、キーと値の組でない`);
      return [];
    }
    return node.items.flatMap((pair) => {
      const id = String(pair.key);
      const at = pair.key.range[0];
      if (isMap(pair.value)) return [{ id, at, node: pair.value }];
      report(at, `${key} の ${id} の中身が、項目と値の組でない`);
      return [];
    });
  };
  /** 一覧の項目を { value, at } の並びで読む */
  const list = (entry, key) => {
    const node = entry.node.get(key, true);
    if (!isSeq(node)) {
      report(node?.range?.[0] ?? entry.at, `${entry.id} の ${key} がないか、一覧でない`);
      return [];
    }
    return node.items.map((item) => ({
      value: isScalar(item) ? String(item.value) : String(item),
      at: item.range?.[0] ?? entry.at,
    }));
  };

  const viewpoints = new Map();
  for (const entry of section("viewpoints")) {
    const requirements = list(entry, "requirements");
    for (const { value, at } of requirements) {
      if (!requirementIds.has(value)) {
        report(at, `観点 ${entry.id} が指す要件 ${value} が docs/requirements.md にない`);
      }
      const first = usedRequirements.get(value);
      if (first === undefined) usedRequirements.set(value, entry.id);
      else {
        report(at, `要件 ${value} が観点 ${first} と ${entry.id} にある（主に当たる 1 つに書く）`);
      }
    }
    const hasChecks = Boolean(entry.node.get("checks"));
    if (isSeq(entry.node.get("requirements", true)) && hasChecks === requirements.length > 0) {
      report(
        entry.at,
        hasChecks
          ? `観点 ${entry.id} に requirements と checks の両方がある（checks は requirements が空のときだけ書く）`
          : `観点 ${entry.id} の requirements が空なのに checks がない`,
      );
    }
    viewpoints.set(entry.id, { at: entry.at, noFrames: entry.node.get("no_frames_yet") === true });
  }

  /** 観点の一覧を読み、ない観点を指摘して、ある観点だけを返す */
  const knownViewpoints = (entry, label) =>
    list(entry, "viewpoints").filter(({ value, at }) => {
      if (viewpoints.has(value)) return true;
      report(at, `${label} ${entry.id} が指す観点 ${value} がない`);
      return false;
    });

  /** フレームの入れ物（コンテナとテストタイプ）。framed は、入っているフレームに出てくる観点 */
  const readHolders = (key, label) =>
    new Map(
      section(key).map((entry) => {
        const held = knownViewpoints(entry, label);
        return [entry.id, { id: entry.id, label, held, framed: new Set() }];
      }),
    );
  const holders = {
    container: readHolders("containers", "コンテナ"),
    test_type: readHolders("test_types", "テストタイプ"),
  };

  const framed = new Set();
  for (const entry of section("frames")) {
    const keys = ["container", "test_type"].filter((key) => entry.node.has(key));
    if (keys.length !== 1) {
      report(entry.at, `フレーム ${entry.id} に container と test_type のどちらか一方だけを書く`);
    }
    const parents = keys.flatMap((key) => {
      const id = String(entry.node.get(key));
      const holder = holders[key].get(id);
      if (holder) return [holder];
      const label = key === "container" ? "コンテナ" : "テストタイプ";
      report(
        entry.node.get(key, true)?.range?.[0] ?? entry.at,
        `フレーム ${entry.id} が指す${label} ${id} がない`,
      );
      return [];
    });
    for (const { value, at } of knownViewpoints(entry, "フレーム")) {
      framed.add(value);
      for (const parent of parents) {
        parent.framed.add(value);
        if (!parent.held.some((item) => item.value === value)) {
          report(
            at,
            `フレーム ${entry.id} が使う観点 ${value} を、${parent.label} ${parent.id} が受け持っていない`,
          );
        }
      }
    }
    const files = list(entry, "tests");
    if (files.length === 0) framesWithoutTests++;
    for (const { value, at } of files) {
      usedTests.add(value);
      if (!tests.has(value)) {
        report(at, `フレーム ${entry.id} が指すテストファイル ${value} がない`);
      }
    }
  }

  for (const map of Object.values(holders)) {
    for (const { id, label, held, framed: inFrames } of map.values()) {
      for (const { value, at } of held) {
        if (viewpoints.get(value).noFrames || inFrames.has(value)) continue;
        report(at, `${label} ${id} が受け持つ観点 ${value} が、${id} のどのフレームにも出てこない`);
      }
    }
  }
  for (const [id, viewpoint] of viewpoints) {
    if (viewpoint.noFrames && framed.has(id)) {
      report(
        viewpoint.at,
        `観点 ${id} を使うフレームがあるのに no_frames_yet が残っている（消す）`,
      );
    }
  }
  return result();
}
