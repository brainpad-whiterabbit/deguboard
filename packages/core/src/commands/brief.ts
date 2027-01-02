// サブエージェントに渡す文（brief・EX-3、ADR-011）。役（実装・見直し・手直し）とチケットの事実から、貼る文を組む。読み取りだけで、データは書き換えない。
// 役が行う手順は guide の節の本文を文に入れる（EX-5）。サブエージェントに guide を読ませず、dg next・dg brief・dg flow next が同じ本文を返す。
// 文の組み立ては純粋な関数（composeBrief）に置き、brief コマンドと dg next が事実を渡して使う。定型の文はエージェントが読むので英語だけにする（CL-8。2 本立てにしない）。
// どの役の文も先頭に印を置き、フックが Run を開け閉めする。手直しのやり直しの理由は、サブエージェントが run retry-reason で開いている Run に書き足す（RN-7・RN-8）

import { z } from "zod";
import { findBranchWorktree } from "../git/worktree.js";
import { composeGuide } from "../guide/guide.js";
import { type Promote, workHandlingOf } from "../model/promote.js";
import { prUnused } from "../model/review-mode.js";
import { FINDING_CAUSES, OPENED_STEPS, REVIEW_STEP } from "../model/run.js";
import {
  type AcceptanceItem,
  gateLevelOf,
  gateScopeOf,
  parseAcceptance,
  type Ticket,
} from "../model/ticket.js";
import { findingKey, findingText, latestRoundSince, splitFindings } from "../run/findings.js";
import { readReviewFindings } from "../run/review-list.js";
import { shellQuote as q } from "../shell-quote.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { openPlanOf, ticketRef } from "./helpers.js";
import { hooksSilentWarning, takeHookWarnings } from "./hook-sessions.js";
import { staleSkillWarningsOf } from "./skill-files.js";
import { baseOfTicket } from "./ticket-base.js";

/** 文を組む役。implement は実装（claim の step）、review は見直し、fix は手直し（reclaim の step） */
const BRIEF_ROLES = ["implement", "review", "fix"] as const;
export type BriefRole = (typeof BRIEF_ROLES)[number];

/** 役が行う手順の節（guide のトピックと節の名前）。文には節の本文を入れる */
const BRIEF_GUIDE: Record<BriefRole, { topic: string; section: string }> = {
  implement: { topic: "work", section: "Implement" },
  review: { topic: "review", section: "Review" },
  fix: { topic: "review", section: "Fix findings" },
};

/** 文に入れる事実。step は役が開く Run の step。guideText は BRIEF_GUIDE の節の本文（見出しを除き、config を埋めたもの） */
export interface BriefFacts {
  id: string;
  title: string;
  pr: number | undefined;
  branch: string | undefined;
  worktree: string | null;
  acceptance: AcceptanceItem[];
  step: string;
  plan: { id: string; scope: string | null; approach: string | null } | null;
  /** コードのリモートの名前。リモートがなければ null（見直しの差分は手元の base と比べる） */
  remote: string | null;
  /** チケットの base のブランチ名（記録がなければ config の git.base_branch。commands/ticket-base.ts の baseOfTicket） */
  baseBranch: string;
  /** PR を使わない形か（config の review.mode が local）。真なら PR の代わりに作業ブランチを渡し、ready は dg ready で行う */
  local: boolean;
  /**
   * 統合チケット（TK-16）なら、その `promote`（model/promote.ts の workHandlingOf）。作業ブランチは from そのもので worktree がないので、
   * 実装と見直しの文は worktree を前提にせず、from にコミットも push もさせない（t1345）
   */
  promote?: Promote | undefined;
  guideText: string;
}

export interface Brief {
  ticket: string;
  role: BriefRole;
  /** 役が開く Run の step（文の先頭の印の step。fix はもう一度の claim が開くのと同じ step） */
  step: string;
  /** サブエージェントに貼る文。先頭の行が印 */
  text: string;
}

/** git diff に渡す範囲。作業ブランチがまだなければ、読み手が埋める <branch> を囲まずに置く */
const diffRange = (base: string, branch: string | undefined): string =>
  branch === undefined ? `${q(base)}...<branch>` : q(`${base}...${branch}`);

