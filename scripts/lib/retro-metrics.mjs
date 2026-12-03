// 振り返りの定義済みの指標（config の retro.perspectives）を、dg・gh の出力から計算し、評価の基準（grade）で A / B / C を付け、
// 分母の小さい値と暫定の値に印を付けて観点の評価から外す純粋な関数（t1275・t1282・t1293）。
// dg・gh・ファイルは読まない。読むのは scripts/retro-metrics.mjs で、確かめるのは test/scripts/retro-metrics.test.ts。
// 指標ごとに、このスクリプトが想定する定義の文を EXPECTED_DEFINITIONS に持つ。config の定義の文が 1 字でも違えば、
// 計算の中身が定義とずれるおそれがあるので値を出さず対象外（status が out_of_scope）とする（定義を変えたら、ここも直す）。
// 理由・未計測の理由・エラーの文は、エージェントと利用者が読む dg の出力と同じく英語で書く。
// 想定の文は推薦の指標（packages/core/src/model/retro-recommended.ts）の定義と同じにし、テストがずれを見る

/** このスクリプトが計算できる指標と、計算が前提にする定義の文（config の retro.perspectives.*.metrics.*.definition） */
export const EXPECTED_DEFINITIONS = {
  "tokens-total":
    "The total tokens of the Runs of <S>, as two numbers: output (total.output) and input_cache (total.input + total.cache_read + total.cache_write). Show the two separately and do not add them together. Give the number of Runs (total.runs), the number of Runs with no count for each value (total.missing.input, output, cache_read, cache_write), and the number of Runs whose usage is estimated (total.estimated_runs) with it. Treat a number whose value is null as unmeasured, not 0",
  "tickets-and-lines":
    "The number of tickets of <S> by how they ended: done, abandoned, and carried over (the tickets taken out of <S> when it was closed), and the changed lines of the tickets of <S> that have lines (the sum of lines.additions and the sum of lines.deletions, with their total). Give the number of done tickets with no lines with it",
  "lead-time":
    "The lead time of each done ticket of <S> that has both a branch_at and a merge time: the hours from branch_at to the merge (mergedAt of the ticket's PR; for a ticket with no PR and a merge record, merged.at of the ticket, which is what dg merge records when config's review.mode is local). Give the median and the maximum, the ID of the ticket with the maximum, and the number of done tickets left out (no branch_at, or no merge time) with it. Treat an Iteration where every done ticket is left out as unmeasured",
  "label-breakdown":
    "For each axis of the labels (axes[] of label list, when its state is on), the breakdown of the tickets of <S> by the labels of that axis: per label, the number of tickets that carry it (names compared in lowercase), the tokens of those tickets (output, and input_cache = input + cache_read + cache_write, shown separately), and their changed lines (lines.additions + lines.deletions). A ticket with two labels of one axis counts in both, and the tickets with no label of the axis are one row of their own. When the board has no axes (state is undecided or off), make one breakdown by each label that the tickets carry. Give the number of tickets with no Run and with no lines with it",
  "added-after-start-rate":
    "Of the tickets that were ever put into <S> (each ticket once, by its first entry: the first event of the ticket whose changes have the field iteration with to <S>), the share whose first entry is later than the started_at of <S>. Give the IDs of those tickets with it. Treat an Iteration with no started_at, or a history that is shallow or incomplete, as unmeasured",
  "heavy-per-reviewed":
    "The number of heavy findings per ticket that has one or more review records (the sum of reviews.heavy ÷ the number of tickets whose reviews.recorded is 1 or more)",
  "escaped-defect-rate":
    "Of the tickets of <S> that have one or more review records, the share that is in the recorded origin of one or more other tickets (tickets[].origin of metrics sources with no filter). Do not count from refs or the bodies. Give the pairs of tickets counted and the count of each origin_cause with it. Tickets filed before origin was recorded have none, so treat an Iteration earlier than the Iteration of the first ticket with a recorded origin (the smallest ID whose origin is not empty) as unmeasured, not 0",
  "escaped-spec-cause-rate":
    "Of the escaped defects of <S> (the tickets whose recorded origin names one or more tickets of <S> that have one or more review records: the fixing tickets of the pairs of escaped-defect-rate), the share whose origin_cause is ticket or plan. A defect with no origin_cause stays in the denominator. Give the IDs counted and the count of each origin_cause with it. Treat an Iteration with no escaped defect, and an Iteration earlier than the Iteration of the first ticket with a recorded origin, as unmeasured, not 0",
  "oversized-ticket-rate":
    "Of the tickets with one or more changed lines (additions + deletions), the share whose changed lines are more than 500 (a starting limit: write the size the team decides). Give the IDs of those tickets and their changed lines with it",
  "concurrent-overlap-rate":
    "Of the tickets of <S> whose changed files could be read, the share that has another ticket of <S> with one or more changed files in common and an overlapping work period (from the ticket's branch_at to the merge: mergedAt of the ticket's PR; for a ticket with no PR and a merge record, merged.at of the ticket, which is what dg merge records when config's review.mode is local). Leave out the tickets whose files is null, and the tickets with no branch_at or no merge time, and give the two counts with it. Give the overlapping pairs and the number of files in common with it",
  "retries-per-ticket":
    "The number of retries per ticket that has one or more Runs (total.retries ÷ the number of groups of --by ticket). Give the three tickets with the most retries and their counts with it",
  "tool-errors-per-ticket":
    "The number of failed tool calls per ticket that has one or more Runs (total.tools.errors ÷ the number of groups of --by ticket). Give the number of Runs with no count (total.missing.tool_errors) with it, and treat an Iteration whose total.tools.errors is null as unmeasured",
  "tokens-per-line":
    "The tokens per changed line. Show output and input_cache separately and do not add them together; the grade reads output. Give with it the number of tickets with no changed lines (lines.missing), the active seconds per changed line (total.active_seconds ÷ (lines.additions + lines.deletions); active_seconds also holds the Runs of the tickets with no lines and leaves out the Runs counted in missing.active_seconds, so give both counts), and check_ratio (the share of the active time spent running checks and tests)",
  "prev-try-moved-rate":
    "Of the tickets with the label retro-<previous S> of the previous retrospective that name a target metric (the line `Target metric: <perspective> <metric ID>, <direction>` in the body, where the direction is higher or lower), the share whose target metric moved in the direction aimed at from <previous S> to <S> (compare the two values computed by the metric's definition; a value that did not change or is unmeasured is not a move). Give each ticket with its metric and the two values, the number of those tickets that are not done, and the number of tickets with the label that name no target metric (left out of the share) with it",
};

