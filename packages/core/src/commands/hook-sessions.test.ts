// agent の呼び出しでフックが届くか（agentHooksReach。t1310）を、一時ディレクトリの記録で確かめる。
// claim と run start が Run を開くかの組み合わせは run-open-judge.test.ts、git を通す経路の代表は hook.test.ts が見る

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordHookSession } from "./hook-records.js";
import { agentHooksReach } from "./hook-sessions.js";

const SESSION = "s-reached";
const env = (session: string) => ({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session });

describe("agentHooksReach（t1310）", () => {
  let localDir: string;
  beforeEach(async () => {
    localDir = await mkdtemp(path.join(os.tmpdir(), "dg-hook-sessions-"));
    await recordHookSession(localDir, SESSION, "2026-01-01T00:00:00.000Z");
  });
  afterEach(async () => {
    await rm(localDir, { recursive: true, force: true });
  });

  const reach = (kind: "agent" | "human", e: Record<string, string>) =>
    agentHooksReach({ actor: { kind }, repo: { localDir }, env: e });

  it("agent で、そのセッションにフックが届いていれば true", async () => {
    expect(await reach("agent", env(SESSION))).toBe(true);
  });

  it("フックが届いたセッションでも、人の呼び出しは false（人の Run の開き方と案内は変えない）", async () => {
    expect(await reach("human", env(SESSION))).toBe(false);
  });

  it("agent でも、届いていないセッション・セッション ID を読めない・エージェントを判定できないときは false", async () => {
    expect(await reach("agent", env("s-unreached"))).toBe(false);
    expect(await reach("agent", { CLAUDECODE: "1" })).toBe(false);
    expect(await reach("agent", { CLAUDE_CODE_SESSION_ID: SESSION })).toBe(false);
  });
});
