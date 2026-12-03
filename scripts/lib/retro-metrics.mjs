// 振り返りの定義済みの指標（config の retro.perspectives）を、dg・gh の出力から計算する純粋な関数（t1275）。
// dg・gh・ファイルは読まない。読むのは scripts/retro-metrics.mjs で、確かめるのは test/scripts/retro-metrics.test.ts。
// 指標ごとに、このスクリプトが想定する定義の文を EXPECTED_DEFINITIONS に持つ。config の定義の文が 1 字でも違えば、
// 計算の中身が定義とずれるおそれがあるので値を出さず「スクリプト対象外」とする（定義を変えたら、ここも直す）

/** このスクリプトが計算できる指標と、計算が前提にする定義の文（config の retro.perspectives.*.metrics.*.definition） */
export const EXPECTED_DEFINITIONS = {
  "done-rate":
    "閉じた時点で Iteration にあったチケットのうち、done の割合（completed ÷ (completed + carried_over)）",
  "heavy-per-reviewed":
    "見直しの記録が 1 件以上あるチケット 1 件あたりの重い指摘の数（reviews.heavy の合計 ÷ reviews.recorded が 1 以上のチケットの数）",
  "first-pass-rate":
    "見直しの記録が 1 件以上あるチケットのうち、見直しが 1 回だけで通ったもの（reviews.recorded が 1 で reviews.passed が 1）の割合",
  "rounds-per-reviewed":
    "見直しの記録が 1 件以上あるチケット 1 件あたりの見直しの回数（reviews.recorded の合計 ÷ そのチケットの数）。1 件のチケットの最大の回数とそのチケットの ID を添える",
  "escaped-defect-rate":
    "Of the tickets of <S> that have one or more review records, the share that is in the recorded origin of one or more other tickets (tickets[].origin of metrics sources with no filter). Do not count from refs or the bodies. Give the pairs of tickets counted and the count of each origin_cause with it. Tickets filed before origin was recorded have none, so treat an Iteration earlier than the Iteration of the first ticket with a recorded origin (the smallest ID whose origin is not empty) as unmeasured, not 0",
  "ticket-caused-rework-rate":
    "見直しの記録が 1 件以上あるチケットのうち、重い指摘の原因の数でチケットが原因のもの（reviews.causes.heavy.ticket）が 1 件以上あるチケットの割合。原因の数のない見直しの Run の数（missing.review_causes）を添え、原因の数がない回は測れないとする",
  "size-spread":
    "変更行（additions + deletions）が 1 行以上あるチケットの、変更行の最大 ÷ 中央値（個数が偶数のときは小さい側の中央の値）",
  "concurrent-overlap-rate":
    "PR が変えたファイルを読めた <S> のチケットのうち、変えたファイルが 1 つ以上重なり、かつ作業の期間（チケットの branch_at から PR の mergedAt まで）が重なる別の <S> のチケットを持つものの割合。files が null のチケットは除き、その数を添える。重なった組と、重なったファイルの数を添える",
  "failed-run-rate":
    "Run のうち、failure か interrupted で終わったものの割合（(results.failure + results.interrupted) ÷ runs）",
  "tokens-per-line":
    "変更行 1 行あたりのトークン。output と input_cache を分けて示し、足し合わせない。変更行のないチケットの数（lines.missing）を添える",
  "prev-try-done-rate":
    "前の振り返りの retro-<前の S> のラベルのチケットのうち、done の割合（abandoned も分母に入れる）",
};

/** 対象の回の前に数える閉じた回の数の上限 */
export const RECENT_LIMIT = 3;

/** 計算に gh を使う指標（gh が使えないとき・review.mode が local のときは未計測にする） */
export const GH_METRICS = new Set(["concurrent-overlap-rate"]);

const round = (/** @type {number} */ n) => Math.round(n * 1000) / 1000;
const unmeasured = (/** @type {string} */ reason) => ({ value: null, unmeasured: reason });

/**
 * 対象の回と、その前に閉じた回（closed_at が対象の回の closed_at より前のもの。対象の回が閉じていなければ閉じたすべて）を
 * closed_at の順に並べ、新しいほうから最大 RECENT_LIMIT 回を古い順に返す（dg guide retro の「直近の回」の定め）。
 * 作った順ではなく閉じた順で選ぶのは、作った順と違う順に閉じた回や、再開して閉じ直した回があるため。
 * 前の振り返りの回（prev）は、その回の直前に閉じた回
 * @param {{id: string, status: string, closed_at?: string | null}[]} iterations
 * @param {string} target
 */
