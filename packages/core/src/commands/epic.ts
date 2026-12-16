// Epic の操作（EP-1〜EP-5）

import { z } from "zod";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import { isTerminal } from "../model/common.js";
import { EPIC_STATUSES, epicBodyTemplate, type Epic } from "../model/epic.js";
import { progressOf, type Progress, type Ticket } from "../model/ticket.js";
import { closeGroupOf, requireBaseChange, requireMergedBase, withCloseBase } from "./close-base.js";
import { CLOSE_BASE_HELP, dropBaseHelp } from "./close-base-judge.js";
import { defineCommand, ok } from "./define.js";
import { groupTicketsOf, unfinishedWorkOf } from "./promote-next.js";
import { epicRef, nowIso, sortedDocs, ticketRef, ticketsInEpic, withBody } from "./helpers.js";
import { ASSIGN_NOTE, hasRecord, permissionFields, recordNote } from "./permission.js";
import { basePatchValue, groupBaseHelp } from "./ticket-base.js";

// Epic のラベルはやめた（model/epic.ts の RETIRED_EPIC_KEYS）。渡されたら黙って捨てずに伝える
const RETIRED_EPIC_INPUTS = {
  labels: {
    flag: "label",
    message:
      "Epics no longer have labels (labels belong to tickets only). Leave out --label, and put labels on the Epic's tickets with dg ticket update --label if needed",
  },
} as const;

export const epicCreate = defineCommand({
  name: "epic.create",
  positionals: ["title"],
  group: "epic",
  summary: "Create an Epic",
  input: z.object({
    title: z.string().min(1).describe("Title"),
    summary: z.string().optional().describe("Summary. Goes into the body template"),
    body: z.string().optional().describe("Full body. Takes precedence over summary"),
  }),
  retiredInputs: RETIRED_EPIC_INPUTS,
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await withWrite(
      ctx,
      async () => {
        const now = nowIso(ctx);
        const id = ctx.store.nextId("epic");
        return ctx.store.create(
          "epic",
          {
            id,
            title: input.title,
            status: "open",
            created_at: now,
            updated_at: now,
          },
          input.body ?? epicBodyTemplate(input.summary),
        );
      },
      { message: (doc) => `Create ${doc.id}: ${doc.data.title}`, immediate: true, cas: true },
    );
    return ok(withBody(result.value), result.write);
  },
});

/** epic.list の 1 行（進捗は都度求める。EP-3） */
export type EpicRow = Epic & { progress: Progress };
/** epic.show の出力 */
export type EpicDetail = EpicRow & { body: string; tickets: Ticket[] };

export const epicList = defineCommand({
  name: "epic.list",
  group: "epic",
  summary:
    "List Epics in number order, with progress (the done count and the count excluding abandoned)",
  input: z.object({
    status: z.array(z.enum(EPIC_STATUSES)).optional().describe("Filter by Status. Omit for all"),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const docs = sortedDocs(ctx.store.epics.values()).filter(
      (d) => !input.status || input.status.includes(d.data.status),
    );
    return ok(
      docs.map((d): EpicRow => ({
        ...d.data,
        progress: progressOf(ticketsInEpic(ctx.store, d.id).map((t) => t.data)),
      })),
    );
  },
});

export const epicShow = defineCommand({
  name: "epic.show",
  positionals: ["epic"],
  group: "epic",
  summary: "Show an Epic's body, progress, and its tickets by Status",
  input: z.object({ epic: epicRef }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const doc = ctx.store.require("epic", input.epic);
    const tickets = ticketsInEpic(ctx.store, doc.id);
    return ok<EpicDetail>({
      ...withBody(doc),
      progress: progressOf(tickets.map((t) => t.data)),
      tickets: tickets.map((t) => t.data),
    });
  },
});

export const epicUpdate = defineCommand({
  name: "epic.update",
  positionals: ["epic"],
  group: "epic",
  summary: "Edit an Epic's attributes and body. " + dropBaseHelp("Epic"),
  input: z.object({
    epic: epicRef,
    title: z.string().min(1).optional().describe("Title"),
    body: z.string().optional().describe("Replace the whole body"),
    // 要件 EP-6
    base: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(groupBaseHelp("Epic", "the ticket's own base")),
    ...permissionFields,
  }),
  retiredInputs: RETIRED_EPIC_INPUTS,
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        // 取り込みでやり直すと mutate が再び走るので、警告は毎回作り直す
        warnings.length = 0;
        const doc = ctx.store.require("epic", input.epic);
        const patch: Record<string, unknown> = { updated_at: nowIso(ctx) };
        if (input.title !== undefined) patch["title"] = input.title;
        const base = input.base === undefined ? doc.data.base : basePatchValue(input.base);
        const dropped = requireBaseChange(ctx, closeGroupOf("epic", doc.data), base, input);
        if (dropped) warnings.push(dropped);
        if (input.base !== undefined) patch["base"] = base;
        return ctx.store.update("epic", doc.id, patch, input.body);
      },
      {
        message: (doc) => `Update ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`,
        immediate: hasRecord(input),
      },
    );
    return ok(withBody(result.value), result.write, warnings);
  },
});

const membership = z.object({
  epic: epicRef,
  tickets: z.array(ticketRef).min(1).describe("Ticket ID (t12 or 12). Can be given more than once"),
  ...permissionFields,
});

