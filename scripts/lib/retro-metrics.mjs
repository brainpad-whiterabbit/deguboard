// 振り返りの定義済みの指標（config の retro.perspectives）を、dg・gh の出力から計算し、評価の基準（grade）で A / B / C を付け、
// 分母の小さい値と暫定の値に印を付けて観点の評価から外す純粋な関数（t1275・t1282・t1293）。
// dg・gh・ファイルは読まない。読むのは scripts/retro-metrics.mjs で、確かめるのは test/scripts/retro-metrics.test.ts。
// 計算が前提にする定義の文は 2 種類ある。推薦の指標（packages/core/src/model/retro-recommended.ts）の定義の文は、ここには写さず、
// 入口（scripts/retro-metrics.mjs）がビルド済みの core から読み、expectedDefinitions で ID → 文にして input.expected に渡す。
// このリポジトリのチームが推薦と違う文で承認した定義は、ほかに正本を読める所がない（config はチケットのデータの側にあり、
// 照合される側でもある）ので、文を計算と組にして TEAM_METRICS に持つ（t1539）。
// config の定義の文がどちらとも 1 字でも違えば、計算の中身が定義とずれるおそれがあるので値を出さず対象外（status が out_of_scope）とする
// （推薦の定義を変えたら、ここの計算も直す。推薦の指標と CALCULATORS の指標がそろうことはテストが見る。
// チームの定義を変えたら、TEAM_METRICS の文と計算を一緒に直す）。
// 理由・未計測の理由・エラーの文は、エージェントと利用者が読む dg の出力と同じく英語で書く

/**
 * 推薦の指標（観点の ID → 指標の ID → 定義）を、指標の ID → 定義の文にする
 * @param {Readonly<Record<string, Readonly<Record<string, { definition: string }>>>>} recommended
 * @returns {Record<string, string>}
 */
export function expectedDefinitions(recommended) {
  return Object.fromEntries(
    Object.values(recommended).flatMap((metrics) =>
      Object.entries(metrics).map(([id, m]) => [id, m.definition]),
    ),
  );
}

/** 対象の回の前に数える閉じた回の数の上限 */
const RECENT_LIMIT = 3;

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
const SMALL_DENOMINATOR = 5;

/**
 * 後の回に値が増える指標（定義の unmeasured の文が、後で見つかる分で値が増えると書くもの）。対象の回の値は「暫定」。
 * 定義の文が想定の文と同じでなければ計算しないので、unmeasured の文を読まずに ID で持つ。
 * escaped-spec-cause-rate も後の回に分母が増えるが、比は上にも下にも動くので「増える」指標には入れない
 */