/** 文の事実から、役の文を組む（純粋な関数。文の形の正本はテストのスナップショット） */
export function composeBrief(role: BriefRole, f: BriefFacts, findings?: string): string {
  /** 箇条書きの 1 行（見出しと本文を続ける） */
  const item = (label: string, body: string) => `- ${label}: ${body}`;
  const id = f.id;
  // 見直しの役は読むだけ（しない：ファイルを変える）なので、場所の文言を分ける
  const scope =
    role === "review"
      ? "Read the files only; do not change them."
      : "Edit files only inside this worktree.";
  // 統合チケットには worktree がない（claim が作らない。TK-16）。実装と見直しは作業の場所を from の checkout にさせず、
  // 元のリポジトリの worktree から読ませる。from は長く続くブランチなので、コミットも push もさせない（t1345）。
  // 手直しは from を base にした別のチケットで行う（guide-work の「Advancing a promote ticket」）ので、文は変えない
  const promote = role === "fix" ? undefined : f.promote;
  const where = promote
    ? item(
        "Location",
        `no worktree. ${id} is a promote ticket (${promote.from} into ${promote.to}): its branch is ${promote.from} itself, a long-lived branch that the claim did not check out. Work from the main worktree of the repository, and do not create a worktree for ${promote.from} or check it out. ${role === "review" ? scope : `Do not commit to ${promote.from} or push it.`}`,
      )
    : item(
        "Location",
        `worktree ${f.worktree ?? "(set by the claim; check it with dg --json --actor agent ticket show)"}, branch ${f.branch ?? "(set by the claim; check the branch in ticket show)"}. ${scope}`,
      );
  const plan = f.plan
    ? [
        f.plan.scope !== null ? item(`Plan ${f.plan.id} scope`, f.plan.scope) : undefined,
        f.plan.approach !== null ? item("Approach", f.plan.approach) : undefined,
      ].filter((line): line is string => line !== undefined)
    : [];
  const acceptance = [
    item("Acceptance criteria", ""),
    ...(f.acceptance.length > 0
      ? f.acceptance.map((a) => `  ${a.index}. ${a.text}`)
      : ["  (none in the body; ask the parent which items to check)"]),
  ];
  const tools =
    role === "review"
      ? item(
          "Tools",
          "read files with Read. Do not write source with Bash cat, heredoc, or sed -i.",
        )
      : item(
          "Tools",
          "read files with Read and edit them with Edit. Do not read or write source with Bash cat, heredoc, or sed -i.",
        );
  const never = (body: string) => item("Do not", body);
  const returns = (body: string) => item("Return", body);
  const runLine = (body: string) => item("Run", body);
  const marker = `deguboard: ticket=${id} step=${f.step}`;
  // 役の手順の節の本文を、区切りの行で挟んで入れる（見出しは区切りの行の名前で示す）
  const steps = [
    `--- Steps: ${BRIEF_GUIDE[role].section} ---`,
    f.guideText,
    "--- End of steps ---",
  ];
  // PR を使わない形（local）では PR を作らず、作業ブランチを見直しに渡す。ready は dg ready で、dg pr ready は拒まれる（t1244）
  const readyCommand = f.local ? "`dg ready`" : "`dg pr ready`";
  const target = f.local ? "the work branch" : "the PR";

  // 統合チケットの実装には、作るものもコミットするものもない。PR を使う形は from から to への PR を作り、
  // local の形はpush の場面の検証だけをする（実装の Run はフックがコミットを待たずに閉じる。hook-run-judge.ts）
  if (role === "implement" && promote) {
    const gateLine =
      "the result of the verification of the push scene, `dg gate push " +
      id +
      "` (passed or not, which verifications ran or were reused (their names), and the SHA); and anything the human should know.";
    return [
      marker,
      f.local
        ? `Check promote ticket ${id} "${f.title}" (${promote.from} into ${promote.to}) before the review. There is nothing to implement or commit, and no PR to make: config's review.mode is local.`
        : `Make the pull request of promote ticket ${id} "${f.title}" from ${promote.from} into ${promote.to} as a draft. There is nothing to implement or commit.`,
      where,
      item(
        "Base",
        f.local
          ? `${f.baseBranch} (the ticket's base branch: \`dg merge\` merges ${promote.from} into it).`
          : `${f.baseBranch} (the ticket's base branch: make the PR with \`gh pr create --draft --base ${q(f.baseBranch)} --head ${q(promote.from)}\`).`,
      ),
      ...plan,
      item(
        "Conventions",
        f.local
          ? "Follow the agent instruction file at the repository root, and the steps below where they apply: run the verification of the push scene on the tip of " +
              promote.from +
              " (dg runs it in a temporary worktree that it makes and removes). Make no commit: the hook closes the implementation Run when you stop, with no commit to wait for."
          : `Follow the agent instruction file at the repository root, and the steps below where they apply: run the verification of the push scene on the tip of ${promote.from} (dg runs it in a temporary worktree that it makes and removes). Write the ticket ID (${id}) in the PR body.`,
      ),
      ...steps,
      ...acceptance,
      tools,
      runLine(
        "the marker on the first line makes the hook open and close the implementation Run. Do not open or close a Run. The parent has already claimed the ticket.",
      ),
      never(
        f.local
          ? `claim, unclaim, iteration add, Plan operations, launching a reviewer, committing to or pushing ${promote.from}, making a PR, making the ticket ready (\`dg ready\`), merge (\`dg merge\`), \`ticket check\`, or work on other tickets. Report what needs a change in what you return.`
          : `claim, unclaim, iteration add, Plan operations, launching a reviewer, committing to or pushing ${promote.from}, making the PR ready (\`dg pr ready\`), merge, \`ticket check\`, \`ticket update --pr\`, or work on other tickets. Report what needs a change in what you return.`,
      ),
      returns(
        (f.local
          ? "the acceptance criteria you checked (by number) and those you could not (with reasons); "
          : "the draft PR's URL and number; the acceptance criteria you checked (by number) and those you could not (with reasons); ") +
          gateLine,
      ),
    ].join("\n");
  }

  if (role === "implement") {
    return [
      marker,
      f.local
        ? `Implement ticket ${id} "${f.title}" and commit it on the work branch. Make no PR: config's review.mode is local.`
        : `Implement ticket ${id} "${f.title}" and create the PR as a draft.`,
      where,
      // 手順の節（guide）はどのチケットにも同じ文なので、このチケットの base はここで名指しする（PR の向き先。TK-15）
      item(
        "Base",
        f.local
          ? `${f.baseBranch} (the ticket's base branch: the work branch was cut from it and \`dg merge\` merges into it).`
          : `${f.baseBranch} (the ticket's base branch: the work branch was cut from it, so make the PR with \`--base ${q(f.baseBranch)}\`).`,
      ),
      ...plan,
      // local の形では、Run の開始より後の作業ブランチのコミットでフックが実装の Run を success で閉じる（t1305）。
      // 途中でコミットして親に尋ねると、終わっていない実装が見直しへ進むため、コミットは終わってからに限る
      item(
        "Conventions",
        f.local
          ? "Follow the agent instruction file at the repository root, and the steps below. Commit on the work branch, and push it when the code has a remote. Commit (and push) only when the implementation is finished; do not commit before you stop to ask a question, because a commit marks the implementation as done."
          : `Follow the agent instruction file at the repository root, and the steps below. Write the ticket ID (${id}) in the PR body.`,
      ),
      ...steps,
      ...acceptance,
      tools,
      runLine(
        "the marker on the first line makes the hook open and close the implementation Run. Do not open or close a Run. The parent has already claimed the ticket.",
      ),
      never(
        f.local
          ? "claim, unclaim, iteration add, Plan operations, launching a reviewer, making a PR, making the ticket ready (`dg ready`), merge (`dg merge`), `ticket check`, or work on other tickets. Do not fix things outside the scope; report them in what you return."
          : "claim, unclaim, iteration add, Plan operations, launching a reviewer, making the PR ready (`dg pr ready`), merge, `ticket check`, `ticket update --pr`, or work on other tickets. Do not fix things outside the scope; report them in what you return.",
      ),
      returns(
        (f.local
          ? "the latest commit of the work branch (hash) and whether you pushed it; the acceptance criteria you checked (by number) and those you could not (with reasons); the sources you reread and what you changed there"
          : "the draft PR's URL and number; the acceptance criteria you checked (by number) and those you could not (with reasons); the sources you reread and what you changed there") +
          "; the result of the verification before the push, `dg gate push " +
          id +
          "` (passed or not, which verifications ran or were reused (their names), and the SHA); and anything the human should know.",
      ),
    ].join("\n");
  }

  if (role === "review") {
    return [
      marker,
      `Review ${target} for ticket ${id} "${f.title}" as a reviewer separate from the implementer.`,
      where,
      item(
        "Diff",
        // コードのリモートがなければ取り込む先がないので、手元の base と作業ブランチの差分を読ませる（t1239）
        // 統合チケットの from は手元で checkout しないので、取り込んだリモートの from と比べる（t1345）
        f.remote
          ? `After \`git fetch ${q(f.remote)}\`, look at \`git diff ${diffRange(`${f.remote}/${f.baseBranch}`, promote ? `${f.remote}/${promote.from}` : f.branch)}\`.`
          : `The code has no remote, so do not fetch; look at \`git diff ${diffRange(f.baseBranch, f.branch)}\`.`,
      ),
      item(
        "Ticket body",
        `Read the body and acceptance criteria in \`dg --json --actor agent ticket show ${id}\`.`,
      ),
      item(
        "Conventions",
        "Follow the agent instruction file at the repository root, and the steps below. Run `dg --json --actor agent gate review " +
          id +
          "` (the verification of the review scene, on the pushed tip; the parent ran it before launching you, so it reuses the result remembered for that commit) and use its result.",
      ),
      ...steps,
      tools,
      runLine(
        "the marker on the first line makes the hook open and close the review Run. Do not open or close a Run.",
      ),
      item(
        "Record",
        `Before returning the list, write the findings as a JSON array (each with severity (heavy or light), category, cause (${FINDING_CAUSES.join(", ")}), file, line, reason, and fix; the shape and the meaning of each cause are in \`dg run review-result --help\`) to a temporary file outside the repository, and record it once with \`dg --json --actor agent run review-result ${id} --findings-file <file>\`. Use \`[]\` if there are no findings. dg works out the counts and whether the review passed.`,
      ),
      never(
        "change files in the repository, commit, push, write anything to dg other than the Run, or look at other tickets.",
      ),
      // 参考の節との食い違いは前の回の軽い指摘が記録に残り PR の本文に入るので、回ごとに重ねて数えない（s51 は 17 件のうち 5 件が重ね。t1364）
      returns(
        `a list of findings split into heavy (missed acceptance criteria, bugs, docs left stale by a promise, procedure, or rule ${f.local ? "this change" : "this PR"} changed, details added to an ADR or requirements, rule violations) and light (wording, preference, older drift from the docs), each with file and line, reason, and how to fix it; and the result of \`dg gate review ` +
          id +
          "` (passed or not, which verifications ran or were reused (their names), and the SHA). Report mismatches with the references section (`## References` or `## 参考` in the body) under the light findings, and do not count them as heavy. Do not report again a mismatch that an earlier review already reported (it is in `review_findings` of `ticket show`); report only the files that the fixes since then newly spread to.",
      ),
    ].join("\n");
  }

  // fix（手直し）。印でフックが fix の Run を開き、理由はサブエージェントが run retry-reason で書き足す（RN-8）
  return [
    marker,
    f.local
      ? `Fix the findings on the work branch for ticket ${id} "${f.title}". Fix them on the same branch, commit, and push when the code has a remote.`
      : `Fix the findings on the PR for ticket ${id} "${f.title}". Fix them on the same branch and push.`,
    // local には PR がないので、PR の行は出さない
    ...(f.local
      ? []
      : [
          item(
            "PR",
            `${f.pr !== undefined ? `#${f.pr}` : "(check pr in ticket show)"} (keep it as a draft; do not mark it ready)`,
          ),
        ]),
    where,
    item(
      "Findings to fix",
      findings ??
        "(paste the list of findings here: the heavy findings, the light findings about the wording of acceptance criteria, and the light findings a human asked to have fixed, returned by the reviewer or the human reviewer, each with file and line, reason, and how to fix it)",
    ),
    item(
      "Before you start fixing",
      `Run \`dg --json --actor agent run retry-reason ${id} --reason <summary of finding 1> --reason <summary of finding 2> …\` once, as a standalone command, to write the retry reasons on the fix Run. Repeat --reason once per finding you fix (the number of reasons is the retry count). Write only the findings from the reviewer or the human reviewer, not fixes for failed checks. Each summary is one line and must not contain secrets, command strings, or paths.`,
    ),
    item(
      "Scope of the fix",
      // 手直しに渡す軽い指摘は受け入れ条件の文と人が頼んだものだけ。ほかは直さずに Iteration の見直しへ回し、往復を減らす（t1302）
      `Only the findings listed. Do not fix other light findings from the review: they stay ${f.local ? "in the parent's report" : "in the PR body"} for the Iteration review. Return the reasons for the listed findings you leave unfixed.`,
    ),
    item(
      "Conventions",
      "Follow the agent instruction file at the repository root, and the steps below. Before you push, run `dg --json --actor agent gate push " +
        id +
        `\` and confirm it passes (the verification of the push scene, on the latest commit; it also remembers the result for that commit. ${readyCommand} runs the verification of the ready scene).`,
    ),
    ...steps,
    ...acceptance,
    tools,
    runLine(
      "the marker on the first line makes the hook open and close the fix Run. Do not open or close a Run (do not use claim, `run start`, or `run finish`).",
    ),
    never(
      f.local
        ? "claim, unclaim, making the ticket ready (`dg ready`), merge (`dg merge`), `ticket check`, or work on other tickets."
        : "claim, unclaim, making the PR ready (`dg pr ready`), merge, `ticket update --pr`, `ticket check`, or work on other tickets.",
    ),
    returns(
      "the commits you made (hash and summary) and whether you pushed; the listed findings you did not fix, with reasons; the acceptance criteria you checked (by number) and those you could not (with reasons); the result of `dg gate push " +
        id +
        "` before the push (passed or not, which verifications ran or were reused (their names), and the SHA); and anything the human should know.",
    ),
  ].join("\n");
}

