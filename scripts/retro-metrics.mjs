// mise run retro:metrics -- <S>：config の retro.perspectives の定義済みの指標を、<S> とその前の閉じた回（最大 3 回）について計算し、
// JSON で出す（t1275。振り返りで使う規則は dg guide retro に差し込む補足にある）。ここは dg --json と gh の出力を読むだけの入口で、
// 計算と対象外の判定は scripts/lib/retro-metrics.mjs の純粋な関数がする。dg はこの checkout のビルド済みの dist を使う

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  computeRetroMetrics,
  GH_METRICS,
  outOfScopeReason,
  selectIterations,
} from "./lib/retro-metrics.mjs";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dgBin = path.join(root, "packages", "cli", "bin", "dg.js");

const target = process.argv[2];
if (!target) {
  console.error("retro-metrics: 対象の Iteration を渡す（例: mise run retro:metrics -- s47）");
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

/** gh を使えるか。review.mode が local なら PR がないので使わない */
async function ghState(/** @type {string | undefined} */ reviewMode) {
  if (reviewMode === "local")
    return { usable: false, reason: "review.mode が local で、PR の mergedAt を読めない" };
  try {
    await run("gh", ["auth", "status"], { cwd: root });
    return { usable: true, reason: "" };
  } catch (e) {
    const code = /** @type {{code?: unknown}} */ (e).code;
    return {
      usable: false,
      reason:
        code === "ENOENT" ? "gh がない" : "gh にログインしていない（gh auth status が失敗した）",
    };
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
    "retro-metrics: dg config show か dg iteration list が読めない（先に mise run setup でビルドする）",
  );
  process.exit(1);
}
const perspectives = config.retro?.perspectives ?? {};
const inScope = new Set(
  Object.values(perspectives).flatMap((/** @type {any} */ p) =>
    Object.entries(p?.metrics ?? {})
      .filter(([id, m]) => outOfScopeReason(id, /** @type {any} */ (m)?.definition) === null)
      .map(([id]) => id),
  ),
);

let selected;
try {
  selected = selectIterations(iterationList, target);
} catch (e) {
  console.error(`retro-metrics: ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}
const gh = await ghState(config.review?.mode);
const needsGh = gh.usable && [...GH_METRICS].some((id) => inScope.has(id));

const iterations = await Promise.all(
  selected.ids.map(async (id) => {
    const prevId = selected.prev[id] ?? null;
    const [shown, byTicket, sources, tickets, prevTry] = await Promise.all([
      dg(["metrics", "show", "--iteration", id]),
      dg(["metrics", "show", "--iteration", id, "--by", "ticket"]),
      needsGh ? dg(["metrics", "sources", "--iteration", id]) : null,
      needsGh ? dg(["ticket", "list", "--iteration", id, "--include-abandoned"]) : null,
      prevId ? dg(["ticket", "list", "--label", `retro-${prevId}`, "--include-abandoned"]) : null,
    ]);
    const mergedAt =
      needsGh && tickets
        ? await mergedAtOf(
            tickets
              .filter((/** @type {any} */ t) => t.pr != null)
              .map((/** @type {any} */ t) => t.pr),
          )
        : null;
    return {
      id,
      iteration: iterationList.find((/** @type {any} */ it) => it.id === id) ?? null,
      total: shown?.total ?? null,
      byTicket: byTicket?.groups ?? null,
      sources: sources?.tickets ?? null,
      tickets,
      mergedAt,
      prevId,
      prevTry,
    };
  }),
);

const allSources = inScope.has("escaped-defect-rate")
  ? ((await dg(["metrics", "sources", "--limit", "1"]))?.tickets ?? null)
  : null;

const result = computeRetroMetrics({
  target,
  perspectives,
  iterations,
  allSources,
  order: iterationList.map((/** @type {any} */ it) => it.id),
  gh,
});
console.log(JSON.stringify(result, null, 2));
