// mise run retro:metrics -- <S>：config の retro.perspectives の定義済みの指標を、<S> とその前の閉じた回（最大 3 回）について計算し、
// 各回の値に評価（A / B / C、基準がないか未計測なら —）と参考の印（分母が小さい cannot_judge・後で増える provisional）を付け、
// 印のない値から出した観点の評価と合わせて JSON で出す（t1275・t1282・t1293。振り返りで使う規則は dg guide retro に
// 差し込む補足にある）。ここは dg --json と gh の出力を読むだけの入口で、計算・評価・対象外の判定は scripts/lib/retro-metrics.mjs の
// 純粋な関数がする。dg と、計算が前提にする推薦の指標の定義の文（retro-recommended.ts）は、この checkout のビルド済みの dist を使う

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  computeRetroMetrics,
  expectedDefinitions,
  GH_METRICS,
  ghUsability,
  outOfScopeReason,
  selectIterations,
} from "./lib/retro-metrics.mjs";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dgBin = path.join(root, "packages", "cli", "bin", "dg.js");

const target = process.argv[2];
if (!target) {
  console.error(
    "retro-metrics: give the target Iteration (for example: mise run retro:metrics -- s47)",
  );
  process.exit(1);
}

// 推薦の指標はビルド済みの core から読む。dist がなければ、何が足りないかを 1 行で出して止める
const recommendedPath = path.join(
  root,
  "packages",
  "core",
  "dist",
  "model",
  "retro-recommended.js",
);
/** @type {Record<string, string>} */
let expected;
try {
  const { RECOMMENDED_RETRO_METRICS } = await import(pathToFileURL(recommendedPath).href);
  expected = expectedDefinitions(RECOMMENDED_RETRO_METRICS);
} catch {
  console.error(
    `retro-metrics: ${path.relative(root, recommendedPath)} could not be read (build first with mise run setup)`,
  );
  process.exit(1);
}

/** dg --json <args> の data を返す。失敗したら null（その値を使う指標が未計測になる） */
async function dg(/** @type {string[]} */ args) {
  try {
    const { stdout } = await run(process.execPath, [dgBin, "--json", ...args], {
      cwd: root,
      maxBuffer: 256 * 1024 * 1024,
    });
    const out = JSON.parse(stdout);
    return out.ok ? out.data : null;
  } catch {
    return null;
  }
}

/** gh を使えるか（判定は ghUsability）。review.mode が local なら gh auth status も呼ばない */
async function ghState(/** @type {string | undefined} */ reviewMode) {
  if (reviewMode === "local") return ghUsability(reviewMode, "failed");
  try {
    await run("gh", ["auth", "status"], { cwd: root });
    return ghUsability(reviewMode, "ok");
  } catch (e) {
    const code = /** @type {{code?: unknown}} */ (e).code;
    return ghUsability(reviewMode, code === "ENOENT" ? "missing" : "failed");
  }
}

/** PR 番号ごとの mergedAt。同時に 8 件まで読む */
async function mergedAtOf(/** @type {number[]} */ prs) {
  /** @type {Record<string, string | null>} */
  const result = {};
  const queue = [...new Set(prs)];
  const worker = async () => {
    for (let pr = queue.shift(); pr !== undefined; pr = queue.shift()) {
      try {
        const { stdout } = await run("gh", ["pr", "view", String(pr), "--json", "mergedAt"], {
          cwd: root,
        });
        result[pr] = JSON.parse(stdout).mergedAt || null;
      } catch {
        result[pr] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return result;
}

const config = await dg(["config", "show"]);
const iterationList = await dg(["iteration", "list"]);
if (!config || !iterationList) {
  console.error(
    "retro-metrics: dg config show or dg iteration list could not be read (build first with mise run setup)",
  );
  process.exit(1);
}
const perspectives = config.retro?.perspectives ?? {};
const inScope = new Set(
  Object.values(perspectives).flatMap((/** @type {any} */ p) =>
    Object.entries(p?.metrics ?? {})
      .filter(
        ([id, m]) => outOfScopeReason(id, /** @type {any} */ (m)?.definition, expected) === null,
      )
      .map(([id]) => id),
  ),
);

/** @type {ReturnType<typeof selectIterations>} */
let selected;
try {
  selected = selectIterations(iterationList, target);
} catch (e) {
  console.error(`retro-metrics: ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}
const gh = await ghState(config.review?.mode);
const needsMergedAt = gh.usable && [...GH_METRICS].some((id) => inScope.has(id));
const needsSources = inScope.has("concurrent-overlap-rate");
const needsHistory = inScope.has("added-after-start-rate");
const needsPrevFacts = inScope.has("prev-try-moved-rate");

/** retro-<前の S> のラベルのチケット。prev-try-moved-rate が本文の Target metric の行を読むので、そのときは 1 件ずつ show する */
async function prevTryOf(/** @type {string} */ prevId) {
  const list = await dg(["ticket", "list", "--label", `retro-${prevId}`, "--include-abandoned"]);
  if (!list || !needsPrevFacts) return list;
  const shown = await Promise.all(list.map((/** @type {any} */ t) => dg(["ticket", "show", t.id])));
  return shown.some((t) => t === null) ? null : shown;
}

/** 1 つの回の事実（IterationFacts） */
async function factsOf(/** @type {string} */ id) {
  const prevId = selected.prev[id] ?? null;
  const [shown, byTicket, show, sources, tickets, history, prevTry] = await Promise.all([
    dg(["metrics", "show", "--iteration", id]),
    dg(["metrics", "show", "--iteration", id, "--by", "ticket"]),
    dg(["iteration", "show", id]),
    needsSources ? dg(["metrics", "sources", "--iteration", id]) : null,
    dg(["ticket", "list", "--iteration", id, "--include-abandoned"]),
    needsHistory ? dg(["history", "--iteration", id]) : null,
    prevId ? prevTryOf(prevId) : null,
  ]);
  const mergedAt =
    needsMergedAt && tickets
      ? await mergedAtOf(
          tickets
            .filter((/** @type {any} */ t) => t.pr != null)
            .map((/** @type {any} */ t) => t.pr),
        )
      : null;
  return {
    id,
    iteration: iterationList.find((/** @type {any} */ it) => it.id === id) ?? null,
    show,
    total: shown?.total ?? null,
    byTicket: byTicket?.groups ?? null,
    sources: sources?.tickets ?? null,
    tickets,
    mergedAt,
    history,
    prevId,
    prevTry,
  };
}

const iterations = await Promise.all(selected.ids.map(factsOf));
// 最も古い回の前の振り返りの回は出す回に入らないので、prev-try-moved-rate がその回の値を比べるために別に読む
const earliestPrev = selected.prev[selected.ids[0] ?? ""] ?? null;
const previous = needsPrevFacts && earliestPrev ? [await factsOf(earliestPrev)] : [];

const allSources =
  inScope.has("escaped-defect-rate") || inScope.has("escaped-spec-cause-rate")
    ? ((await dg(["metrics", "sources", "--limit", "1"]))?.tickets ?? null)
    : null;
const labels = inScope.has("label-breakdown") ? await dg(["label", "list"]) : null;

const result = computeRetroMetrics({
  target,
  perspectives,
  expected,
  iterations,
  previous,
  allSources,
  labels,
  order: iterationList.map((/** @type {any} */ it) => it.id),
  gh,
});
console.log(JSON.stringify(result, null, 2));