/**
 * 手直しの文に入れる指摘：最新の見直しの重い指摘と、受け入れ条件の文言に当たる軽い指摘（t600）、親が手直しに渡した軽い指摘（t639）。
 * 見直しの一覧がなければ undefined（文は貼る場所を空けて返す）。一覧はデータのブランチの記録から読み、親が書き写さない
 * （担当を付け替えて引き継いだ別のマシンでも、前の人の見直しの指摘が入る）
 */
async function latestFixFindings(ctx: CommandContext, ticket: Ticket): Promise<string | undefined> {
  const stored = await readReviewFindings(ctx.repo, ticket.id);
  // 作業ブランチの最新の回。一覧なしの回（数だけ）なら前の回の一覧は使わず、貼る場所を空ける
  const round = stored && latestRoundSince(stored.rounds, ticket.branch_at);
  if (!round?.findings) return undefined;
  // 親が手直しに渡した軽い指摘（run handoff）も直す指摘に入れる（t639）
  const { fix, unfixedLight } = splitFindings(round.findings, ctx.config.review.heavy_categories);
  const handed = new Set((round.handed ?? []).map(findingKey));
  const toFix = [...fix, ...unfixedLight.filter((f) => handed.has(findingKey(f)))];
  if (toFix.length === 0) return "(the latest review has no findings to fix)";
  return toFix.map((f) => `- ${findingText(f)}`).join("\n");
}

