// チケットの base を決める判定（model/ticket-base.ts の decideTicketBase）へ、索引から読んだ事実を渡す（TK-15。判断は ADR-039）。
// 決めるのは model の関数で、ここは Epic・Iteration・config の値を引くだけ。claim・ticket update・config set が呼ぶ。
// 記録した base で git を読む入口（repoOfTicket）もここに置く

import { OperationError } from "../errors.js";
import { onBase, type BaseRepo } from "../git/repo.js";
import { isSafeBranchName } from "../model/common.js";
import type { Config } from "../model/config.js";
import {
  BASE_VALUE_FORM,
  decideTicketBase,
  derivedBaseOf,
  needsBasePin,
  ticketBaseOf,
  type TicketBase,
} from "../model/ticket-base.js";
import type { Ticket } from "../model/ticket.js";
import type { Store } from "../storage/store.js";
import type { CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";

/** `--base` の説明に足す、値の形と外し方の案内（ticket・epic・iteration の update で同じ文） */
export const BASE_NAME_HELP = `Give ${BASE_VALUE_FORM}. dg does not check that the branch exists`;

/** Epic と Iteration の `--base` の説明。kind は "Epic" か "Iteration"、before は先に見る出どころ */
export const groupBaseHelp = (kind: "Epic" | "Iteration", before: string): string =>
  `Base branch for the tickets in this ${kind}: dg ticket claim records it as the ticket's base when ${before} gives none (see dg ticket claim --help). ${BASE_NAME_HELP} here: when it is not on the code remote, the first claim that takes this base creates it from the tip of config's git.base_branch and records that on the ${kind} (base_created). Removing it (none) leaves the ${kind} with no base. Removing or changing the branch that dg created needs a person's approval from an agent (see the description of this command). When config's git.branching.mode is feature and git.branching.unit is ${kind.toLowerCase()}, a claim writes the feature branch it names (<ID>-<value>, or <ID> alone) here while the ${kind} has no base, so a base given here is used instead, and after one is removed the next claim writes one again (the branch that dg created for the ${kind}, base_created, when there is such a record; else the branch that claim names). A base already recorded on a ticket does not change`;

/** `--base` の値がブランチ名に使えることを確かめて返す。使えなければ VALIDATION_FAILED */
export function requireBaseName(value: string): string {
  if (!isSafeBranchName(value))
    throw new OperationError(
      "VALIDATION_FAILED",
      `"${value}" cannot be used as a base branch name`,
      `Give ${BASE_VALUE_FORM}`,
    );
  return value;
}

/** update の `--base` を patch の値に直す。null（CLI の none）は外す */
export function basePatchValue(value: string | null): string | undefined {
  return value === null ? undefined : requireBaseName(value);
}

/**
 * チケットの base を、今の索引と config から決める。ticket は書き込む後の値（この操作で変える Epic・Iteration を重ねたもの）で、
 * designated はチケットの指定（なければ undefined）。統合チケット（promote を持つ）は、ほかの出どころを見ずに promote.to になる。
 * cutsBranch は作業ブランチを切る claim か：feature モード（config の git.branching）が単位から base を導くのはそのときだけで
 * （model/ticket-base.ts の derivedBaseOf）、ticket update は渡さず、書いてある値だけで決める。featureValue は、導く feature ブランチの
 * 名前の値（claim の `--feature-branch`。省くと名前は ID だけ）。単位に dg が作った記録（base_created）があれば、名前はその記録の
 * ブランチで、値は使わない
 */
export function decideBaseFor(
  store: Store,
  config: Config,
  ticket: Pick<Ticket, "epic" | "iteration"> & Pick<Partial<Ticket>, "promote">,
  designated: string | undefined,
  cutsBranch = false,
  featureValue?: string,
): TicketBase {
  const epic = ticket.epic === undefined ? undefined : store.epics.get(ticket.epic)?.data;
  const iteration =
    ticket.iteration === undefined ? undefined : store.iterations.get(ticket.iteration)?.data;
  return decideTicketBase({
    promote: ticket.promote?.to,
    ticket: designated,
    epic: epic?.base,
    iteration: iteration?.base,
    derived: derivedBaseOf({
      mode: config.git.branching.mode,
      unit: config.git.branching.unit,
      cutsBranch,
      epic: epic && {
        id: epic.id,
        open: epic.status === "open",
        created: epic.base_created?.branch,
      },
      iteration: iteration && {
        id: iteration.id,
        open: iteration.status !== "closed",
        created: iteration.base_created?.branch,
      },
      value: featureValue,
    }),
    fallback: config.git.base_branch,
  });
}

/** チケットが使う base のブランチ名（model/ticket-base.ts の ticketBaseOf に、config の既定を渡す） */
export function baseOfTicket(ctx: Pick<CommandContext, "config">, ticket: Pick<Ticket, "base">) {
  return ticketBaseOf(ticket, ctx.config.git.base_branch);
}

/**
 * チケットの base で読む repo。base を読む git の関数（取り込み・照合の事実・品質ゲート・マージ・片付け）には、これを渡す。
 * ctx.repo は base を持たない（git/repo.ts の BaseRepo）
 */
export function repoOfTicket(
  ctx: Pick<CommandContext, "config" | "repo">,
  ticket: Pick<Ticket, "base">,
): BaseRepo {
  return onBase(ctx.repo, baseOfTicket(ctx, ticket));
}

/**
 * 既定の base（git.base_branch）を previous から変える書き込みの中で、base の記録がない作業中のチケットに previous を書き込む
 * （どれに書くかは model/ticket-base.ts の needsBasePin）。書いたチケットの ID を返す。
 * updated_at は変えない（人やエージェントの編集ではなく、今までの読み方を記録に移すだけ）
 */
export async function pinDefaultBase(store: Store, previous: string): Promise<string[]> {
  const pinned: string[] = [];
  for (const doc of sortedDocs(store.tickets.values())) {
    if (!needsBasePin(doc.data)) continue;
    await store.update("ticket", doc.id, { base: previous, base_from: "default" });
    pinned.push(doc.id);
  }
  return pinned;
}