/** 対象の回の前に数える閉じた回の数の上限 */
export const RECENT_LIMIT = 3;

/** 計算に gh（PR の mergedAt）を使う指標（gh が使えないとき・review.mode が local のときは、PR の時刻を読まない。PR のないチケットは merged.at で測る） */
export const GH_METRICS = new Set(["concurrent-overlap-rate", "lead-time"]);

/** 値が数でない指標で、評価と前の回との比べに使う数の項目（定義が「the grade reads output」と決める） */
const GRADED_FIELD = { "tokens-per-line": "output" };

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
  if (!self) throw new Error(`Iteration ${target} does not exist`);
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
    return { usable: false, reason: "review.mode is local, so there is no PR mergedAt to read" };
  if (authStatus === "ok") return { usable: true, reason: "" };
  if (authStatus === "missing") return { usable: false, reason: "gh is not installed" };
  return { usable: false, reason: "gh is not logged in (gh auth status failed)" };
}

/**
 * 値を評価の基準で A / B / C にする（dg guide retro の「Grade」）。境目はその値を含む。
 * 基準がない・値が数でない（未計測を含む）ときは「—」
 * @param {{better: "higher" | "lower", a: number, b: number} | undefined | null} grade
 * @param {unknown} value
 */
export function gradeLetter(grade, value) {
  if (!grade || typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (grade.better === "higher") return value >= grade.a ? "A" : value >= grade.b ? "B" : "C";
  return value <= grade.a ? "A" : value <= grade.b ? "B" : "C";
}

/** 分母（割る数のチケットや Run の数）がこれより小さい値は「判断できない」（dg guide retro の「Small numbers and provisional values」） */
export const SMALL_DENOMINATOR = 5;

/**
 * 後の回に値が増える指標（定義の unmeasured の文が、後で見つかる分で値が増えると書くもの）。対象の回の値は「暫定」。
 * 定義の文は EXPECTED_DEFINITIONS で決まっているので、unmeasured の文を読まずに ID で持つ。
 * escaped-spec-cause-rate も後の回に分母が増えるが、比は上にも下にも動くので「増える」指標には入れない
 */
export const GROWING_METRICS = new Set(["escaped-defect-rate"]);

/**
 * 値の印。分母が SMALL_DENOMINATOR より小さければ cannot_judge、後の回に増える指標の対象の回の値なら provisional。
 * 印のある値の評価は「(reference)」で、観点の評価に入れない
 * @param {string} id
 * @param {any} result
 * @param {boolean} isTarget 対象の回（<S>）の値か
 * @returns {("cannot_judge" | "provisional")[]}
 */
export function valueMarks(id, result, isTarget) {
  /** @type {("cannot_judge" | "provisional")[]} */
  const marks = [];
  if (typeof result?.denominator === "number" && result.denominator < SMALL_DENOMINATOR)
    marks.push("cannot_judge");
  if (isTarget && GROWING_METRICS.has(id) && result?.value != null) marks.push("provisional");
  return marks;
}

const GRADE_ORDER = { A: 0, B: 1, C: 2 };

/**
 * 観点の評価：対象の回の、参考（reference）でない評価のうち最も悪いもの（C は B より、B は A より悪い。同じなら先の指標）。
 * 数える評価がなければ「—」。スクリプト対象外の指標は数えず、その ID を out_of_scope に添える（定義から計算して足す）
 * @param {any[]} metrics computeRetroMetrics の metrics
 * @param {string} target
 */
export function perspectiveGrades(metrics, target) {
  /** @type {Map<string, {perspective: string, grade: string, worst_metric: string | null, value: number | null, out_of_scope: string[]}>} */
  const byPerspective = new Map();
  for (const m of metrics) {
    let p = byPerspective.get(m.perspective);
    if (!p) {
      p = {
        perspective: m.perspective,
        grade: "—",
        worst_metric: null,
        value: null,
        out_of_scope: [],
      };
      byPerspective.set(m.perspective, p);
    }
    if (m.status === "out_of_scope") {
      p.out_of_scope.push(m.id);
      continue;
    }
    const v = m.values?.[target];
    if (!v || v.reference || !Object.hasOwn(GRADE_ORDER, v.grade)) continue;
    const rank = GRADE_ORDER[/** @type {keyof typeof GRADE_ORDER} */ (v.grade)];
    const current = Object.hasOwn(GRADE_ORDER, p.grade)
      ? GRADE_ORDER[/** @type {keyof typeof GRADE_ORDER} */ (p.grade)]
      : -1;
    if (rank > current) {
      p.grade = v.grade;
      p.worst_metric = m.id;
      p.value = gradedNumber(m.id, v);
    }
  }
  return [...byPerspective.values()];
}

/**
 * 評価と比べに使う数。値が数ならそのまま、GRADED_FIELD の指標は決めた項目、ほかは null
 * @param {string} id
 * @param {any} result
 */
export function gradedNumber(id, result) {
  const v = result?.value;
  if (typeof v === "number") return v;
  const field = GRADED_FIELD[/** @type {keyof typeof GRADED_FIELD} */ (id)];
  if (field && v && typeof v[field] === "number") return v[field];
  return null;
}

/** 見直しの記録が 1 件以上あるチケット（dg metrics show --by ticket の groups） */
function reviewed(/** @type {any[]} */ groups) {
  return groups.filter((g) => (g?.reviews?.recorded ?? 0) >= 1);
}

/** 変更行（additions + deletions）。lines がなければ null */
function linesOf(/** @type {any} */ lines) {
  if (!lines) return null;
  return (lines.additions ?? 0) + (lines.deletions ?? 0);
}

/** input_cache = input + cache_read + cache_write。どれかが null なら null */
function inputCache(/** @type {any} */ g) {
  if (g?.input == null || g?.cache_read == null || g?.cache_write == null) return null;
  return g.input + g.cache_read + g.cache_write;
}

/** 中央値（個数が偶数のときは中央の 2 つの平均） */
function median(/** @type {number[]} */ sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** @param {any} f */
function tokensTotal(f) {
  if (!f.total) return unmeasured("dg metrics show could not be read");
  const t = f.total;
  const missing = {
    input: t.missing?.input ?? null,
    output: t.missing?.output ?? null,
    cache_read: t.missing?.cache_read ?? null,
    cache_write: t.missing?.cache_write ?? null,
  };
  const output = t.output ?? null;
  const ic = inputCache(t);
  if (output === null && ic === null) {
    return {
      ...unmeasured("total.output and total.input, cache_read, cache_write are null"),
      runs: t.runs ?? null,
      missing,
      estimated_runs: t.estimated_runs ?? null,
    };
  }
  return {
    // null の項目は 0 にせず null のまま出す（定義：null は未計測）
    value: { output, input_cache: ic },
    runs: t.runs ?? null,
    missing,
    estimated_runs: t.estimated_runs ?? null,
  };
}

/** @param {any} f */
function ticketsAndLines(f) {
  if (!f.show) return unmeasured(`dg iteration show ${f.id} could not be read`);
  if (!f.tickets) return unmeasured("dg ticket list --iteration could not be read");
  const byStatus = f.show.progress?.by_status;
  if (!byStatus) return unmeasured("progress.by_status is missing");
  let additions = 0;
  let deletions = 0;
  let doneNoLines = 0;
  for (const t of f.tickets) {
    if (t.lines) {
      additions += t.lines.additions ?? 0;
      deletions += t.lines.deletions ?? 0;
    } else if (t.status === "done") doneNoLines++;
  }
  return {
    value: {
      done: byStatus.done ?? 0,
      abandoned: byStatus.abandoned ?? 0,
      carried_over: typeof f.show.carried_over === "number" ? f.show.carried_over : null,
      additions,
      deletions,
      lines: additions + deletions,
    },
    done_no_lines: doneNoLines,
  };
}

/** @param {any} f @param {any} ctx */
function leadTime(f, ctx) {
  if (!f.tickets) return unmeasured("dg ticket list --iteration could not be read");
  const done = f.tickets.filter((/** @type {any} */ t) => t.status === "done");
  if (done.length === 0) return unmeasured("No ticket is done");
  /** @type {{ticket: string, hours: number}[]} */
  const known = [];
  for (const t of done) {
    // PR のあるチケットは PR の mergedAt、PR がなく手元でマージした記録があるチケットは merged.at
    const merged = t.pr != null ? (f.mergedAt?.[t.pr] ?? null) : (t.merged?.at ?? null);
    if (!t.branch_at || !merged) continue;
    known.push({
      ticket: t.id,
      hours: round((Date.parse(merged) - Date.parse(t.branch_at)) / 3_600_000),
    });
  }
  const leftOut = done.length - known.length;
  if (known.length === 0) {
    const why = ctx.gh.usable ? "" : ` (${ctx.gh.reason})`;
    return {
      ...unmeasured(`No done ticket has both a branch_at and a merge time${why}`),
      left_out: leftOut,
    };
  }
  const sorted = [...known].sort((a, b) => a.hours - b.hours);
  const max = sorted[sorted.length - 1];
  return {
    value: { median_hours: round(median(sorted.map((k) => k.hours))), max_hours: max.hours },
    max_ticket: max.ticket,
    tickets: known.length,
    left_out: leftOut,
  };
}

/** @param {any} f @param {any} ctx */
function labelBreakdown(f, ctx) {
  if (!ctx.labels) return unmeasured("dg label list could not be read");
  if (!f.tickets) return unmeasured("dg ticket list --iteration could not be read");
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const groups = new Map(f.byTicket.map((/** @type {any} */ g) => [g.key, g]));
  const tickets = f.tickets.map((/** @type {any} */ t) => ({
    id: t.id,
    labels: new Set((t.labels ?? []).map((/** @type {string} */ l) => l.toLowerCase())),
    group: groups.get(t.id) ?? null,
    lines: linesOf(t.lines),
  }));
  /** @param {string} label @param {typeof tickets} members */
  const row = (label, members) => {
    let output = 0;
    let ic = 0;
    let lines = 0;
    for (const m of members) {
      // Run のないチケットのトークン・lines のないチケットの変更行は 0 にせず和から除く（数は全体の no_run・no_lines に添える）
      if (m.group) {
        output += m.group.output ?? 0;
        ic += inputCache(m.group) ?? 0;
      }
      if (m.lines !== null) lines += m.lines;
    }
    return { label, tickets: members.length, output, input_cache: ic, lines };
  };
  /** @param {string | null} axis @param {string[]} names */
  const breakdown = (axis, names) => {
    const rows = names.map((n) =>
      row(
        n,
        tickets.filter((t) => t.labels.has(n)),
      ),
    );
    const none = tickets.filter((t) => !names.some((n) => t.labels.has(n)));
    if (none.length > 0) rows.push(row("(none)", none));
    return { axis, rows };
  };
  const axes =
    ctx.labels.state === "on" && Array.isArray(ctx.labels.axes) && ctx.labels.axes.length > 0
      ? ctx.labels.axes.map((/** @type {any} */ a) =>
          breakdown(
            a.name,
            (a.labels ?? []).map((/** @type {any} */ l) => String(l.name).toLowerCase()),
          ),
        )
      : [breakdown(null, [...new Set(tickets.flatMap((t) => [...t.labels]))].sort())];
  return {
    value: { axes },
    no_run: tickets.filter((t) => t.group === null).length,
    no_lines: tickets.filter((t) => t.lines === null).length,
  };
}

/** @param {any} f */
function addedAfterStartRate(f) {
  if (!f.show) return unmeasured(`dg iteration show ${f.id} could not be read`);
  if (!f.show.started_at) return unmeasured("started_at is missing");
  if (!f.history) return unmeasured(`dg history --iteration ${f.id} could not be read`);
  // incomplete は履歴の欠けたもの（チケットなど）の ID の配列で、空なら欠けはない
  const incomplete = f.history.incomplete ?? [];
  if (f.history.shallow || incomplete.length > 0)
    return unmeasured(
      `The history is shallow or incomplete (${incomplete.join(", ")}), so the time of the first entry is not known`,
    );
  const start = Date.parse(f.show.started_at);
  /** @type {Map<string, number>} */
  const first = new Map();
  const events = [...(f.history.events ?? [])].sort(
    (/** @type {any} */ a, /** @type {any} */ b) => Date.parse(a.at) - Date.parse(b.at),
  );
  for (const e of events) {
    if (e.kind !== "ticket" || first.has(e.id)) continue;
    if ((e.changes ?? []).some((/** @type {any} */ c) => c.field === "iteration" && c.to === f.id))
      first.set(e.id, Date.parse(e.at));
  }
  if (first.size === 0)
    return unmeasured("No ticket was put into the Iteration (the denominator is 0)");
  const after = [...first].filter(([, at]) => at > start).map(([id]) => id);
  return {
    value: round(after.length / first.size),
    numerator: after.length,
    denominator: first.size,
    tickets: after,
  };
}

/** @param {any} f */
function heavyPerReviewed(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("No ticket has a review record (the denominator is 0)");
  const heavy = r.reduce((sum, g) => sum + (g.reviews.heavy ?? 0), 0);
  return { value: round(heavy / r.length), numerator: heavy, denominator: r.length };
}

/** チケットの ID（t12）の番号 */
const ticketNumber = (/** @type {string} */ id) => Number(id.replace(/^t/, ""));

/** @param {any} f @param {any} ctx */
function escapedDefectRate(f, ctx) {
  if (!ctx.allSources) return unmeasured("dg metrics sources (no filter) could not be read");
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const withOrigin = ctx.allSources.filter(
    (/** @type {any} */ t) => Array.isArray(t.origin) && t.origin.length > 0,
  );
  if (withOrigin.length === 0) return unmeasured("No ticket has a recorded origin yet");
  const first = withOrigin.reduce((/** @type {any} */ a, /** @type {any} */ t) =>
    ticketNumber(t.id) < ticketNumber(a.id) ? t : a,
  );
  if (!first.iteration)
    return unmeasured(
      `The first ticket with a recorded origin, ${first.id}, has no Iteration, so the first Iteration that can be measured is not known`,
    );
  const firstIndex = ctx.order.indexOf(first.iteration);
  if (ctx.order.indexOf(f.id) < firstIndex) {
    return unmeasured(
      `This Iteration is earlier than the Iteration (${first.iteration}) of the first ticket with a recorded origin, ${first.id}, so origin was not recorded yet`,
    );
  }
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("No ticket has a review record (the denominator is 0)");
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
  return {
    value: round(escaped.size / r.length),
    numerator: escaped.size,
    denominator: r.length,
    pairs,
    origin_causes: causeCounts(pairs),
  };
}

/**
 * 直したチケットごとの origin_cause の数。origin_cause は直したチケットに 1 つなので、直したチケットごとに 1 回数える
 * （2 件を直した 1 件を 2 回数えない）
 * @param {{fixed_by: string, origin_cause: string | null}[]} pairs
 */
function causeCounts(pairs) {
  /** @type {Record<string, number>} */
  const causes = {};
  for (const cause of fixersOf(pairs).values()) {
    const key = cause ?? "null";
    causes[key] = (causes[key] ?? 0) + 1;
  }
  return causes;
}

/** 直したチケット → その origin_cause（組に出た順） */
function fixersOf(/** @type {{fixed_by: string, origin_cause: string | null}[]} */ pairs) {
  return new Map(pairs.map((p) => [p.fixed_by, p.origin_cause]));
}

/** @param {any} f @param {any} ctx */
function escapedSpecCauseRate(f, ctx) {
  const escaped = escapedDefectRate(f, ctx);
  if (escaped.value === null) return escaped;
  const fixers = fixersOf(/** @type {any} */ (escaped).pairs);
  if (fixers.size === 0) return unmeasured("No escaped defect (the denominator is 0)");
  const spec = [...fixers].filter(([, c]) => c === "ticket" || c === "plan").map(([id]) => id);
  return {
    value: round(spec.length / fixers.size),
    numerator: spec.length,
    denominator: fixers.size,
    tickets: spec,
    origin_causes: /** @type {any} */ (escaped).origin_causes,
  };
}

/** 大きすぎるとみなす変更行（定義の文の「more than 500」） */
const OVERSIZED_LINES = 500;

/** @param {any} f */
function oversizedTicketRate(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const sized = f.byTicket
    .map((/** @type {any} */ g) => ({ ticket: g.key, lines: linesOf(g.lines) ?? 0 }))
    .filter((/** @type {{lines: number}} */ s) => s.lines >= 1);
  if (sized.length === 0) return unmeasured("No ticket has changed lines (the denominator is 0)");
  const over = sized.filter((/** @type {{lines: number}} */ s) => s.lines > OVERSIZED_LINES);
  return {
    value: round(over.length / sized.length),
    numerator: over.length,
    denominator: sized.length,
    tickets: over,
  };
}

/** @param {any} f @param {any} ctx */
function concurrentOverlapRate(f, ctx) {
  if (!f.sources) return unmeasured("dg metrics sources --iteration could not be read");
  if (!f.tickets) return unmeasured("dg ticket list --iteration could not be read");
  const byId = new Map(f.tickets.map((/** @type {any} */ t) => [t.id, t]));
  const filesNull = f.sources.filter((/** @type {any} */ t) => t.files == null).length;
  /** @type {{id: string, files: Set<string>, start: number, end: number}[]} */
  const known = [];
  let noPeriod = 0;
  for (const s of f.sources.filter((/** @type {any} */ t) => t.files != null)) {
    const t = byId.get(s.id);
    // 作業の期間の終わりは lead-time と同じ。PR のあるチケットは PR の mergedAt、PR がなく手元でマージした記録があるチケットは merged.at
    const merged = t?.pr != null ? (f.mergedAt?.[t.pr] ?? null) : (t?.merged?.at ?? null);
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
      ...unmeasured(
        `No ticket has both its changed files and its work period (the denominator is 0)${ctx.gh.usable ? "" : ` (${ctx.gh.reason})`}`,
      ),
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
function retriesPerTicket(f) {
  if (!f.total || !f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  if (typeof f.total.retries !== "number") return unmeasured("total.retries is missing");
  if (f.byTicket.length === 0) return unmeasured("No ticket has a Run (the denominator is 0)");
  const top = f.byTicket
    .filter((/** @type {any} */ g) => (g.retries ?? 0) > 0)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => b.retries - a.retries)
    .slice(0, 3)
    .map((/** @type {any} */ g) => ({ ticket: g.key, retries: g.retries }));
  return {
    value: round(f.total.retries / f.byTicket.length),
    numerator: f.total.retries,
    denominator: f.byTicket.length,
    top,
  };
}

/** @param {any} f */
function toolErrorsPerTicket(f) {
  if (!f.total || !f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const missing = f.total.missing?.tool_errors ?? null;
  const errors = f.total.tools?.errors;
  if (typeof errors !== "number")
    return { ...unmeasured("total.tools.errors is null"), missing_tool_errors: missing };
  if (f.byTicket.length === 0) return unmeasured("No ticket has a Run (the denominator is 0)");
  return {
    value: round(errors / f.byTicket.length),
    numerator: errors,
    denominator: f.byTicket.length,
    missing_tool_errors: missing,
  };
}

/** @param {any} f */
function tokensPerLine(f) {
  if (!f.total) return unmeasured("dg metrics show could not be read");
  const lines = f.total.lines;
  const perLine = lines?.per_line;
  const changed = linesOf(lines) ?? 0;
  const extra = {
    lines: changed,
    lines_missing: lines?.missing ?? null,
    active_seconds_per_line:
      typeof f.total.active_seconds === "number" && changed > 0
        ? round(f.total.active_seconds / changed)
        : null,
    missing_active_seconds: f.total.missing?.active_seconds ?? null,
    check_ratio: f.total.check_ratio ?? null,
  };
  if (!perLine || perLine.output == null || perLine.input_cache == null) {
    return {
      ...unmeasured(
        "total.lines.per_line is null (the changed lines or the tokens could not be read)",
      ),
      ...extra,
    };
  }
  return { value: { output: perLine.output, input_cache: perLine.input_cache }, ...extra };
}

/** 本文の「Target metric: <perspective> <metric ID>, <direction>」の行（dg guide retro の「Filing tickets」） */
const TARGET_METRIC_LINE = /^\s*Target metric:\s*([\w-]+)\s+([\w-]+),\s*(higher|lower)\s*$/m;

/** @param {any} f @param {any} ctx */
function prevTryMovedRate(f, ctx) {
  if (!f.prevId) return unmeasured("There is no previous closed Iteration");
  if (!f.prevTry) return unmeasured(`dg ticket list --label retro-${f.prevId} could not be read`);
  const label = `retro-${f.prevId}`;
  if (f.prevTry.length === 0)
    return unmeasured(`No ticket has the label ${label} (the denominator is 0)`);
  const prevFacts = ctx.factsById.get(f.prevId);
  const tickets = [];
  let noTarget = 0;
  for (const t of f.prevTry) {
    const m = typeof t.body === "string" ? TARGET_METRIC_LINE.exec(t.body) : null;
    if (!m) {
      noTarget++;
      continue;
    }
    const [, perspective, metric, direction] = m;
    const before = prevFacts ? ctx.valueOf(perspective, metric, prevFacts) : null;
    const after = ctx.valueOf(perspective, metric, f);
    const moved =
      before !== null &&
      after !== null &&
      (direction === "higher" ? after > before : after < before);
    tickets.push({
      ticket: t.id,
      status: t.status,
      metric: `${perspective} ${metric}`,
      direction,
      before,
      after,
      moved,
    });
  }
  if (tickets.length === 0)
    return {
      ...unmeasured(`No ticket with the label ${label} names a target metric`),
      no_target: noTarget,
    };
  const moved = tickets.filter((t) => t.moved).length;
  return {
    value: round(moved / tickets.length),
    numerator: moved,
    denominator: tickets.length,
    label,
    tickets,
    not_done: tickets.filter((t) => t.status !== "done").length,
    no_target: noTarget,
  };
}

/** 指標 ID ごとの計算。引数は回ごとの事実（IterationFacts）と全体の文脈 */
const CALCULATORS = {
  "tokens-total": tokensTotal,
  "tickets-and-lines": ticketsAndLines,
  "lead-time": leadTime,
  "label-breakdown": labelBreakdown,
  "added-after-start-rate": addedAfterStartRate,
  "heavy-per-reviewed": heavyPerReviewed,
  "escaped-defect-rate": escapedDefectRate,
  "escaped-spec-cause-rate": escapedSpecCauseRate,
  "oversized-ticket-rate": oversizedTicketRate,
  "concurrent-overlap-rate": concurrentOverlapRate,
  "retries-per-ticket": retriesPerTicket,
  "tool-errors-per-ticket": toolErrorsPerTicket,
  "tokens-per-line": tokensPerLine,
  "prev-try-moved-rate": prevTryMovedRate,
};

/**
 * 指標がこのスクリプトの対象かを決める。対象外なら理由を返し、対象なら null
 * @param {string} id
 * @param {string | undefined} definition
 */
export function outOfScopeReason(id, definition) {
  if (!Object.hasOwn(EXPECTED_DEFINITIONS, id))
    return "Out of scope: this script does not know the metric ID";
  if (definition !== EXPECTED_DEFINITIONS[/** @type {keyof typeof EXPECTED_DEFINITIONS} */ (id)]) {
    return "Out of scope: the definition differs from the text this script expects (compute it from the definition)";
  }
  return null;
}

/**
 * config の retro.perspectives の各指標を、回ごとの事実から計算し、各回の値に評価（grade）を付ける
 * @param {import("./retro-metrics.d.mts").RetroInput} input
 */
export function computeRetroMetrics(input) {
  const perspectives = input.perspectives ?? {};
  const factsById = new Map(
    [...(input.previous ?? []), ...input.iterations].map((it) => [it.id, it]),
  );
  /** @type {any} */
  const ctx = {
    gh: input.gh,
    allSources: input.allSources,
    order: input.order,
    labels: input.labels ?? null,
    factsById,
  };
  /**
   * ねらう指標（prev-try-moved-rate が読む）の、その回の評価に使う数。config にない・対象外・数でない指標は null。
   * prev-try-moved-rate 自身をねらう行は、計算が自分を呼び続けないよう null にする
   * @param {string} perspective @param {string} id @param {any} facts
   */
  ctx.valueOf = (perspective, id, facts) => {
    const m = perspectives[perspective]?.metrics?.[id];
    if (!m || id === "prev-try-moved-rate" || outOfScopeReason(id, m.definition)) return null;
    return gradedNumber(id, CALCULATORS[/** @type {keyof typeof CALCULATORS} */ (id)](facts, ctx));
  };
  const metrics = [];
  for (const [perspective, p] of Object.entries(perspectives)) {
    for (const [id, m] of Object.entries(p?.metrics ?? {})) {
      const reason = outOfScopeReason(id, m?.definition);
      if (reason) {
        metrics.push({ perspective, id, status: "out_of_scope", reason });
        continue;
      }
      const calc = CALCULATORS[/** @type {keyof typeof CALCULATORS} */ (id)];
      const grade = m?.grade ?? null;
      /** @type {Record<string, unknown>} */
      const values = {};
      for (const it of input.iterations) {
        const result = calc(it, ctx);
        const letter = gradeLetter(grade, gradedNumber(id, result));
        const marks = valueMarks(id, result, it.id === input.target);
        values[it.id] = {
          ...result,
          grade: letter,
          marks,
          reference: letter !== "—" && marks.length > 0,
        };
      }
      metrics.push({ perspective, id, status: "computed", grade_criterion: grade, values });
    }
  }
  return {
    target: input.target,
    iterations: input.iterations.map((it) => it.id),
    gh: input.gh,
    metrics,
    perspectives: perspectiveGrades(metrics, input.target),
  };
}
