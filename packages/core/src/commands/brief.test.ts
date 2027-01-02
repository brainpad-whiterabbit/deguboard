import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  asHuman,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { composeGuide } from "../guide/guide.js";
import { openContext } from "./context.js";
import { brief, composeBrief, type BriefFacts } from "./brief.js";
import { runCommand } from "./define.js";
import { next, type NextStep } from "./next.js";
import { runReviewResult } from "./run.js";
import { findCommand } from "./registry.js";
import { configSet } from "./config.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketUpdate } from "./ticket.js";
import { workflowSet } from "./workflow.js";

// 依頼文の組み立ては同期を確かめないので、データのリモートのない initializedLocalFixture で回す（SY-6）
afterEach(runCleanups);

/** 文の事実。対象は t12 の実装中のチケット（PR #7・feat/t12）に既定の値を入れる */
const facts = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  id: "t12",
  title: "右の列を細くする",
  pr: 7,
  branch: "feat/t12",
  worktree: "/work/deguboard.worktrees/feat/t12",
  acceptance: [
    { index: 1, text: "列の幅が 240px になる", checked: false },
    { index: 2, text: "狭い画面で折り返さない", checked: false },
  ],
  step: "implement",
  plan: { id: "p3", scope: "右の列の CSS だけ", approach: "幅の変数を 1 つ足す" },
  remote: "origin",
  baseBranch: "main",
  local: false,
  guideText: "1. 検査を通す\n2. 読み直した正本を直す",
  ...over,
});