export function selectIterations(iterations, target) {
  const self = iterations.find((it) => it.id === target);
  if (!self) throw new Error(`Iteration ${target} がない`);
  const closedTime = (/** @type {{status: string, closed_at?: string | null}} */ it) =>
    it.status === "closed" && it.closed_at ? Date.parse(it.closed_at) : null;
  const closed = iterations
    .filter((it) => closedTime(it) !== null)
    .sort((a, b) => /** @type {number} */ (closedTime(a)) - /** @type {number} */ (closedTime(b)));
  /** その回より前に閉じた回（閉じた順） */
  const closedBefore = (/** @type {typeof self} */ it) => {
    const t = closedTime(it);
    return closed.filter(
      (c) => c.id !== it.id && (t === null || /** @type {number} */ (closedTime(c)) < t),
    );
  };
  const recent = closedBefore(self).slice(-RECENT_LIMIT);
  /** @type {Record<string, string | null>} */
  const prev = {};
  for (const it of [...recent, self]) {
    const before = closedBefore(it);
    prev[it.id] = before.length > 0 ? before[before.length - 1].id : null;
  }
  return { ids: [...recent.map((it) => it.id), target], prev };
}

/**
 * gh を使えるかを、review.mode と gh auth status の結果から決める。review.mode が local なら PR がないので使わない
 * @param {string | undefined} reviewMode
 * @param {"ok" | "missing" | "failed"} authStatus gh auth status が通ったか・gh がない（ENOENT）か・ほかの理由で失敗したか
 */
export function ghUsability(reviewMode, authStatus) {
  if (reviewMode === "local")
    return { usable: false, reason: "review.mode が local で、PR の mergedAt を読めない" };
  if (authStatus === "ok") return { usable: true, reason: "" };
  if (authStatus === "missing") return { usable: false, reason: "gh がない" };
  return { usable: false, reason: "gh にログインしていない（gh auth status が失敗した）" };
}

/** 見直しの記録が 1 件以上あるチケット（dg metrics show --by ticket の groups） */
function reviewed(/** @type {any[]} */ groups) {
  return groups.filter((g) => (g?.reviews?.recorded ?? 0) >= 1);
}

/** @param {any} f */
function doneRate(f) {
  const it = f.iteration;
  if (!it) return unmeasured("Iteration が読めない");
  if (it.status !== "closed")
    return unmeasured(
      "Iteration がまだ閉じていない（completed・carried_over は閉じたときに決まる）",
    );
  if (typeof it.completed !== "number" || typeof it.carried_over !== "number") {
    return unmeasured("completed か carried_over がない");
  }
  const denominator = it.completed + it.carried_over;
  if (denominator === 0) return unmeasured("閉じた時点でチケットがない（分母が 0）");
  return {
    value: round(it.completed / denominator),
    numerator: it.completed,
    denominator,
    completed: it.completed,
    carried_over: it.carried_over,
  };
}

/** @param {any} f */
function heavyPerReviewed(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket が読めない");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("見直しの記録があるチケットがない（分母が 0）");
  const heavy = r.reduce((sum, g) => sum + (g.reviews.heavy ?? 0), 0);
  return { value: round(heavy / r.length), numerator: heavy, denominator: r.length };
}

/** @param {any} f */
function firstPassRate(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket が読めない");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("見直しの記録があるチケットがない（分母が 0）");
  const passed = r.filter((g) => g.reviews.recorded === 1 && g.reviews.passed === 1);
  return {
    value: round(passed.length / r.length),
    numerator: passed.length,
    denominator: r.length,
  };
}

/** @param {any} f */
function roundsPerReviewed(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket が読めない");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("見直しの記録があるチケットがない（分母が 0）");
  const total = r.reduce((sum, g) => sum + g.reviews.recorded, 0);
  const max = r.reduce((a, g) => (g.reviews.recorded > a.reviews.recorded ? g : a));
  return {
    value: round(total / r.length),
    numerator: total,
    denominator: r.length,
    max: { rounds: max.reviews.recorded, ticket: max.key },
  };
}

/** チケットの ID（t12）の番号 */
const ticketNumber = (/** @type {string} */ id) => Number(id.replace(/^t/, ""));