export const epicAdd = defineCommand({
  name: "epic.add",
  positionals: ["epic", "tickets"],
  group: "epic",
  summary: "Add tickets to an Epic. Tickets cannot be added to a closed Epic. " + ASSIGN_NOTE,
  input: membership,
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await withWrite(
      ctx,
      async () => {
        const epic = ctx.store.require("epic", input.epic);
        if (epic.data.status === "closed")
          throw new OperationError("REJECTED", `${epic.id} is closed, so tickets cannot be added`);
        const ids: string[] = [];
        for (const ref of input.tickets) {
          const t = ctx.store.require("ticket", ref);
          await ctx.store.update("ticket", t.id, { epic: epic.id, updated_at: nowIso(ctx) });
          ids.push(t.id);
        }
        return { epic: epic.id, tickets: ids };
      },
      {
        message: (r) => `Add ${r.tickets.join(", ")} to ${r.epic}${recordNote(ctx, input)}`,
        immediate: hasRecord(input),
      },
    );
    return ok(result.value, result.write);
  },
});

export const epicRemove = defineCommand({
  name: "epic.remove",
  positionals: ["epic", "tickets"],
  group: "epic",
  summary: "Remove tickets from an Epic. " + ASSIGN_NOTE,
  input: membership,
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await withWrite(
      ctx,
      async () => {
        const epic = ctx.store.require("epic", input.epic);
        const ids: string[] = [];
        for (const ref of input.tickets) {
          const t = ctx.store.require("ticket", ref);
          if (t.data.epic !== epic.id)
            throw new OperationError("REJECTED", `${t.id} is not in ${epic.id}`);
          await ctx.store.update("ticket", t.id, { epic: undefined, updated_at: nowIso(ctx) });
          ids.push(t.id);
        }
        return { epic: epic.id, tickets: ids };
      },
      {
        message: (r) => `Remove ${r.tickets.join(", ")} from ${r.epic}${recordNote(ctx, input)}`,
        immediate: hasRecord(input),
      },
    );
    return ok(result.value, result.write);
  },
});

export const epicClose = defineCommand({
  name: "epic.close",
  positionals: ["epic"],
  group: "epic",
  summary:
    "Close an Epic. Rejected if tickets other than done or abandoned remain; use force to close it anyway. " +
    CLOSE_BASE_HELP("Epic") +
    " force does not pass this; without force, unfinished tickets other than promote tickets are reported before the base is judged. The Workflow's governance.epic judges closing and reopening an Epic (dg workflow show gives its value; see dg workflow show --help for the values). When the value asks for a person's approval, an agent passes --approved-by, and the approver is recorded in the commit message",
  input: z.object({
    epic: epicRef,
    force: z
      .boolean()
      .optional()
      .describe("Close even if tickets remain (not when its base has unmerged changes)"),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    // base の事実は、リモートから取り込んで読むので書き込みのロックの外で読む（withCloseBase。書き込みの中で base が
    // 変わっていたら、外で読み直してやり直す）。もう閉じた Epic は読まない
    const current = () => {
      const epic = ctx.store.require("epic", input.epic).data;
      return epic.status === "closed" ? undefined : closeGroupOf("epic", epic);
    };
    const result = await withCloseBase(ctx, current, (before, inLock) =>
      withWrite(
        ctx,
        async () => {
          // 取り込みでやり直すと mutate が再び走るので、警告は毎回作り直す
          warnings.length = 0;
          const epic = ctx.store.require("epic", input.epic);
          if (epic.data.status === "closed")
            throw new OperationError("REJECTED", `${epic.id} is already closed`);
          const open = ticketsInEpic(ctx.store, epic.id).filter((t) => !isTerminal(t.data.status));
          const ids = open.map((t) => t.id).join(", ");
          const unfinished = () =>
            new OperationError("REJECTED", `${ids} not finished. To close it anyway, add force`);
          // 終わっていない作業のチケットがあれば、base より先にそれを理由にする：base の統合を先に言うと、作りかけの base を
          // 統合させることになる（統合の勧めは、チケットがすべて done になるまで待つ）。終わっていないのが統合チケットだけ
          // なら、下の base の判定がそのチケットを進める手順を返す
          const group = closeGroupOf("epic", epic.data);
          const work = unfinishedWorkOf(
            groupTicketsOf(
              group,
              open.map((t) => t.data),
            ),
          );
          if (work.length > 0 && !input.force) throw unfinished();
          // dg が作った base に統合していない変更があれば閉じない（EP-4。force でも越えない）
          const unchecked = await requireMergedBase(ctx, group, before, inLock);
          if (unchecked) warnings.push(unchecked);
          if (open.length > 0) {
            if (!input.force) throw unfinished();
            warnings.push(`Closed with ${ids} left unfinished`);
          }
          const now = nowIso(ctx);
          return ctx.store.update("epic", epic.id, {
            status: "closed",
            updated_at: now,
            closed_at: now,
          });
        },
        {
          message: (doc) => `Close ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`,
          // 承認者と強制の理由はこの操作のコミットに残す（ticket move と同じ）
          immediate: hasRecord(input),
        },
      ),
    );
    return ok(withBody(result.value), result.write, warnings);
  },
});

export const epicReopen = defineCommand({
  name: "epic.reopen",
  positionals: ["epic"],
  group: "epic",
  summary:
    "Reopen a closed Epic. The Workflow's governance.epic judges it, as for epic close (dg workflow show gives its value)",
  input: z.object({ epic: epicRef, ...permissionFields }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await withWrite(
      ctx,
      async () => {
        const epic = ctx.store.require("epic", input.epic);
        if (epic.data.status !== "closed")
          throw new OperationError("REJECTED", `${epic.id} is not closed`);
        return ctx.store.update("epic", epic.id, {
          status: "open",
          updated_at: nowIso(ctx),
          closed_at: undefined,
        });
      },
      {
        message: (doc) => `Reopen ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`,
        immediate: hasRecord(input),
      },
    );
    return ok(withBody(result.value), result.write);
  },
});

export const epicCommands = [
  epicCreate,
  epicList,
  epicShow,
  epicUpdate,
  epicAdd,
  epicRemove,
  epicClose,
  epicReopen,
];