describe("サブエージェントに渡す文の形（brief）", () => {
  it("定型の文は英語だけで、チケットの中身は書いた言葉のまま入れる。実装・見直し・手直しの文の形は固定", () => {
    expect(composeBrief("implement", facts())).toMatchInlineSnapshot(`
      "deguboard: ticket=t12 step=implement
      Implement ticket t12 "右の列を細くする" and create the PR as a draft.
      - Location: worktree /work/deguboard.worktrees/feat/t12, branch feat/t12. Edit files only inside this worktree.
      - Base: main (the ticket's base branch: the work branch was cut from it, so make the PR with \`--base main\`).
      - Plan p3 scope: 右の列の CSS だけ
      - Approach: 幅の変数を 1 つ足す
      - Conventions: Follow the agent instruction file at the repository root, and the steps below. Write the ticket ID (t12) in the PR body.
      --- Steps: Implement ---
      1. 検査を通す
      2. 読み直した正本を直す
      --- End of steps ---
      - Acceptance criteria: 
        1. 列の幅が 240px になる
        2. 狭い画面で折り返さない
      - Tools: read files with Read and edit them with Edit. Do not read or write source with Bash cat, heredoc, or sed -i.
      - Run: the marker on the first line makes the hook open and close the implementation Run. Do not open or close a Run. The parent has already claimed the ticket.
      - Do not: claim, unclaim, iteration add, Plan operations, launching a reviewer, making the PR ready (\`dg pr ready\`), merge, \`ticket check\`, \`ticket update --pr\`, or work on other tickets. Do not fix things outside the scope; report them in what you return.
      - Return: the draft PR's URL and number; the acceptance criteria you checked (by number) and those you could not (with reasons); the sources you reread and what you changed there; the result of the check before the review, \`dg gate t12 --only verify\` before the push (passed or not, which check ran (the name the verify detail gives), and the SHA); and anything the human should know."
    `);
    expect(composeBrief("review", facts({ step: "review" }))).toMatchInlineSnapshot(`
      "deguboard: ticket=t12 step=review
      Review the PR for ticket t12 "右の列を細くする" as a reviewer separate from the implementer.
      - Location: worktree /work/deguboard.worktrees/feat/t12, branch feat/t12. Read the files only; do not change them.
      - Diff: After \`git fetch origin\`, look at \`git diff origin/main...feat/t12\`.
      - Ticket body: Read the body and acceptance criteria in \`dg --json --actor agent ticket show t12\`.
      - Conventions: Follow the agent instruction file at the repository root, and the steps below. On the latest commit, run \`dg --json --actor agent gate t12 --only verify\` (the check before the review; it reuses the result remembered for the same commit) and use its result.
      --- Steps: Review ---
      1. 検査を通す
      2. 読み直した正本を直す
      --- End of steps ---
      - Tools: read files with Read. Do not write source with Bash cat, heredoc, or sed -i.
      - Run: the marker on the first line makes the hook open and close the review Run. Do not open or close a Run.
      - Record: Before returning the list, write the findings as a JSON array (each with severity (heavy or light), category, cause (ticket, plan, implementation, tests, documents, environment, unknown), file, line, reason, and fix; the shape and the meaning of each cause are in \`dg run review-result --help\`) to a temporary file outside the repository, and record it once with \`dg --json --actor agent run review-result t12 --findings-file <file>\`. Use \`[]\` if there are no findings. dg works out the counts and whether the review passed.
      - Do not: change files in the repository, commit, push, write anything to dg other than the Run, or look at other tickets.
      - Return: a list of findings split into heavy (missed acceptance criteria, bugs, docs left stale by a promise, procedure, or rule this PR changed, details added to an ADR or requirements, rule violations) and light (wording, preference, older drift from the docs), each with file and line, reason, and how to fix it; and the result of \`dg gate t12 --only verify\` on the latest commit (passed or not, which check ran (the name the verify detail gives), and the SHA). Report mismatches with the references section (\`## References\` or \`## 参考\` in the body) under the light findings, and do not count them as heavy. Do not report again a mismatch that an earlier review already reported (it is in \`review_findings\` of \`ticket show\`); report only the files that the fixes since then newly spread to."
    `);
    expect(composeBrief("fix", facts({ step: "fix" }))).toMatchInlineSnapshot(`
      "deguboard: ticket=t12 step=fix
      Fix the findings on the PR for ticket t12 "右の列を細くする". Fix them on the same branch and push.
      - PR: #7 (keep it as a draft; do not mark it ready)
      - Location: worktree /work/deguboard.worktrees/feat/t12, branch feat/t12. Edit files only inside this worktree.
      - Findings to fix: (paste the list of findings here: the heavy findings, the light findings about the wording of acceptance criteria, and the light findings a human asked to have fixed, returned by the reviewer or the human reviewer, each with file and line, reason, and how to fix it)
      - Before you start fixing: Run \`dg --json --actor agent run retry-reason t12 --reason <summary of finding 1> --reason <summary of finding 2> …\` once, as a standalone command, to write the retry reasons on the fix Run. Repeat --reason once per finding you fix (the number of reasons is the retry count). Write only the findings from the reviewer or the human reviewer, not fixes for failed checks. Each summary is one line and must not contain secrets, command strings, or paths.
      - Scope of the fix: Only the findings listed. Do not fix other light findings from the review: they stay in the PR body for the Iteration review. Return the reasons for the listed findings you leave unfixed.
      - Conventions: Follow the agent instruction file at the repository root, and the steps below. Before you push, run \`dg --json --actor agent gate t12 --only verify\` and confirm it passes (the check before the review, on the latest commit; it also remembers the result for that commit. The verification of the ready scene runs at \`dg pr ready\`).
      --- Steps: Fix findings ---
      1. 検査を通す
      2. 読み直した正本を直す
      --- End of steps ---
      - Acceptance criteria: 
        1. 列の幅が 240px になる
        2. 狭い画面で折り返さない
      - Tools: read files with Read and edit them with Edit. Do not read or write source with Bash cat, heredoc, or sed -i.
      - Run: the marker on the first line makes the hook open and close the fix Run. Do not open or close a Run (do not use claim, \`run start\`, or \`run finish\`).
      - Do not: claim, unclaim, making the PR ready (\`dg pr ready\`), merge, \`ticket update --pr\`, \`ticket check\`, or work on other tickets.
      - Return: the commits you made (hash and summary) and whether you pushed; the listed findings you did not fix, with reasons; the acceptance criteria you checked (by number) and those you could not (with reasons); the result of \`dg gate t12 --only verify\` before the push (passed or not, which check ran (the name the verify detail gives), and the SHA); and anything the human should know."
    `);
  });

  it("どの役の文も先頭の行に印があり、手直しの文は claim で Run を開かせない（印と claim で二重にしない。RN-7）", () => {
    const marked = (role: "implement" | "review" | "fix") =>
      composeBrief(role, facts({ step: role })).split("\n")[0];
    expect(marked("implement")).toBe("deguboard: ticket=t12 step=implement");
    expect(marked("review")).toBe("deguboard: ticket=t12 step=review");
    expect(marked("fix")).toBe("deguboard: ticket=t12 step=fix");
    expect(composeBrief("fix", facts({ step: "fix" }))).not.toContain("ticket claim");
  });

  it("コードのリモートがなければ、見直しの文は fetch をさせず、手元の base と作業ブランチの差分を読ませる（t1239）", () => {
    const text = composeBrief("review", facts({ step: "review", remote: null }));
    expect(text).toContain(
      "- Diff: The code has no remote, so do not fetch; look at `git diff main...feat/t12`.",
    );
    expect(text).not.toContain("git fetch");
  });

  it("文の中のコマンドは、$ を含むブランチ名をそのまま打てるように囲む。まだないブランチの <branch> は囲まない（t1525）", () => {
    const over = { baseBranch: "rel/$x", branch: "t12-$y" };
    expect(composeBrief("implement", facts(over))).toContain("`--base 'rel/$x'`");
    const promote = { from: "dev/$z", to: "rel/$x" };
    expect(composeBrief("implement", facts({ ...over, promote }))).toContain(
      "--base 'rel/$x' --head 'dev/$z'`",
    );
    const review = (more: Partial<BriefFacts>) =>
      composeBrief("review", facts({ ...over, step: "review", ...more }));
    expect(review({})).toContain("`git diff 'origin/rel/$x...t12-$y'`");
    expect(review({ promote })).toContain("`git diff 'origin/rel/$x...origin/dev/$z'`");
    expect(review({ remote: null })).toContain("`git diff 'rel/$x...t12-$y'`");
    expect(review({ branch: undefined })).toContain("`git diff 'origin/rel/$x'...<branch>`");
  });

  it("PR を使わない形（local）では、どの役の文も PR を作らせず、作業ブランチを渡し、ready を dg ready と書く（t1244）", () => {
    const implement = composeBrief("implement", facts({ local: true, pr: undefined }));
    expect(implement).toContain(
      'Implement ticket t12 "右の列を細くする" and commit it on the work branch. Make no PR',
    );
    expect(implement).toContain(
      "Commit on the work branch, and push it when the code has a remote.",
    );
    expect(implement).toContain(
      "Commit (and push) only when the implementation is finished; do not commit before you stop to ask a question",
    );
    expect(implement).toContain("making the ticket ready (`dg ready`), merge (`dg merge`)");
    expect(implement).toContain("- Return: the latest commit of the work branch (hash)");
    const review = composeBrief("review", facts({ step: "review", local: true, pr: undefined }));
    expect(review).toContain('Review the work branch for ticket t12 "右の列を細くする"');
    const fix = composeBrief("fix", facts({ step: "fix", local: true, pr: undefined }));
    expect(fix).toContain(
      "Fix them on the same branch, commit, and push when the code has a remote.",
    );
    expect(fix).not.toContain("- PR:");
    expect(fix).toContain("The verification of the ready scene runs at `dg ready`");
    // 渡さなかった軽い指摘は PR の本文の代わりに親の報告に残る（t1302）
    expect(fix).toContain("they stay in the parent's report for the Iteration review");
    for (const text of [implement, review, fix]) {
      expect(text).not.toMatch(/dg pr ready|ticket update --pr|draft|(the|this) PR/);
    }
  });

  it("統合チケットの実装の文は worktree を前提にせず、from にコミットも push もさせない。PR を使う形は from から to への PR を、local の形は検査だけを頼む（TK-16・t1345）", () => {
    const promoted = (over: Partial<BriefFacts>) =>
      facts({
        branch: "develop",
        worktree: "/home/someone/develop",
        promote: { from: "develop", to: "main" },
        ...over,
      });
    const location =
      "- Location: no worktree. t12 is a promote ticket (develop into main): its branch is develop itself, a long-lived branch that the claim did not check out. Work from the main worktree of the repository, and do not create a worktree for develop or check it out.";
    const pr = composeBrief("implement", promoted({}));
    expect(pr).toContain(
      'Make the pull request of promote ticket t12 "右の列を細くする" from develop into main as a draft. There is nothing to implement or commit.',
    );
    expect(pr).toContain(`${location} Do not commit to develop or push it.`);
    expect(pr).toContain(
      "- Base: main (the ticket's base branch: make the PR with `gh pr create --draft --base main --head develop`).",
    );
    expect(pr).toContain("dg runs it in a temporary worktree that it makes and removes");
    expect(pr).toContain("committing to or pushing develop, making the PR ready (`dg pr ready`)");
    expect(pr).toContain("- Return: the draft PR's URL and number;");
    const local = composeBrief("implement", promoted({ local: true, pr: undefined }));
    expect(local).toContain(
      'Check promote ticket t12 "右の列を細くする" (develop into main) before the review. There is nothing to implement or commit, and no PR to make: config\'s review.mode is local.',
    );
    expect(local).toContain(`${location} Do not commit to develop or push it.`);
    expect(local).toContain(
      "- Base: main (the ticket's base branch: `dg merge` merges develop into it).",
    );
    expect(local).toContain("Make no commit: the hook closes the implementation Run when you stop");
    expect(local).toContain("committing to or pushing develop, making a PR");
    expect(local).toContain("- Return: the acceptance criteria you checked");
    // どちらの形も、人の worktree かもしれない場所を作業の場所に出さず、作業ブランチへのコミット・push を頼まない
    for (const text of [pr, local]) {
      expect(text).not.toContain("/home/someone/develop");
      expect(text).not.toMatch(/Commit on the work branch|before the push/);
    }
    expect(local).not.toMatch(/gh pr create|dg pr ready|draft/);
  });

  it("統合チケットの見直しの文は worktree を出さず、取り込んだリモートの from と to の差分を読ませる。手直しの文は普通のチケットと同じ（t1345）", () => {
    const promote = { from: "develop", to: "main" };
    const review = composeBrief(
      "review",
      facts({ step: "review", branch: "develop", worktree: null, promote }),
    );
    expect(review).toContain(
      "- Location: no worktree. t12 is a promote ticket (develop into main): its branch is develop itself, a long-lived branch that the claim did not check out. Work from the main worktree of the repository, and do not create a worktree for develop or check it out. Read the files only; do not change them.",
    );
    expect(review).toContain("look at `git diff origin/main...origin/develop`.");
    const noRemote = composeBrief(
      "review",
      facts({ step: "review", branch: "develop", worktree: null, promote, remote: null }),
    );
    expect(noRemote).toContain("look at `git diff main...develop`.");
    const fixFacts = facts({ step: "fix", branch: "develop", worktree: null });
    expect(composeBrief("fix", { ...fixFacts, promote })).toBe(composeBrief("fix", fixFacts));
  });

  it("Plan の範囲と方針がなければ、その行は出さない。受け入れ条件がなければ親に聞く旨を出す", () => {
    const text = composeBrief("implement", facts({ plan: null, acceptance: [] }));
    expect(text).not.toContain("Plan p3");
    expect(text).not.toContain("Approach:");
    expect(text).toContain("none in the body");
  });

  it("dg brief は読み取りだけ（write: false）で、CLI・HTTP・MCP が写す一覧にある", () => {
    expect(findCommand("brief")).toMatchObject({ write: false, needs: "store" });
  });
});