/** 役の文を、チケットの事実（ブランチの worktree・Plan・git の設定）と役の節の本文から組む */
export async function briefOf(
  ctx: CommandContext,
  ticket: Ticket,
  role: BriefRole,
  opts: { findings?: string | undefined } = {},
): Promise<{ brief: Brief; warnings: string[] }> {
  // 手直しの指摘は、渡されなければ見直しの記録から読む（渡されたものはそのまま使う）
  const findings =
    opts.findings ?? (role === "fix" ? await latestFixFindings(ctx, ticket) : undefined);
  const step =
    role === "implement" ? OPENED_STEPS.claim : role === "fix" ? OPENED_STEPS.reclaim : REVIEW_STEP;
  const doc = ctx.store.require("ticket", ticket.id);
  const plan = openPlanOf(ctx.store, ticket.id);
  const details = plan?.data.details?.[ticket.id];
  const guide = BRIEF_GUIDE[role];
  const note = await composeGuide(guide.topic, ctx.config, ctx.repo.topLevel, guide.section);
  const facts: BriefFacts = {
    id: ticket.id,
    title: ticket.title,
    pr: ticket.pr,
    branch: ticket.branch,
    worktree: ticket.branch ? await findBranchWorktree(ctx.repo, ticket.branch) : null,
    acceptance: parseAcceptance(doc.body) ?? [],
    step,
    plan: plan
      ? { id: plan.id, scope: details?.scope ?? null, approach: details?.approach ?? null }
      : null,
    // このクローンにある config の git.remote（なければ null）
    remote: ctx.repo.codeRemote,
    baseBranch: baseOfTicket(ctx, ticket),
    local: prUnused(ctx.repo),
    promote: workHandlingOf(ticket).promote,
    // 節の見出しは区切りの行に書くので外す（本文だけを入れる）
    guideText: note.text.replace(/^[^\n]*\n*/, ""),
  };
  // low・free の段は見直しを判定しない（TK-9）。頼めば品質ゲートに効かない見直しの Run が増えるので、止めずに警告する
  const level = gateLevelOf(ticket);
  const gateWarnings =
    role === "review" && !gateScopeOf(level).review
      ? [
          `The gate level of ${ticket.id} is ${level}, so the review is skipped in the flow and dg gate does not judge it (dg next goes to ready). Raise the level with dg ticket update ${ticket.id} --gate high if a review is needed`,
        ]
      : [];
  // 文の先頭の印で Run を開け閉めするのはフック。このセッションに届いていなければ Run は黙って残らないので知らせる（t697）
  const silent = await hooksSilentWarning(ctx.repo.localDir, ctx.env ?? process.env);
  return {
    brief: {
      ticket: ticket.id,
      role,
      step,
      text: composeBrief(role, facts, findings),
    },
    warnings: [...gateWarnings, ...note.warnings, ...(silent ? [silent] : [])],
  };
}

