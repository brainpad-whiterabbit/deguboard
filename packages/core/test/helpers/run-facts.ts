// git を通さないテストが組み立てる、Run の記録と段階の事実（StageFacts）の既定の値。Run に必須の項目を足すときはここだけを直す

import type { StageFacts } from "../../src/commands/next.js";
import { emptyUsage, type Run } from "../../src/model/run.js";

/** t1 の実装の、始めたばかりの（閉じていない）Run。違う値だけを over に渡す */
export function runOf(over: Partial<Run> = {}): Run {
  return {
    id: "r20261031-040000-0001",
    ticket: "t1",
    step: "implement",
    agent: "claude-code",
    model: null,
    started_at: "2026-10-31T04:00:00Z",
    finished_at: null,
    result: null,
    error: null,
    retries: 0,
    retry_reasons: [],
    usage: emptyUsage(),
    tools: null,
    session: null,
    review: null,
    waited_seconds: null,
    check_seconds: null,
    waiting_since: null,
    settling_since: null,
    ...over,
  };
}

type TicketFacts = StageFacts["ticket"];

/** stageFacts に渡す上書き。ticket は項目ごとに重ね、undefined を渡した項目（pr など）は外れる */
export type StageFactsOver = Omit<Partial<StageFacts>, "ticket"> & {
  ticket?: { [K in keyof TicketFacts]?: TicketFacts[K] | undefined };
};

/** 段階の事実。ticket は既定（in_progress・PR #7・作業ブランチ t1）に重ねる */
export function stageFacts(over: StageFactsOver = {}): StageFacts {
  return {
    waiting: [],
    runs: [],
    implementStep: "implement",
    fixStep: "fix",
    pushedAt: "2026-11-07T10:05:00Z",
    ...over,
    ticket: {
      id: "t1",
      status: "in_progress",
      pr: 7,
      branch: "t1",
      branch_at: "2026-11-07T10:00:00Z",
      ...over.ticket,
    },
  } as StageFacts;
}
