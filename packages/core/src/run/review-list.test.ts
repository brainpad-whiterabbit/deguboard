// 見直しの片付いていない指摘の一覧（review-list.ts。RN-11、ADR-036）の読み書きを、一時ディレクトリで直接確かめる。
// 一覧はファイルを読み書きするだけで git を通さないので、データのブランチ（dataDir）の場所だけを用意する。
// どの指摘を残すかの組み合わせは findings.test.ts（keepUnresolved）が確かめ、ここは回の足し引き・消去・壊れたデータの報告を見る
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewFinding } from "../model/run.js";
import { reviewListPath } from "../storage/paths.js";
import {
  dropListedRounds,
  putListedRound,
  readReviewFindings,
  removeReviewList,
  reviewListIssues,
} from "./review-list.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeRepo() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dg-review-list-"));
  dirs.push(root);
  return { dataDir: path.join(root, "data") };
}

const finding = (over: Partial<ReviewFinding>): ReviewFinding => ({
  severity: "light",
  category: "言い回し",
  cause: "implementation",
  file: null,
  line: null,
  reason: "理由",
  fix: null,
  ...over,
});

/** リポジトリが重いとみなす種類 */
const HEAVY = ["設計"];
const T1 = "2026-11-09T01:00:00.000Z";
const T2 = "2026-11-09T02:00:00.000Z";
const T3 = "2026-11-09T03:00:00.000Z";

const listFile = (repo: { dataDir: string }, ticket = "t1") =>
  path.join(repo.dataDir, reviewListPath(ticket));
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
const reasons = (rounds: { findings: { reason: string }[] | null }[] | undefined) =>
  rounds?.map((r) => r.findings?.map((f) => f.reason) ?? null);

describe("見直しの一覧の回を足し引きする（putListedRound・dropListedRounds）", () => {
  it("回を時刻の順に足し、前の回は直さなかった軽い指摘と手直しに渡した指摘だけを残す。同じ時刻の回は置き換え、dropped の時刻の回は外す", async () => {
    const repo = await makeRepo();
    const handed = finding({ reason: "渡した" });
    await putListedRound(repo, "t1", HEAVY, {
      at: T1,
      findings: [
        finding({ severity: "heavy", reason: "重い" }),
        finding({ category: "設計", reason: "重い種類" }),
        finding({ reason: "軽い 1" }),
      ],
    });
    // 最新の回は、重い指摘も含めてすべて残す
    expect(reasons((await readReviewFindings(repo, "t1"))?.rounds)).toEqual([
      ["重い", "重い種類", "軽い 1"],
    ]);

    await putListedRound(repo, "t1", HEAVY, {
      at: T2,
      findings: [finding({ severity: "heavy", reason: "2 回目" })],
      handed: [handed],
    });
    // 前の回になった T1 は、重い指摘を落として軽い指摘だけを残す
    expect(reasons((await readReviewFindings(repo, "t1"))?.rounds)).toEqual([
      ["軽い 1"],
      ["2 回目"],
    ]);

    // 同じ時刻の呼び直しは同じ見直しなので置き換える（回は増えない）
    await putListedRound(repo, "t1", HEAVY, {
      at: T2,
      findings: [finding({ severity: "heavy", reason: "2 回目の書き直し" })],
      handed: [handed],
    });
    expect(reasons((await readReviewFindings(repo, "t1"))?.rounds)).toEqual([
      ["軽い 1"],
      ["2 回目の書き直し"],
    ]);

    // 次の回を置くとき、dropped の時刻の回（T1）を外す。T2 は前の回になり、重い指摘は落ちても手直しに渡した指摘で残る
    await putListedRound(repo, "t1", HEAVY, { at: T3, findings: [] }, [T1]);
    const after = await readReviewFindings(repo, "t1");
    expect(after?.rounds.map((r) => r.at)).toEqual([T2, T3]);
    expect(after?.rounds[0]).toEqual({ at: T2, findings: [], handed: [handed] });
  });

  it("一覧なしの回（数だけ）しか残らなければ、一覧のファイルを作らない", async () => {
    const repo = await makeRepo();
    await putListedRound(repo, "t1", HEAVY, { at: T1, findings: null });
    expect(await exists(listFile(repo))).toBe(false);
    expect(await readReviewFindings(repo, "t1")).toBeUndefined();
  });

  it("dropListedRounds は時刻の合う回だけを外し、外す回がなければ何も書かない。回がなくなればファイルを消す", async () => {
    const repo = await makeRepo();
    await putListedRound(repo, "t1", HEAVY, { at: T1, findings: [finding({ reason: "1" })] });
    await putListedRound(repo, "t1", HEAVY, { at: T2, findings: [finding({ reason: "2" })] });
    // 書き直せば消えるコメントを足し、何も書かなかったことをそれが残ることで確かめる
    const text = `# 目印\n${await readFile(listFile(repo), "utf8")}`;
    await writeFile(listFile(repo), text);

    await dropListedRounds(repo, "t1", HEAVY, []);
    await dropListedRounds(repo, "t1", HEAVY, ["2026-01-01T00:00:00.000Z"]);
    expect(await readFile(listFile(repo), "utf8")).toBe(text);

    await dropListedRounds(repo, "t1", HEAVY, [T1]);
    expect((await readReviewFindings(repo, "t1"))?.rounds.map((r) => r.at)).toEqual([T2]);

    await dropListedRounds(repo, "t1", HEAVY, [T2]);
    expect(await exists(listFile(repo))).toBe(false);
    expect(await readReviewFindings(repo, "t1")).toBeUndefined();
  });
});