/** @param {any} f @param {any} ctx */
function escapedDefectRate(f, ctx) {
  if (!ctx.allSources) return unmeasured("dg metrics sources（絞り込みなし）が読めない");
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket が読めない");
  const withOrigin = ctx.allSources.filter(
    (/** @type {any} */ t) => Array.isArray(t.origin) && t.origin.length > 0,
  );
  if (withOrigin.length === 0) return unmeasured("origin を記録したチケットがまだない");
  const first = withOrigin.reduce((/** @type {any} */ a, /** @type {any} */ t) =>
    ticketNumber(t.id) < ticketNumber(a.id) ? t : a,
  );
  if (!first.iteration)
    return unmeasured(
      `origin を記録した最初のチケット ${first.id} に Iteration がなく、測れる回の始まりが決まらない`,
    );
  const firstIndex = ctx.order.indexOf(first.iteration);
  if (ctx.order.indexOf(f.id) < firstIndex) {
    return unmeasured(
      `origin を記録した最初のチケット ${first.id} の回（${first.iteration}）より前の回で、origin が記録されていない`,
    );
  }
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("見直しの記録があるチケットがない（分母が 0）");
  const reviewedIds = new Set(r.map((g) => g.key));
  /** @type {{ticket: string, fixed_by: string, origin_cause: string | null}[]} */
  const pairs = [];
  for (const t of withOrigin) {
    for (const o of t.origin) {
      if (o !== t.id && reviewedIds.has(o))
        pairs.push({ ticket: o, fixed_by: t.id, origin_cause: t.origin_cause ?? null });
    }
  }
  const escaped = new Set(pairs.map((p) => p.ticket));
  // origin_cause は直したチケットに 1 つなので、直したチケットごとに 1 回数える（2 件を直した 1 件を 2 回数えない）
  /** @type {Record<string, number>} */
  const causes = {};
  const fixers = new Map(pairs.map((p) => [p.fixed_by, p.origin_cause]));
  for (const cause of fixers.values()) {
    const key = cause ?? "null";
    causes[key] = (causes[key] ?? 0) + 1;
  }
  return {
    value: round(escaped.size / r.length),
    numerator: escaped.size,
    denominator: r.length,
    pairs,
    origin_causes: causes,
  };
}

/** @param {any} f */
function ticketCausedReworkRate(f) {
  if (!f.byTicket || !f.total) return unmeasured("dg metrics show が読めない");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("見直しの記録があるチケットがない（分母が 0）");
  const missing = f.total.missing?.review_causes;
  if (typeof missing !== "number") return unmeasured("total.missing.review_causes がない");
  if (r.every((g) => g.reviews.causes == null)) {
    return {
      ...unmeasured("見直しの記録があるどのチケットにも原因の数がない"),
      missing_review_causes: missing,
    };
  }
  const hit = r.filter((g) => (g.reviews.causes?.heavy?.ticket ?? 0) >= 1);
  return {
    value: round(hit.length / r.length),
    numerator: hit.length,
    denominator: r.length,
    missing_review_causes: missing,
  };
}

/** @param {any} f */
function sizeSpread(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket が読めない");
  const sized = f.byTicket
    .map((/** @type {any} */ g) => ({
      ticket: g.key,
      lines: (g.lines?.additions ?? 0) + (g.lines?.deletions ?? 0),
    }))
    .filter((/** @type {{lines: number}} */ s) => s.lines >= 1)
    .sort(
      (/** @type {{lines: number}} */ a, /** @type {{lines: number}} */ b) => a.lines - b.lines,
    );
  if (sized.length === 0) return unmeasured("変更行のあるチケットがない");
  const median = sized[Math.floor((sized.length - 1) / 2)].lines;
  const max = sized[sized.length - 1];
  return {
    value: round(max.lines / median),
    numerator: max.lines,
    denominator: median,
    max_ticket: max.ticket,
    tickets: sized.length,
  };
}

/** @param {any} f @param {any} ctx */
function concurrentOverlapRate(f, ctx) {
  if (!ctx.gh.usable) return unmeasured(ctx.gh.reason);
  if (!f.sources) return unmeasured("dg metrics sources --iteration が読めない");
  if (!f.tickets) return unmeasured("dg ticket list --iteration が読めない");
  const byId = new Map(f.tickets.map((/** @type {any} */ t) => [t.id, t]));
  const filesNull = f.sources.filter((/** @type {any} */ t) => t.files == null).length;
  /** @type {{id: string, files: Set<string>, start: number, end: number}[]} */
  const known = [];
  let noPeriod = 0;
  for (const s of f.sources.filter((/** @type {any} */ t) => t.files != null)) {
    const t = byId.get(s.id);
    const merged = t?.pr != null ? f.mergedAt?.[t.pr] : null;
    if (!t?.branch_at || !merged) {
      noPeriod++;
      continue;
    }
    known.push({
      id: s.id,
      files: new Set(s.files),
      start: Date.parse(t.branch_at),
      end: Date.parse(merged),
    });
  }
  if (known.length === 0) {
    return {
      ...unmeasured("変えたファイルと作業の期間を読めたチケットがない（分母が 0）"),
      files_null: filesNull,
      no_period: noPeriod,
    };
  }
  /** @type {{tickets: [string, string], files: number}[]} */
  const pairs = [];
  const hit = new Set();
  for (let i = 0; i < known.length; i++) {
    for (let j = i + 1; j < known.length; j++) {
      const a = known[i];
      const b = known[j];
      if (!(a.start < b.end && b.start < a.end)) continue;
      const shared = [...a.files].filter((p) => b.files.has(p)).length;
      if (shared === 0) continue;
      pairs.push({ tickets: [a.id, b.id], files: shared });
      hit.add(a.id);
      hit.add(b.id);
    }
  }
  return {
    value: round(hit.size / known.length),
    numerator: hit.size,
    denominator: known.length,
    files_null: filesNull,
    no_period: noPeriod,
    pairs,
  };
}