const GROWING_METRICS = new Set(["escaped-defect-rate"]);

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
function gradedNumber(id, result) {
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

/**
 * promote チケット（TK-16）か。ticket list の要素の promote の有無だけで決める（metrics show の行数の集計と同じ）。
 * その PR は統合する元のブランチに入った各チケットの変更をもう一度運ぶので、行数を足すと同じ変更を二重に数える
 */
function isPromote(/** @type {any} */ t) {
  return t?.promote != null;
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
  let excludedPromote = 0;
  for (const t of f.tickets) {
    // promote チケットは行数があってもなくても和に入れず、lines のない done にも数えない（metrics show の excluded_promote と同じ）
    if (isPromote(t)) excludedPromote++;
    else if (t.lines) {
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
    excluded_promote: excludedPromote,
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
    promote: isPromote(t),
    lines: linesOf(t.lines),
  }));
  /** @param {string} label @param {typeof tickets} members */
  const row = (label, members) => {
    let output = 0;
    let ic = 0;
    let lines = 0;
    for (const m of members) {
      // Run のないチケットのトークン・lines のないチケットの変更行は 0 にせず和から除く（数は全体の no_run・no_lines に添える）。
      // promote チケットの変更行も和から除く（数は全体の excluded_promote に添える）。トークンとチケットの数には入れたまま
      if (m.group) {
        output += m.group.output ?? 0;
        ic += inputCache(m.group) ?? 0;
      }
      if (!m.promote && m.lines !== null) lines += m.lines;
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
    no_lines: tickets.filter((t) => !t.promote && t.lines === null).length,
    excluded_promote: tickets.filter((t) => t.promote).length,
  };
}

/**
 * 推薦の定義の added-after-start-rate（回に入れたすべてのチケットを数える）
 * @param {any} f
 */
function addedAfterStartRate(f) {
  const entries = firstEntries(f);
  return "first" in entries ? addedAfterStart(entries.first, entries.start) : entries;
}

/**
 * チームの定義の added-after-start-rate（audit-<S>・release-<S> のラベルのチケットを分母からも外す）。
 * ラベルは定義の出どころの ticket list --iteration から読む。後で別の回へ移したチケットは一覧になくラベルがわからないので、
 * 外さずに数え、その ID を labels_unknown に添える
 * @param {any} f
 */
function addedAfterStartRateWithoutProcedure(f) {
  const entries = firstEntries(f);
  if (!("first" in entries)) return entries;
  if (!f.tickets) return unmeasured("dg ticket list --iteration could not be read");
  const labels = new Map(f.tickets.map((/** @type {any} */ t) => [t.id, t.labels ?? []]));
  const procedure = new Set([`audit-${f.id}`, `release-${f.id}`]);
  const kept = new Map(
    [...entries.first].filter(
      ([id]) =>
        !(labels.get(id) ?? []).some((/** @type {string} */ l) => procedure.has(l.toLowerCase())),
    ),
  );
  return {
    ...addedAfterStart(kept, entries.start),
    left_out_by_label: entries.first.size - kept.size,
    labels_unknown: [...kept.keys()].filter((id) => !labels.has(id)),
  };
}

/** 最初に入れた時刻が start より後のチケットの割合 */
function addedAfterStart(/** @type {Map<string, number>} */ first, /** @type {number} */ start) {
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

/**
 * 回に入れたことのあるチケット → 最初に入れた時刻と、回を始めた時刻。わからなければ未計測の結果
 * @param {any} f
 * @returns {{first: Map<string, number>, start: number} | {value: null, unmeasured: string}}
 */
function firstEntries(f) {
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
  return { first, start };
}

/** @param {any} f */
function heavyPerReviewed(f) {
  if (!f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const r = reviewed(f.byTicket);
  if (r.length === 0) return unmeasured("No ticket has a review record (the denominator is 0)");
  const heavy = r.reduce((sum, g) => sum + (g.reviews.heavy ?? 0), 0);
  return { value: round(heavy / r.length), numerator: heavy, denominator: r.length };
}

/** @param {any} f */
function ticketCauseFindingsPerReviewed(f) {
  if (!f.total || !f.byTicket) return unmeasured("dg metrics show --by ticket could not be read");
  const missing = f.total.missing?.review_causes ?? null;
  // 原因の数のない見直しの Run が 1 つでもあれば、合計が実際より小さくなるので未計測（定義の文のとおり）
  if (missing !== 0)
    return {
      ...unmeasured(
        missing === null
          ? "total.missing.review_causes is missing"
          : "Some review Runs have no cause counts (total.missing.review_causes is not 0)",
      ),
      missing_review_causes: missing,
    };
  const r = reviewed(f.byTicket);
  if (r.length === 0)
    return {
      ...unmeasured("No ticket has a review record (the denominator is 0)"),
      missing_review_causes: missing,
    };
  const sum = (/** @type {"heavy" | "light"} */ weight, /** @type {"ticket" | "plan"} */ cause) =>
    r.reduce((n, g) => n + (g.reviews.causes?.[weight]?.[cause] ?? 0), 0);
  const causes = {
    heavy: { ticket: sum("heavy", "ticket"), plan: sum("heavy", "plan") },
    light: { ticket: sum("light", "ticket"), plan: sum("light", "plan") },
  };
  const findings =
    causes.heavy.ticket + causes.heavy.plan + causes.light.ticket + causes.light.plan;
  return {
    value: round(findings / r.length),
    numerator: findings,
    denominator: r.length,
    causes,
    missing_review_causes: missing,
  };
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
    // promote チケットの組は metrics show が行数を数えない（additions が null）ので、上の分子と分母には入らない
    excluded_promote: f.byTicket.reduce(
      (/** @type {number} */ n, /** @type {any} */ g) => n + (g.lines?.excluded_promote ?? 0),
      0,
    ),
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
    lines_excluded_promote: lines?.excluded_promote ?? null,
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

/** 推薦の指標の ID ごとの計算。引数は回ごとの事実（IterationFacts）と全体の文脈 */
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

/** このスクリプトが計算できる推薦の指標の ID（推薦の指標とそろうことはテストが見る） */
export const CALCULATED_METRICS = Object.keys(CALCULATORS);

/**
 * このリポジトリのチームが推薦と違う文で承認した指標の、定義の文（config の retro.perspectives の文そのまま）と計算。
 * 推薦と同じ ID（added-after-start-rate）は、推薦の文なら CALCULATORS の計算、この文ならここの計算を使う
 * @type {Record<string, {definition: string, calculate: (f: any, ctx: any) => any}>}
 */
export const TEAM_METRICS = {
  "added-after-start-rate": {
    definition:
      "Of the tickets that were ever put into <S> (each ticket once, by its first entry: the first event of the ticket whose changes have the field iteration with to <S>), leaving out the tickets with the label audit-<S> or release-<S> (the audit and the release file them after the start by procedure), the share whose first entry is later than the started_at of <S>. Give the IDs of those tickets and the number of tickets left out by label with it. Treat an Iteration with no started_at, or a history that is shallow or incomplete, as unmeasured",
    calculate: addedAfterStartRateWithoutProcedure,
  },
  "ticket-cause-findings-per-reviewed": {
    definition:
      "The number of review findings whose cause is ticket or plan, heavy and light together (the sum of reviews.causes.heavy.ticket, heavy.plan, light.ticket, and light.plan over the tickets of <S>), per ticket of <S> that has one or more review records (reviews.recorded is 1 or more). Give the count of each of the four with it, and the number of review Runs with no cause counts (total.missing.review_causes); when that number is not 0, treat the value as unmeasured",
    calculate: ticketCauseFindingsPerReviewed,
  },
};

/**
 * 指標の定義の文に合う計算を選ぶ。合うものがなければ、対象外の理由を返す
 * @param {string} id
 * @param {string | undefined} definition
 * @param {Readonly<Record<string, string>>} expected 推薦の定義の文（expectedDefinitions の結果）
 * @returns {{calculate: (f: any, ctx: any) => any} | {reason: string}}
 */
function selectCalculator(id, definition, expected) {
  const team = Object.hasOwn(TEAM_METRICS, id) ? TEAM_METRICS[id] : null;
  if (team && definition === team.definition) return { calculate: team.calculate };
  const recommended = Object.hasOwn(CALCULATORS, id) && Object.hasOwn(expected, id);
  if (recommended && definition === expected[id])
    return { calculate: CALCULATORS[/** @type {keyof typeof CALCULATORS} */ (id)] };
  if (team)
    return {
      reason:
        "Out of scope: the definition differs from the text this script expects, which is in TEAM_METRICS of scripts/lib/retro-metrics.mjs (if the team changed the definition, update the text and the calculation there; until then compute it from the definition)",
    };
  // 推薦の文はビルド済みの core から読むので、retro-recommended.ts を変えてビルドし直していなければ、
  // config の文が新しい定義と同じでも違うと出る。その直し方を理由に添える
  if (recommended)
    return {
      reason:
        "Out of scope: the definition differs from the text this script expects, which is read from the built core (if the recommended definition changed, rebuild with mise run setup; otherwise compute it from the definition)",
    };
  return { reason: "Out of scope: this script does not know the metric ID" };
}

/**
 * 指標がこのスクリプトの対象かを決める。対象外なら理由を返し、対象なら null
 * @param {string} id
 * @param {string | undefined} definition
 * @param {Readonly<Record<string, string>>} expected
 */
export function outOfScopeReason(id, definition, expected) {
  const selected = selectCalculator(id, definition, expected);
  return "reason" in selected ? selected.reason : null;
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
    if (!m || id === "prev-try-moved-rate") return null;
    const selected = selectCalculator(id, m.definition, input.expected);
    return "reason" in selected ? null : gradedNumber(id, selected.calculate(facts, ctx));
  };
  const metrics = [];
  for (const [perspective, p] of Object.entries(perspectives)) {
    for (const [id, m] of Object.entries(p?.metrics ?? {})) {
      const selected = selectCalculator(id, m?.definition, input.expected);
      if ("reason" in selected) {
        metrics.push({ perspective, id, status: "out_of_scope", reason: selected.reason });
        continue;
      }
      const grade = m?.grade ?? null;
      /** @type {Record<string, unknown>} */
      const values = {};
      for (const it of input.iterations) {
        const result = selected.calculate(it, ctx);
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