describe("dg brief と dg next の文（EX-3）", () => {
  async function prepared() {
    const ctx = await reopenInitialized(await initializedLocalFixture(), {
      actor: { kind: "agent", user: "eiki" },
    });
    // 起票は既定（governance.create: always_ask）でエージェントに人の承認が要る
    await runCommand(ticketCreate, ctx, {
      title: "A",
      body: "## 受け入れ条件\n\n- [ ] 一覧が出る\n",
      approved_by: "human",
    });
    await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
    return ctx;
  }

  it("dg brief は役ごとの文を返し、先頭の印の step は役が開く Run の step と同じ", async () => {
    const ctx = await prepared();
    const implement = (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).data;
    expect(implement).toMatchObject({
      ticket: "t1",
      role: "implement",
      step: "implement",
    });
    expect(implement).not.toHaveProperty("language");
    expect(implement.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=implement");
    expect(implement.text).toContain("1. 一覧が出る");
    const review = (await runCommand(brief, ctx, { ticket: "t1", role: "review" })).data;
    expect(review.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=review");
    // この雛形はコードのリモートがないので、差分は手元の base と比べさせる（t1239）
    expect(review.text).toContain(
      "The code has no remote, so do not fetch; look at `git diff main",
    );
    const fix = (
      await runCommand(brief, ctx, { ticket: "t1", role: "fix", findings: "1. 直す指摘" })
    ).data;
    expect(fix).toMatchObject({ step: "fix" });
    expect(fix.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=fix");
    expect(fix.text).toContain("1. 直す指摘");
  });

  it("実装の文の PR の向き先と、見直しの文の差分は、チケットの base を使う。base のないチケットは config の git.base_branch（TK-15）", async () => {
    const ctx = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t2", base: "release/1.x" });
    const text = async (ticket: string, role: "implement" | "review") =>
      (await runCommand(brief, ctx, { ticket, role })).data.text;
    expect(await text("t2", "implement")).toContain(
      "- Base: release/1.x (the ticket's base branch: the work branch was cut from it, so make the PR with `--base release/1.x`).",
    );
    expect(await text("t2", "review")).toContain("look at `git diff release/1.x...");
    expect(await text("t1", "implement")).toContain("- Base: main (the ticket's base branch");
    expect(await text("t1", "review")).toContain("look at `git diff main...");
  });

  it("統合チケットの dg brief は、from を checkout している worktree があっても作業の場所に出さず、worktree のない手順を出す（TK-16・t1345）", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f, { actor: { kind: "agent", user: "eiki" } });
    // 人が develop を別の worktree で checkout している
    const elsewhere = path.join(f.root, "develop-by-hand");
    await git(f.cloneA, ["worktree", "add", "-q", "-b", "develop", elsewhere]);
    await runCommand(ticketCreate, ctx, {
      title: "develop を main へ",
      promote_from: "develop",
      promote_to: "main",
      approved_by: "human",
    });
    await runCommand(ticketClaim, ctx, { ticket: "t1", no_run: true, approved_by: "human" });
    const implement = (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).data;
    expect(implement.text).toContain("- Location: no worktree. t1 is a promote ticket");
    expect(implement.text).toContain("Do not commit to develop or push it.");
    expect(implement.text).toContain("`gh pr create --draft --base main --head develop`");
    expect(implement.text).not.toContain(elsewhere);
    const review = (await runCommand(brief, ctx, { ticket: "t1", role: "review" })).data;
    expect(review.text).toContain("- Location: no worktree.");
    expect(review.text).not.toContain(elsewhere);
  });

  it("段が low・free のチケットで見直しの文を求めると、文を返したうえで警告する。high・段なし・ほかの役では警告しない", async () => {
    const ctx = await prepared();
    const gateWarnings = async (ticket: string, role: "implement" | "review" | "fix") =>
      (await runCommand(brief, ctx, { ticket, role, findings: "1. 指摘" })).warnings.filter((w) =>
        w.includes("gate level"),
      );
    expect(await gateWarnings("t1", "review")).toEqual([]);
    for (const gate of ["low", "free"] as const) {
      await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate });
      const result = await runCommand(brief, ctx, { ticket: "t1", role: "review" });
      expect(result.data.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=review");
      expect(result.warnings).toContainEqual(
        expect.stringContaining(`The gate level of t1 is ${gate}`),
      );
      expect(await gateWarnings("t1", "implement")).toEqual([]);
      expect(await gateWarnings("t1", "fix")).toEqual([]);
    }
    await runCommand(ticketUpdate, ctx, { ticket: "t1", gate: "high" });
    expect(await gateWarnings("t1", "review")).toEqual([]);
  });

  it("dg brief は英語の名前の節（## Acceptance criteria）の受け入れ条件も文に入れる", async () => {
    const ctx = await prepared();
    await runCommand(ticketCreate, ctx, {
      title: "C",
      body: "## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] 英語の節の項目\n",
      approved_by: "human",
    });
    const implement = (await runCommand(brief, ctx, { ticket: "t3", role: "implement" })).data;
    expect(implement.text).toContain("1. 英語の節の項目");
  });

  it("役の文は指す節の本文を入れ、guide を読ませる文がない。dg next の brief も同じ本文", async () => {
    const ctx = await prepared();
    // 節の見出しを除いた本文。文の中では区切りの行に挟まれる
    const body = async (topic: string, section: string) =>
      (await composeGuide(topic, ctx.config, ctx.repo.topLevel, section)).text
        .split("\n")
        .slice(1)
        .join("\n")
        .trim();
    const cases = [
      { role: "implement", topic: "work", section: "Implement" },
      { role: "review", topic: "review", section: "Review" },
      { role: "fix", topic: "review", section: "Fix findings" },
    ] as const;
    for (const { role, topic, section } of cases) {
      const text = (await runCommand(brief, ctx, { ticket: "t1", role, findings: "1. 直す指摘" }))
        .data.text;
      expect(text, role).toContain(await body(topic, section));
      expect(text, role).not.toContain("dg guide");
    }
    const implement = (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).data;
    const next1 = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(next1.brief).toBe(implement.text);
  });

  it("実装の文は guide.notes.work の文書を手順の中に入れる（見出しを外すときに落とさない。t972）", async () => {
    const ctx = await prepared();
    await writeFile(
      path.join(ctx.repo.topLevel, "work-notes.md"),
      "書いたコマンドは書いた形で回す\n",
    );
    await runCommand(configSet, asHuman(ctx), { key: "guide.notes.work", value: "work-notes.md" });
    const reopened = await openContext({ cwd: ctx.repo.topLevel, actor: ctx.actor });
    const text = (await runCommand(brief, reopened, { ticket: "t1", role: "implement" })).data.text;
    const steps = text.slice(
      text.indexOf("--- Steps: Implement ---"),
      text.indexOf("--- End of steps ---"),
    );
    expect(steps).toContain("書いたコマンドは書いた形で回す");
  });

  it("手直しの文は --findings を渡さなければ、最新の見直しの記録から重い指摘と受け入れ条件の軽い指摘を入れる。参考節の軽い指摘は入れない（t600）", async () => {
    const ctx = await prepared();
    // 見直しの記録がないチケット（t2）は、貼る場所を空けて返す
    const none = (await runCommand(brief, ctx, { ticket: "t2", role: "fix" })).data;
    expect(none.text).toContain("(paste the list of findings here");
    await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: [
        {
          severity: "heavy",
          category: "不具合",
          cause: "implementation",
          file: "src/a.ts",
          line: 3,
          reason: "型が違う",
          fix: "型を直す",
        },
        {
          severity: "light",
          category: "受け入れ条件の漏れ",
          cause: "ticket",
          reason: "1 つめが足りない",
        },
        {
          severity: "light",
          category: "参考節との食い違い",
          cause: "plan",
          file: "src/b.ts",
          reason: "広がり",
        },
      ],
    });
    const fix = (await runCommand(brief, ctx, { ticket: "t1", role: "fix" })).data;
    expect(fix.text).toContain("- [heavy] src/a.ts:3 (不具合): 型が違う Fix: 型を直す");
    expect(fix.text).toContain("- [light] 受け入れ条件の漏れ: 1 つめが足りない");
    expect(fix.text).not.toContain("参考節との食い違い");
    // 数だけで記録した回が最新なら、前の回の一覧は使わず貼る場所を空ける（t600）
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
    const counted = (await runCommand(brief, ctx, { ticket: "t1", role: "fix" })).data;
    expect(counted.text).toContain("(paste the list of findings here");
    expect(counted.text).not.toContain("型が違う");
    // 渡したときは渡したものを使う
    const given = (await runCommand(brief, ctx, { ticket: "t1", role: "fix", findings: "1. 別" }))
      .data;
    expect(given.text).toContain("1. 別");
    expect(given.text).not.toContain("型が違う");
  });

  it("見直しと手直しの文には親向けの手順が入らない（親の節は文に入れない。t593）", async () => {
    const ctx = await prepared();
    // 親が進める手順の語（見直し役の起動・PR の本文・dg next の呼び出し・上限の進め方）
    const parentOnly = [
      "親",
      "新しいサブエージェント",
      "dg next を呼ばない",
      "上限を超え",
      "gh pr edit",
      "書き足",
      "人に頼",
    ];
    for (const role of ["review", "fix"] as const) {
      const text = (await runCommand(brief, ctx, { ticket: "t1", role, findings: "1. 直す指摘" }))
        .data.text;
      for (const word of parentOnly) expect(text, `${role} ${word}`).not.toContain(word);
    }
  });

  it("定型の文は英語で、チケットの題は書いた言葉のまま入る", async () => {
    const ctx = await prepared();
    const text = (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).data.text;
    expect(text).toContain('Implement ticket t1 "A"');
    expect(text).toContain("Do not:");
  });

  it("dg next は implement・review・fix の手に文を入れ、ほかの手（wait_deps など）では null", async () => {
    const ctx = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t2", depends_on: ["t1"] });
    const t1 = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(t1).toMatchObject({ kind: "implement" });
    expect(t1.brief?.split("\n")[0]).toBe("deguboard: ticket=t1 step=implement");
    const t2 = (await runCommand(next, ctx, { ticket: "t2" })).data as NextStep;
    expect(t2).toMatchObject({ kind: "wait_deps", brief: null });
    expect(t1.brief).toContain("Implement ticket t1");
  });

  it("実行中の Run を待つ手（implement・review・fix）では文を出さない（貼ると Run が重なる）", async () => {
    const ctx = await prepared();
    await runCommand(ticketClaim, ctx, {
      no_worktree: true,
      ticket: "t1",
      agent: "claude-code",
      approved_by: "human",
    });
    const waiting = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(waiting).toMatchObject({ kind: "implement", brief: null });
    expect(waiting.running_run).not.toBeNull();
    expect(waiting.commands[0]).toContain("Wait for the running Run");
  });

  it("todo の手は claim の前に組むので、claim の後に文を組み直す行を出す", async () => {
    const ctx = await prepared();
    const todo = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(todo.commands.join("\n")).toContain("brief t1 --role implement");
  });

  it("印と文の step は Core の決める名前（実装は implement、手直しは fix）で、workflow.yaml に前の形の steps を書いても変わらない", async () => {
    const ctx = await prepared();
    await runCommand(workflowSet, asHuman(ctx), {
      definition: {
        steps: [
          { id: "build", opens_on: "claim" },
          { id: "rework", opens_on: "reclaim" },
        ],
      },
    });
    const implement = (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).data;
    expect(implement.step).toBe("implement");
    expect(implement.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=implement");
    const fix = (await runCommand(brief, ctx, { ticket: "t1", role: "fix" })).data;
    expect(fix.step).toBe("fix");
    expect(fix.text.split("\n")[0]).toBe("deguboard: ticket=t1 step=fix");
  });
});