/** @param {any} f */
function failedRunRate(f) {
  if (!f.total) return unmeasured("dg metrics show が読めない");
  const runs = f.total.runs;
  const results = f.total.results;
  if (typeof runs !== "number" || !results) return unmeasured("total.runs か total.results がない");
  if (runs === 0) return unmeasured("Run がない（分母が 0）");
  const failed = (results.failure ?? 0) + (results.interrupted ?? 0);
  return { value: round(failed / runs), numerator: failed, denominator: runs };
}

/** @param {any} f */
function tokensPerLine(f) {
  if (!f.total) return unmeasured("dg metrics show が読めない");
  const lines = f.total.lines;
  const perLine = lines?.per_line;
  if (!perLine || perLine.output == null || perLine.input_cache == null) {
    return {
      ...unmeasured("total.lines.per_line が null（変更行かトークンが読めない）"),
      lines_missing: lines?.missing ?? null,
    };
  }
  return {
    value: { output: perLine.output, input_cache: perLine.input_cache },
    lines: (lines.additions ?? 0) + (lines.deletions ?? 0),
    lines_missing: lines.missing ?? null,
  };
}

/** @param {any} f */
function prevTryDoneRate(f) {
  if (!f.prevId) return unmeasured("前の閉じた回がない");
  if (!f.prevTry) return unmeasured(`dg ticket list --label retro-${f.prevId} が読めない`);
  if (f.prevTry.length === 0)
    return unmeasured(`retro-${f.prevId} のラベルのチケットがない（分母が 0）`);
  const done = f.prevTry.filter((/** @type {any} */ t) => t.status === "done").length;
  return {
    value: round(done / f.prevTry.length),
    numerator: done,
    denominator: f.prevTry.length,
    label: `retro-${f.prevId}`,
  };
}

/** 指標 ID ごとの計算。引数は回ごとの事実（IterationFacts）と全体の文脈 */
const CALCULATORS = {
  "done-rate": doneRate,
  "heavy-per-reviewed": heavyPerReviewed,
  "first-pass-rate": firstPassRate,
  "rounds-per-reviewed": roundsPerReviewed,
  "escaped-defect-rate": escapedDefectRate,
  "ticket-caused-rework-rate": ticketCausedReworkRate,
  "size-spread": sizeSpread,
  "concurrent-overlap-rate": concurrentOverlapRate,
  "failed-run-rate": failedRunRate,
  "tokens-per-line": tokensPerLine,
  "prev-try-done-rate": prevTryDoneRate,
};

/**
 * 指標がこのスクリプトの対象かを決める。対象外なら理由を返し、対象なら null
 * @param {string} id
 * @param {string | undefined} definition
 */
export function outOfScopeReason(id, definition) {
  if (!Object.hasOwn(EXPECTED_DEFINITIONS, id))
    return "スクリプト対象外：このスクリプトが知らない指標 ID";
  if (definition !== EXPECTED_DEFINITIONS[/** @type {keyof typeof EXPECTED_DEFINITIONS} */ (id)]) {
    return "スクリプト対象外：定義の文がスクリプトの想定と違う（定義から計算する）";
  }
  return null;
}

/**
 * config の retro.perspectives の各指標を、回ごとの事実から計算する
 * @param {import("./retro-metrics.d.mts").RetroInput} input
 */
export function computeRetroMetrics(input) {
  const ctx = { gh: input.gh, allSources: input.allSources, order: input.order };
  const metrics = [];
  for (const [perspective, p] of Object.entries(input.perspectives ?? {})) {
    for (const [id, m] of Object.entries(p?.metrics ?? {})) {
      const reason = outOfScopeReason(id, m?.definition);
      if (reason) {
        metrics.push({ perspective, id, status: "out_of_scope", reason });
        continue;
      }
      const calc = CALCULATORS[/** @type {keyof typeof CALCULATORS} */ (id)];
      /** @type {Record<string, unknown>} */
      const values = {};
      for (const it of input.iterations) values[it.id] = calc(it, ctx);
      metrics.push({ perspective, id, status: "computed", values });
    }
  }
  return {
    target: input.target,
    iterations: input.iterations.map((it) => it.id),
    gh: input.gh,
    metrics,
  };
}
