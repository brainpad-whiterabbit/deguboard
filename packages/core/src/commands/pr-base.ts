// PR の向き先（base）がチケットの base（TK-15。記録がなければ config の git.base_branch）と合っているかの判定（EX-6。t1331）。
// gh は読まず、pr.ts が読んだ向き先とチケットの base を渡す。
// --base を渡さずに作った PR は GitHub の既定のブランチへ向くので、チケットの base が既定のブランチでないときは、
// 見直しへ出す前（dg pr ready）に止めないと、品質ゲートを通した変更が別のブランチへマージされる

import { shellQuote as q } from "../shell-quote.js";

/** gh で読んだ PR の向き先。読めなければ理由 */
export type PrBaseRead = { base: string } | { reason: string };

/** 向き先の判定。合わなければ、拒む理由（message）と直し方（detail） */
export type PrBaseJudgement = { ok: true } | { ok: false; message: string; detail: string };

/**
 * PR の向き先を手で変えるコマンドの案内（dg pr ready の拒否と、照合が base を付け替えた後の警告で同じ文を使う）。
 * gh pr edit は環境によって GraphQL の projectCards で失敗する（pr.ts の noteUnfixedLight。t637）ので、REST の手も添える
 */
export function prBaseEditHow(pr: number, base: string): string {
  return `gh pr edit ${pr} --base ${q(base)} (or gh api --method PATCH repos/{owner}/{repo}/pulls/${pr} -f ${q(`base=${base}`)})`;
}

/**
 * PR の向き先がチケット（want.ticket）の base（want.base）と同じなら通し、違う・読めないなら拒む。
 * 読めないときに通すと、違う向き先の PR を見直しへ出しうるので拒む
 */
export function judgePrBase(
  pr: number,
  read: PrBaseRead,
  want: { ticket: string; base: string },
): PrBaseJudgement {
  const { ticket, base } = want;
  const edit = prBaseEditHow(pr, base);
  if ("reason" in read)
    return {
      ok: false,
      message: `Could not read the base branch of PR #${pr} (${read.reason}), so it was not made ready (its base must be ${base}, the base of ${ticket})`,
      detail: `Confirm that PR #${pr} targets ${base} (point it there with ${edit} if it does not), then run dg pr ready again`,
    };
  if (read.base === base) return { ok: true };
  return {
    ok: false,
    message: `PR #${pr} targets ${read.base}, not ${base} (the base of ${ticket}), so it was not made ready`,
    detail: `A PR made without --base targets the repository's default branch. Point it at ${base} with ${edit}, then run dg pr ready again. If ${read.base} is where the work is to go, a person changes the ticket's base instead (dg ticket update ${ticket} --base ${q(read.base)})`,
  };
}
