// フックの記録や処理が失敗しても、警告にして例外を投げないこと（recordAroundHook。t1558）を、一時ディレクトリで確かめる。
// 速い経路（fast-hook.ts）は、記録を始めた後に例外が出ないことを前提にする。
// 書けない状態は、権限でなく、ディレクトリの場所に置いたファイル（とその逆）で作る。root で動かすと権限は効かないため

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultHookSupport } from "../agents/fast-hooks.js";
import { fileOf, recordAroundHook, WARNINGS_SUFFIX } from "./hook-records.js";
import { GH_PR_DENIED, runToolRequested } from "./pre-tool-use.js";

const SESSION = "s-records";
const AT = "2026-01-01T00:00:00.000Z";

const INPUT_FAILED = expect.stringMatching(/^Could not write the hook input record \(.+\)$/);
const SESSION_FAILED = expect.stringMatching(/^Could not write the hook session record \(.+\)$/);
const WARNINGS_FAILED = expect.stringMatching(/^Could not write the hook warnings record \(.+\)$/);

let root: string;
let localDir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dg-hook-records-"));
  localDir = path.join(root, "deguboard-local");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("recordAroundHook の失敗の扱い（t1558）", () => {
  /** body を渡してフックを 1 回動かし、返った警告と、body に渡った出来事を返す */
  const run = async (body: (warnings: string[]) => void = () => {}) => {
    const handled: string[] = [];
    const warnings = await recordAroundHook({
      localDir,
      eventName: "PreToolUse",
      inputFields: () => ["session_id"],
      payload: { session_id: SESSION },
      event: { session: SESSION, kind: "tool_requested" },
      at: AT,
      body: async (event, w) => {
        handled.push(event.session);
        body(w);
      },
    });
    return { warnings, handled };
  };
  /** セッションに残った警告の文 */
  const recorded = async () =>
    (await readFile(fileOf(localDir, SESSION, WARNINGS_SUFFIX), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { text: string }).text);

  it("記録の置き場所に書けないとき、どの記録の失敗も警告にして返し、処理は走る", async () => {
    await writeFile(localDir, "");
    const { warnings, handled } = await run();
    expect(handled).toEqual([SESSION]);
    expect(warnings).toEqual([INPUT_FAILED, SESSION_FAILED, WARNINGS_FAILED]);
  });

  it("入力の記録だけに書けないとき、処理は走り、その警告をセッションに残す", async () => {
    await mkdir(localDir);
    await writeFile(path.join(localDir, "hook-inputs"), "");
    const { warnings, handled } = await run();
    expect(handled).toEqual([SESSION]);
    expect(warnings).toEqual([INPUT_FAILED]);
    expect(await recorded()).toEqual(warnings);
  });

  it("警告の記録だけに書けないとき、処理が出した警告を落とさず、書けなかったことを足して返す", async () => {
    await mkdir(fileOf(localDir, SESSION, WARNINGS_SUFFIX), { recursive: true });
    const { warnings } = await run((w) => w.push("from body"));
    expect(warnings).toEqual(["from body", WARNINGS_FAILED]);
  });

  it("処理が例外を投げたとき、例外を投げずに警告にして返し、その警告をセッションに残す", async () => {
    const { warnings, handled } = await run(() => {
      throw new Error("boom");
    });
    expect(handled).toEqual([SESSION]);
    expect(warnings).toEqual(["Could not finish the PreToolUse hook (boom)"]);
    expect(await recorded()).toEqual(warnings);
  });
});

describe("runToolRequested の記録の失敗（t1558）", () => {
  it("記録の置き場所に書けなくても、PreToolUse の拒否を出力する", async () => {
    await writeFile(localDir, "");
    const command = "gh pr merge 1";
    const view = await runToolRequested({
      hooks: defaultHookSupport,
      eventName: "PreToolUse",
      payload: { session_id: SESSION, tool_name: "Bash", tool_input: { command } },
      event: {
        kind: "tool_requested",
        session: SESSION,
        tool: "bash",
        command,
        path: null,
        cwd: null,
      },
      repo: { topLevel: root, dataDir: path.join(root, ".git", "deguboard"), localDir },
      now: () => new Date(AT),
    });
    expect(JSON.parse(view.output ?? "null")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: GH_PR_DENIED,
      },
    });
    expect(view.warnings).toEqual([INPUT_FAILED, SESSION_FAILED, WARNINGS_FAILED]);
  });
});