// 要件 EX-3（brief は deguboard-local の報告済みの印のほかは書かない）・TK-9（段が low・free の見直しの警告）
export const brief = defineCommand({
  name: "brief",
  positionals: ["ticket"],
  group: "brief",
  summary:
    "Compose the text to hand to a sub-agent (it writes nothing but the mark of reported hook warnings in deguboard-local). For each role (implement, review, fix), returns text whose first line is the marker `deguboard: ticket=<id> step=<step>` (the hook opens and closes the Run from the marker). " +
    "The text includes the location (worktree and branch), the Plan's scope and approach, conventions, the role's steps (the body of the guide section), the acceptance criteria, tools (Read and Edit), how to treat the Run, what not to do, and what to return. For review it includes the call that records the result; for fix it includes the findings to fix (from the latest review record: the heavy findings, the light findings that match acceptance criteria wording, and the light findings a human asked to have fixed and the parent handed over with run handoff; the other light findings are left out; findings passed in are used instead) and the call that writes the reasons for the retry (run retry-reason). " +
    "When config's review.mode is local (no PR is used), the text speaks of the work branch instead of a PR: the implementer commits on it and makes no PR, and the text names dg ready and dg merge instead of dg pr ready. " +
    "For a promote ticket (one with promote: { from, to }; it has no worktree), the implement and review texts name no worktree: they work from the main worktree, do not check out, commit to, or push from, and the review compares the remote's from with to. The implement text asks for the pull request from from into to (gh pr create --draft --base <to> --head <from>), or, when review.mode is local, only for the verification of the push scene, with nothing to commit. " +
    "For a review of a ticket whose gate level is low or free, it warns that the flow skips the review (it still returns the text). " +
    "It also warns with the dg hook warnings not reported yet, and marks them reported in deguboard-local (see dg hook --help), and with the installed dg Skills that are older than this dg, or that a dg of the same version wrote with different contents (update them with dg skill install; Skills written by a newer dg are not reported). " +
    "The fixed text is in English. Ticket content stays in the words it was written in. It is the same text as the brief for dg next's implement, review, and fix steps",
  input: z.object({
    ticket: ticketRef,
    role: z
      .enum(BRIEF_ROLES)
      .describe("Role. implement (implementation), review (review), or fix (fix)"),
    findings: z
      .string()
      .optional()
      .describe(
        "List of findings to fix, for the fix text (what the reviewer or a person's review returned). When omitted, the heavy findings, the light findings that match acceptance criteria, and the light findings handed over with run handoff are taken from the latest review record; if there is no record, returns with a blank space to paste into",
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const ticket = ctx.store.require("ticket", input.ticket).data;
    const { brief, warnings } = await briefOf(ctx, ticket, input.role, {
      findings: input.findings,
    });
    // next と同じく、まだ知らせていないフックの警告（t756）と古い Skill（t858）を知らせる（briefOf は next も使うので、ここで足す）
    return ok<Brief>(brief, undefined, [
      ...warnings,
      ...(await takeHookWarnings(ctx.repo.localDir)),
      ...(await staleSkillWarningsOf(ctx.repo.topLevel, ctx.env ?? process.env)),
    ]);
  },
});

export const briefCommands = [brief];
