// 振り返りの推薦の指標（MT-7・ADR-035）。既定の観点ごとに、数え方・出どころ・測れないもの・評価の基準の出発点の値を英語で持つ。
// 既定の観点の定義（config の retro.perspectives.*.metrics）には入れない：採用した指標が 1 つもない観点に、
// 振り返り（dg guide retro の候補の表）がここを提示し、人が承認したものだけを dg retro metric が config.yaml に書く。
// 形は承認した定義と同じ（retroMetricSchema）なので、承認されたらそのまま記録できる。
// 推薦に置くのは、値が回ごとに動いて判断の材料になる指標（ほぼ動かない割合や、ほかの指標と同じ動きをする指標は置かない）。
// 評価の基準（grade）の境目は出発点の値で、チームが直近の回の値を見て承認のときに直す

import type { RetroGrade, RetroMetric } from "./config.js";

/** 推薦の指標。既定の観点の ID → 指標の ID → 定義（出す順に並べる） */
export const RECOMMENDED_RETRO_METRICS: Readonly<
  Record<string, Readonly<Record<string, RetroMetric>>>
> = {
  outcome: {
    "added-after-start-rate": {
      definition:
        "Of the tickets that were ever put into <S> (each ticket once, by its first entry: the first event of the ticket whose changes have the field iteration with to <S>), the share whose first entry is later than the started_at of <S>. Give the IDs of those tickets with it. Treat an Iteration with no started_at, or a history that is shallow or incomplete, as unmeasured",
      sources: [
        "dg history --iteration <S> (events[].id, at, changes[].field, to; shallow, incomplete)",
        "dg iteration show <S> (started_at)",
      ],
      unmeasured:
        "Whether the goal statement itself was met, and whether a ticket was added for a need found during the Iteration or for one that the planning missed",
      grade: { better: "lower", a: 0.2, b: 0.5 },
    },
  },
  review: {
    "heavy-per-reviewed": {
      definition:
        "The number of heavy findings per ticket that has one or more review records (the sum of reviews.heavy ÷ the number of tickets whose reviews.recorded is 1 or more)",
      sources: ["dg metrics show --iteration <S> --by ticket (reviews.heavy, reviews.recorded)"],
      unmeasured: "Defects found after the merge",
      grade: { better: "lower", a: 0.2, b: 0.5 },
    },
    "escaped-defect-rate": {
      definition:
        "Of the tickets of <S> that have one or more review records, the share that is in the recorded origin of one or more other tickets (tickets[].origin of metrics sources with no filter). Do not count from refs or the bodies. Give the pairs of tickets counted and the count of each origin_cause with it. Tickets filed before origin was recorded have none, so treat an Iteration earlier than the Iteration of the first ticket with a recorded origin (the smallest ID whose origin is not empty) as unmeasured, not 0",
      sources: [
        "dg metrics sources --limit 1 (tickets[].origin, origin_cause, iteration; files is not read)",
        "dg metrics show --iteration <S> --by ticket (reviews.recorded)",
      ],
      unmeasured:
        "Defects not found yet (the count can grow in later Iterations, so a recent Iteration comes out lower), defects fixed without being made a ticket, and fixes whose origin was not recorded",
      grade: { better: "lower", a: 0.05, b: 0.15 },
    },
  },
  spec: {
    "escaped-spec-cause-rate": {
      definition:
        "Of the escaped defects of <S> (the tickets whose recorded origin names one or more tickets of <S> that have one or more review records: the fixing tickets of the pairs of escaped-defect-rate), the share whose origin_cause is ticket or plan. A defect with no origin_cause stays in the denominator. Give the IDs counted and the count of each origin_cause with it. Treat an Iteration with no escaped defect, and an Iteration earlier than the Iteration of the first ticket with a recorded origin, as unmeasured, not 0",
      sources: [
        "dg metrics sources --limit 1 (tickets[].origin, origin_cause, iteration; files is not read)",
        "dg metrics show --iteration <S> --by ticket (reviews.recorded)",
      ],
      unmeasured:
        "Flaws of a ticket or a plan that the implementer or the review made up for before the merge, defects not found yet, and fixes whose origin_cause was not recorded",
      grade: { better: "lower", a: 0.2, b: 0.5 },
    },
  },
  slicing: {
    "oversized-ticket-rate": {
      definition:
        "Of the tickets with one or more changed lines (additions + deletions), the share whose changed lines are more than 500 (a starting limit: write the size the team decides). Give the IDs of those tickets and their changed lines with it",
      sources: ["dg metrics show --iteration <S> --by ticket (lines.additions, lines.deletions)"],
      unmeasured: "Whether the large tickets could have been divided, and whether the PRs collided",
      grade: { better: "lower", a: 0.1, b: 0.25 },
    },
    "concurrent-overlap-rate": {
      definition:
        "Of the tickets of <S> whose PR's changed files could be read, the share that has another ticket of <S> with one or more changed files in common and an overlapping work period (from the ticket's branch_at to the PR's mergedAt). Leave out the tickets whose files is null and give their count with it. Give the overlapping pairs and the number of files in common with it",
      sources: [
        "dg metrics sources --iteration <S> (tickets[].files, files_unknown)",
        "dg ticket list --iteration <S> --include-abandoned (branch_at, pr)",
        "gh pr view <PR> --json mergedAt",
      ],
      unmeasured:
        "Whether the overlapping pairs actually conflicted (became CONFLICTING, or needed a commit to resolve the conflict), and whether the overlap is in the same lines",
      grade: { better: "lower", a: 0.2, b: 0.4 },
    },
  },
  stability: {
    "retries-per-ticket": {
      definition:
        "The number of retries per ticket that has one or more Runs (total.retries ÷ the number of groups of --by ticket). Give the three tickets with the most retries and their counts with it",
      sources: [
        "dg metrics show --iteration <S> --by ticket (total.retries, groups[].key, groups[].retries)",
      ],
      unmeasured: "The cause of the retries, and detours inside a Run that was not retried",
      grade: { better: "lower", a: 0.5, b: 1 },
    },
    "tool-errors-per-ticket": {
      definition:
        "The number of failed tool calls per ticket that has one or more Runs (total.tools.errors ÷ the number of groups of --by ticket). Give the number of Runs with no count (total.missing.tool_errors) with it, and treat an Iteration whose total.tools.errors is null as unmeasured",
      sources: [
        "dg metrics show --iteration <S> --by ticket (total.tools.errors, total.missing.tool_errors, groups[].key)",
      ],
      unmeasured:
        "Which failures cost time (a denied call and a failed test count the same), and the failures of the Runs with no count",
      grade: { better: "lower", a: 1.5, b: 2.5 },
    },
  },
  cost: {
    "tokens-per-line": {
      definition:
        "The tokens per changed line. Show output and input_cache separately and do not add them together; the grade reads output. Give with it the number of tickets with no changed lines (lines.missing), the active seconds per changed line (total.active_seconds ÷ (lines.additions + lines.deletions); active_seconds also holds the Runs of the tickets with no lines and leaves out the Runs counted in missing.active_seconds, so give both counts), and check_ratio (the share of the active time spent running checks and tests)",
      sources: [
        "dg metrics show --iteration <S> (total.lines.per_line, total.lines.missing, total.lines.additions, total.lines.deletions, total.active_seconds, total.missing.active_seconds, total.check_ratio)",
      ],
      unmeasured: "Whether it was worth the value of the outcome",
      grade: { better: "lower", a: 120, b: 180 },
    },
  },
  improvement: {
    "prev-try-moved-rate": {
      definition:
        "Of the tickets with the label retro-<previous S> of the previous retrospective that name a target metric (the line `Target metric: <perspective> <metric ID>, <direction>` in the body, where the direction is higher or lower), the share whose target metric moved in the direction aimed at from <previous S> to <S> (compare the two values computed by the metric's definition; a value that did not change or is unmeasured is not a move). Give each ticket with its metric and the two values, the number of those tickets that are not done, and the number of tickets with the label that name no target metric (left out of the share) with it",
      sources: [
        "dg ticket list --label retro-<previous S> --include-abandoned (id, status)",
        "dg ticket show <ID> (body: the Target metric line)",
        "dg config show (retro.perspectives: the definition of each target metric)",
      ],
      unmeasured:
        "Whether the Try caused the move (the other changes of the Iteration move the value too), and the Tries that name no target metric",
      grade: { better: "higher", a: 0.7, b: 0.4 },
    },
  },
};