describe("チケットの一覧を消す（removeReviewList）", () => {
  it("データのブランチの一覧を消し、ほかのチケットの一覧には触れない", async () => {
    const repo = await makeRepo();
    await putListedRound(repo, "t1", HEAVY, { at: T1, findings: [finding({ reason: "t1" })] });
    await putListedRound(repo, "t2", HEAVY, { at: T1, findings: [finding({ reason: "t2" })] });

    await removeReviewList(repo, "t1");
    expect(await exists(listFile(repo))).toBe(false);
    expect(await readReviewFindings(repo, "t1")).toBeUndefined();
    expect(reasons((await readReviewFindings(repo, "t2"))?.rounds)).toEqual([["t2"]]);
    // 一覧のないチケットを消しても失敗しない
    await removeReviewList(repo, "t3");
  });
});

describe("壊れた一覧の検出（reviewListIssues）と読み飛ばし", () => {
  async function put(repo: { dataDir: string }, ticket: string, text: string) {
    const file = listFile(repo, ticket);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }

  it("読めない・YAML でない・rounds が一覧でない・形の違う回があるファイルを警告にし、形の違う回は飛ばして残りを読む", async () => {
    const repo = await makeRepo();
    // 一覧のディレクトリがなければ何も報告しない
    expect(await reviewListIssues(repo)).toEqual([]);

    await putListedRound(repo, "t1", HEAVY, { at: T1, findings: [finding({ reason: "正しい" })] });
    await put(repo, "t2", "rounds: [\n");
    await put(repo, "t3", "rounds: 1\n");
    await put(
      repo,
      "t4",
      [
        "rounds:",
        `  - at: "${T1}"`,
        "    findings: null",
        `  - at: "${T2}"`,
        "    findings:",
        "      - reason: 読める",
        "    handed: 形が違う",
        "  - findings: []",
        `  - at: "${T3}"`,
        "    findings:",
        "      - reason: 1",
        "",
      ].join("\n"),
    );
    // 読めないファイル（同じ名前のディレクトリ）と、.yaml でないファイル（読まない）
    await mkdir(listFile(repo, "t5"), { recursive: true });
    await writeFile(path.join(path.dirname(listFile(repo)), "memo.txt"), "rounds: [\n");

    const issues = await reviewListIssues(repo);
    expect(issues.map((i) => i.path)).toEqual([
      "reviews/t2.yaml",
      "reviews/t3.yaml",
      "reviews/t4.yaml",
      "reviews/t5.yaml",
    ]);
    expect(issues.every((i) => i.severity === "warning" && i.code === "schema_error")).toBe(true);
    expect(issues[1]?.message).toContain("(rounds is not a list)");
    expect(issues[2]?.message).toContain("(2 of its rounds have a wrong shape)");
    expect(issues[3]?.message).toContain("(cannot read the file)");

    // 読む側は止まらない：壊れたファイルは回なし、形の違う回は飛ばす（形の違う handed は省く）
    expect(await readReviewFindings(repo, "t2")).toBeUndefined();
    expect(await readReviewFindings(repo, "t3")).toBeUndefined();
    expect(await readReviewFindings(repo, "t5")).toBeUndefined();
    expect((await readReviewFindings(repo, "t4"))?.rounds).toEqual([
      { at: T1, findings: null },
      { at: T2, findings: [{ reason: "読める" }] },
    ]);

    // 次に書けば正しい形に戻り、報告が消える
    await putListedRound(repo, "t2", HEAVY, {
      at: T1,
      findings: [finding({ reason: "書き直し" })],
    });
    expect((await reviewListIssues(repo)).map((i) => i.path)).not.toContain("reviews/t2.yaml");
  });
});
