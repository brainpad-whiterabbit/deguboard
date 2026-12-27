// 振り返りの推薦の指標（MT-7・ADR-035）。既定の観点ごとに、数え方・出どころ・測れないもの・（評価する指標は）評価の基準の出発点の値を英語で持つ。
// 既定の観点の定義（config の retro.perspectives.*.metrics）には入れない：採用した指標が 1 つもない観点に、
// 振り返り（dg guide retro の候補の表）がここを提示し、人が承認したものだけを dg retro metric が config.yaml に書く。
// 形は承認した定義と同じ（retroMetricSchema）なので、承認されたらそのまま記録できる。
// 推薦に置くのは、値が回ごとに動いて判断の材料になる指標（ほぼ動かない割合や、ほかの指標と同じ動きをする指標は置かない）。
// 評価の基準（grade）の境目は出発点の値で、チームが直近の回の値を見て承認のときに直す。
// 規模（scale）の指標は良い向きがないので評価の基準を持たない（値だけを出す）。ほかの指標の評価を読む前提として置き、
// 評価する指標に上げるときは、チームが dg retro metric で基準を足す

import type { RetroGrade, RetroMetric } from "./config.js";

/** 推薦の指標。既定の観点の ID → 指標の ID → 定義（出す順に並べる） */
export const RECOMMENDED_RETRO_METRICS: Readonly<
  Record<string, Readonly<Record<string, RetroMetric>>>
> = {
  scale: {
    "tokens-total": {
      definition:
        "The total tokens of the Runs of <S>, as two numbers: output (total.output) and input_cache (total.input + total.cache_read + total.cache_write). Show the two separately and do not add them together. Give the number of Runs (total.runs), the number of Runs with no count for each value (total.missing.input, output, cache_read, cache_write), and the number of Runs whose usage is estimated (total.estimated_runs) with it. Treat a number whose value is null as unmeasured, not 0",
      sources: [
        "dg metrics show --iteration <S> (total.output, total.input, total.cache_read, total.cache_write, total.runs, total.missing, total.estimated_runs)",
      ],
      unmeasured:
        "The tokens of the Runs with no count, of work done with no Run, and of the tickets carried over (their Runs follow the ticket's current Iteration)",
    },
    "tickets-and-lines": {
      definition:
        "The number of tickets of <S> by how they ended: done, abandoned, and carried over (the tickets taken out of <S> when it was closed), and the changed lines of the tickets of <S> that have lines (the sum of lines.additions and the sum of lines.deletions, with their total). Leave out the lines of promote tickets (the tickets with promote: their PR carries again the changes of the tickets merged into the branch they bring in), whether they have lines or not. Give the number of done tickets with no lines (promote tickets not counted) and the number of promote tickets left out with it",
      sources: [
        "dg iteration show <S> (progress.by_status.done, progress.by_status.abandoned, carried_over)",
        "dg ticket list --iteration <S> --include-abandoned (status, promote, lines.additions, lines.deletions)",
      ],
      unmeasured:
        "The changed lines of work with no merged PR (lines are recorded only from a merged PR, so every ticket has none when config's review.mode is local), the work done on the carried-over tickets, and how much of the lines is generated or moved text",
    },
    "lead-time": {
      definition:
        "The lead time of each done ticket of <S> that has both a branch_at and a merge time: the hours from branch_at to the merge (mergedAt of the ticket's PR; for a ticket with no PR and a merge record, merged.at of the ticket, which is what dg merge records when config's review.mode is local). Give the median and the maximum, the ID of the ticket with the maximum, and the number of done tickets left out (no branch_at, or no merge time) with it. Treat an Iteration where every done ticket is left out as unmeasured",
      sources: [
        "dg ticket list --iteration <S> --include-abandoned (id, status, branch_at, pr, merged.at)",
        "gh pr view <PR> --json mergedAt",
      ],
      unmeasured:
        "The time from filing to the claim, the time of an earlier claim of a ticket that was claimed again (branch_at is the time the current branch was recorded), the tickets done with no branch, and how much of the time was waiting for a human",
    },
    "label-breakdown": {
      definition:
        "For each axis of the labels (axes[] of label list, when its state is on), the breakdown of the tickets of <S> by the labels of that axis: per label, the number of tickets that carry it (names compared in lowercase), the tokens of those tickets (output, and input_cache = input + cache_read + cache_write, shown separately), and their changed lines (lines.additions + lines.deletions). Leave the lines of promote tickets (the tickets with promote: their PR carries again the changes of the tickets merged into the branch they bring in) out of the changed lines, and keep them in the number of tickets and the tokens. A ticket with two labels of one axis counts in both, and the tickets with no label of the axis are one row of their own. When the board has no axes (state is undecided or off), make one breakdown by each label that the tickets carry. Give the number of tickets with no Run, with no lines (promote tickets not counted), and of promote tickets left out of the lines with it",
      sources: [
        "dg label list (state, axes[].name, axes[].labels[].name)",
        "dg ticket list --iteration <S> --include-abandoned (id, labels, promote, lines.additions, lines.deletions)",
        "dg metrics show --iteration <S> --by ticket (groups[].key, groups[].output, groups[].input, groups[].cache_read, groups[].cache_write)",
      ],
      unmeasured:
        "The tokens of the tickets with no Run and the lines of the tickets with no lines (left out of the sums, not 0), the labels that are not in the vocabulary (they belong to no axis), and how a ticket with several labels of one axis divides between them",
    },
  },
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
        "Of the tickets with one or more changed lines (additions + deletions), the share whose changed lines are more than 500 (a starting limit: write the size the team decides). metrics show leaves out the lines of promote tickets (their PR carries again the changes of the tickets merged into the branch they bring in), so they are in neither count. Give the IDs of those tickets and their changed lines, and the number of promote tickets left out (lines.excluded_promote of the groups added up), with it",
      sources: [
        "dg metrics show --iteration <S> --by ticket (lines.additions, lines.deletions, lines.excluded_promote)",
      ],
      unmeasured: "Whether the large tickets could have been divided, and whether the PRs collided",
      grade: { better: "lower", a: 0.1, b: 0.25 },
    },
    "concurrent-overlap-rate": {
      definition:
        "Of the tickets of <S> whose changed files could be read, the share that has another ticket of <S> with one or more changed files in common and an overlapping work period (from the ticket's branch_at to the merge: mergedAt of the ticket's PR; for a ticket with no PR and a merge record, merged.at of the ticket, which is what dg merge records when config's review.mode is local). Leave out the tickets whose files is null, and the tickets with no branch_at or no merge time, and give the two counts with it. Give the overlapping pairs and the number of files in common with it",
      sources: [
        "dg metrics sources --iteration <S> (tickets[].files, files_unknown)",
        "dg ticket list --iteration <S> --include-abandoned (branch_at, pr, merged.at)",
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
        "The tokens per changed line. Show output and input_cache separately and do not add them together; the grade reads output. Give with it the number of tickets with no changed lines (lines.missing), the number of promote tickets whose lines and tokens metrics show leaves out of the tokens per changed line (lines.excluded_promote), the active seconds per changed line (total.active_seconds ÷ (lines.additions + lines.deletions); active_seconds also holds the Runs of the tickets with no lines and of the promote tickets, and leaves out the Runs counted in missing.active_seconds, so give both counts), and check_ratio (the share of the active time spent running checks and tests)",
      sources: [
        "dg metrics show --iteration <S> (total.lines.per_line, total.lines.missing, total.lines.excluded_promote, total.lines.additions, total.lines.deletions, total.active_seconds, total.missing.active_seconds, total.check_ratio)",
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