/** 表のセルに入れる文。列の区切り（|）と改行で表が崩れないようにする */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

/**
 * 評価の基準を 1 行の文にする（dg guide retro の表の「Grade」の列）。基準のない指標は「—」（評価しない）。
 * 境目はその値を含むので、higher は ≥、lower は ≤ で書く
 */
export function retroGradeText(grade: RetroGrade | undefined): string {
  if (grade === undefined) return "—";
  const sign = grade.better === "higher" ? "≥" : "≤";
  return `${grade.better} is better: A ${sign} ${grade.a}, B ${sign} ${grade.b}, otherwise C`;
}

/**
 * 推薦の指標の表（Markdown）。dg guide retro の候補の表に差し込む（guide.ts の `{{recommended_metrics}}`）。
 * 1 行が 1 指標で、出どころはコマンドごとにコードの書式にして `;` で並べる
 */
export function recommendedRetroMetricsTable(): string {
  const rows = Object.entries(RECOMMENDED_RETRO_METRICS).flatMap(([perspective, metrics]) =>
    Object.entries(metrics).map(
      ([id, m]) =>
        `| \`${perspective}\` | \`${id}\` | ${cell(m.definition)} | ${m.sources
          .map((s) => `\`${cell(s)}\``)
          .join("; ")} | ${cell(m.unmeasured ?? "")} | ${retroGradeText(m.grade)} |`,
    ),
  );
  return [
    "| Perspective | Metric ID | How to count | Sources | Unmeasured part | Grade |",
    "| ----------- | --------- | ------------ | ------- | --------------- | ----- |",
    ...rows,
  ].join("\n");
}
