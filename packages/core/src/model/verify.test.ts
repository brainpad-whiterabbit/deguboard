// 場面で回す検証の決め方（EX-6・EX-9）を、git なしで確かめる。場面 × Workflow の verify × config の verify × 読めないファイルを
// 掛け合わせ、割り当てた名前のコマンドだけを回すことと、決められないときに「何も割り当てていない」と取り違えないことを固める。
// 決めたものを回して覚える経路の代表は commands/gate.test.ts が見る
import { describe, expect, it } from "vitest";
import { verifyFields } from "./config.js";
import {
  assignedVerifications,
  isIterationScene,
  resolveScene,
  reuseOf,
  sameCommand,
  scenesAssigned,
  unknownVerifyNames,
  VERIFY_NAME,
  VERIFY_SCENES,
  verifyCommandOf,
  verifyEntryOf,
  verifyReuseOf,
  type VerifyAssignment,
  type VerifyEntry,
  type VerifySettings,
} from "./verify.js";

const RELATED = ["mise", "run", "verify:related"];
const FAST = ["mise", "run", "verify:fast"];
const NAMES = { related: RELATED, fast: FAST };

function settings(
  verify: Record<string, VerifyEntry>,
  assignment: VerifyAssignment,
): VerifySettings {
  return { config: { kind: "read", verify }, workflow: { kind: "read", verify: assignment } };
}

describe("場面で回す検証の決まり方", () => {
  it("場面は、チケットの push・review・ready・merge・release と、Iteration の audit・publish で、流れの順に並ぶ", () => {
    expect(VERIFY_SCENES).toEqual([
      "push",
      "review",
      "ready",
      "merge",
      "audit",
      "release",
      "publish",
    ]);
    expect(VERIFY_SCENES.filter(isIterationScene)).toEqual(["audit", "publish"]);
  });

  it("config の 1 件は、引数の配列（reuse は commit）か、command と reuse の形。書くときは commit を配列にする", () => {
    expect(verifyCommandOf(FAST)).toEqual(FAST);
    expect(verifyReuseOf(FAST)).toBe("commit");
    const full = { command: ["mise", "run", "verify:full"], reuse: "tree" as const };
    expect(verifyCommandOf(full)).toEqual(full.command);
    expect(verifyReuseOf(full)).toBe("tree");
    expect(verifyReuseOf({ command: FAST })).toBe("commit");
    expect(verifyEntryOf(FAST, "commit")).toEqual(FAST);
    expect(verifyEntryOf(full.command, "tree")).toEqual(full);
    expect(verifyEntryOf(FAST, "never")).toEqual({ command: FAST, reuse: "never" });
  });

  it("割り当てた検証の一覧は、名前ごとに 1 つ、場面の順に、コマンドと config の項目の鍵を持つ。定義がない名前と、読めない config も、それとわかる形で返す", () => {
    const full = { command: ["mise", "run", "verify:full"], reuse: "tree" as const };
    const verify = { ...NAMES, full, unused: ["true"] };
    const assignment = { publish: ["full", "scan"], ready: ["fast"], push: ["related", "fast"] };
    expect(assignedVerifications({ kind: "read", verify }, assignment)).toEqual([
      { name: "related", state: "defined", command: RELATED, config_key: "verify.related" },
      { name: "fast", state: "defined", command: FAST, config_key: "verify.fast" },
      // 使い回し方を添えた形の鍵は、config.show の項目（verifyFields）と同じく command の下
      { name: "full", state: "defined", command: full.command, config_key: "verify.full.command" },
      { name: "scan", state: "undefined", command: null, config_key: null },
    ]);
    const fields = verifyFields(verify).map((f) => f.key);
    expect(fields).toEqual([
      "verify.related",
      "verify.fast",
      "verify.full.command",
      "verify.unused",
    ]);
    // オブジェクトが元から持つ名前を、定義があると取り違えない
    expect(assignedVerifications({ kind: "read", verify }, { push: ["constructor"] })).toEqual([
      { name: "constructor", state: "undefined", command: null, config_key: null },
    ]);
    expect(
      assignedVerifications({ kind: "unreadable", reason: "x" }, { push: ["related"] }),
    ).toEqual([{ name: "related", state: "unreadable", command: null, config_key: null }]);
    expect(assignedVerifications({ kind: "read", verify }, {})).toEqual([]);
  });

  it("場面の検証は、config の 1 件の使い回し方を持つ（commit は持たず、読むと commit になる）", () => {
    const s = settings(
      {
        fast: FAST,
        full: { command: ["mise", "run", "verify:full"], reuse: "tree" },
        scan: { command: ["mise", "run", "scan"], reuse: "never" },
      },
      { publish: ["full", "scan", "fast"] },
    );
    const r = resolveScene(s, "publish");
    expect(r).toEqual({
      kind: "assigned",
      scene: "publish",
      checks: [
        { name: "full", command: ["mise", "run", "verify:full"], reuse: "tree" },
        { name: "scan", command: ["mise", "run", "scan"], reuse: "never" },
        { name: "fast", command: FAST },
      ],
    });
    if (r.kind === "assigned") expect(r.checks.map(reuseOf)).toEqual(["tree", "never", "commit"]);
  });

  it("Workflow がその場面に書いた名前のコマンドだけを、書いた順に回す。ほかの場面の名前と、指されていない名前は回さない", () => {
    const s = settings(
      { ...NAMES, full: ["mise", "run", "verify:full"] },
      { push: ["related"], review: ["related"], ready: ["fast", "related"], merge: ["fast"] },
    );
    expect(resolveScene(s, "push")).toEqual({
      kind: "assigned",
      scene: "push",
      checks: [{ name: "related", command: RELATED }],
    });
    expect(resolveScene(s, "ready")).toEqual({
      kind: "assigned",
      scene: "ready",
      checks: [
        { name: "fast", command: FAST },
        { name: "related", command: RELATED },
      ],
    });
    expect(resolveScene(s, "merge")).toEqual({
      kind: "assigned",
      scene: "merge",
      checks: [{ name: "fast", command: FAST }],
    });
  });

  it("割り当てのない場面は、何も回さなかったと示して通す側に決まる。config に名前があっても、Workflow が指さなければ回さない", () => {
    for (const scene of VERIFY_SCENES) {
      for (const assignment of [{}, { [scene]: [] }] as VerifyAssignment[]) {
        const r = resolveScene(settings(NAMES, assignment), scene);
        expect(r.kind, scene).toBe("unassigned");
        if (r.kind !== "unassigned") continue;
        expect(r.detail).toBe(
          `No verification is assigned to the ${scene} scene (the Workflow's verify.${scene} is not written), so nothing was run`,
        );
      }
    }
    // ほかの場面に書いてあっても、書いていない場面は割り当てなし
    expect(resolveScene(settings(NAMES, { merge: ["fast"] }), "push").kind).toBe("unassigned");
  });

  it("config にない名前を指す場面は決まらず、場所（verify.<場面>）・ある名前・直し方を言う。ある名前のコマンドも回さない", () => {
    const r = resolveScene(settings(NAMES, { ready: ["fast", "full"] }), "ready");
    expect(r).toMatchObject({ kind: "blocked", why: "unknown_name" });
    if (r.kind !== "blocked") return;
    expect(r.detail).toContain(
      "verify.ready: full is not a name under verify in config.yaml (the names there are related, fast)",
    );
    expect(r.detail).toContain("dg config set verify.full <command>");
    expect(r.detail).toContain("nothing was run");
    // 名前が 1 つもない config
    const none = resolveScene(settings({}, { push: ["related"] }), "push");
    expect(none).toMatchObject({ kind: "blocked", why: "unknown_name" });
    if (none.kind === "blocked") expect(none.detail).toContain("(it has no names)");
    // ほかの場面の誤りは、正しく書いた場面を止めない
    expect(resolveScene(settings(NAMES, { ready: ["full"], merge: ["fast"] }), "merge").kind).toBe(
      "assigned",
    );
  });

  it("config.yaml か workflow.yaml を読めないときは、どの場面も決まらない（割り当てなしと取り違えて通さない）", () => {
    for (const scene of VERIFY_SCENES) {
      const noWorkflow = resolveScene(
        {
          config: { kind: "read", verify: NAMES },
          workflow: { kind: "unreadable", reason: "Cannot parse YAML" },
        },
        scene,
      );
      expect(noWorkflow, scene).toMatchObject({ kind: "blocked", why: "workflow_unreadable" });
      if (noWorkflow.kind === "blocked") {
        expect(noWorkflow.detail).toContain("workflow.yaml cannot be read (Cannot parse YAML)");
        expect(noWorkflow.detail).toContain("nothing was run");
      }
      // config を読めないときは、Workflow がその場面に何も書いていなくても通さない：config 全体が既定に戻っていて、
      // 読めない間にどの設定で動いているかを利用者が知らないまま進めないため
      for (const assignment of [{ [scene]: ["fast"] }, {}] as VerifyAssignment[]) {
        const noConfig = resolveScene(
          {
            config: { kind: "unreadable", reason: "Does not match the schema" },
            workflow: { kind: "read", verify: assignment },
          },
          scene,
        );
        expect(noConfig, scene).toMatchObject({ kind: "blocked", why: "config_unreadable" });
        if (noConfig.kind === "blocked")
          expect(noConfig.detail).toContain(
            "config.yaml cannot be read (Does not match the schema)",
          );
      }
    }
  });
});

describe("名前の検査", () => {
  it("Workflow の verify が config にない名前を指す場所を、場面の順に挙げる", () => {
    expect(unknownVerifyNames(NAMES, { push: ["related"], merge: ["fast"] })).toEqual([]);
    expect(
      unknownVerifyNames(NAMES, { merge: ["full"], push: ["related", "lint"], ready: ["fast"] }),
    ).toEqual([
      "verify.push: lint is not a name under verify in config.yaml (the names there are related, fast). Add it with dg config set verify.lint <command>, or point verify.push at a name that exists",
      "verify.merge: full is not a name under verify in config.yaml (the names there are related, fast). Add it with dg config set verify.full <command>, or point verify.merge at a name that exists",
    ]);
  });

  it("名前を指している場面を挙げる", () => {
    const assignment: VerifyAssignment = { push: ["related"], ready: ["fast", "related"] };
    expect(scenesAssigned(assignment, "related")).toEqual(["push", "ready"]);
    expect(scenesAssigned(assignment, "fast")).toEqual(["ready"]);
    expect(scenesAssigned(assignment, "full")).toEqual([]);
  });

  it("名前は小文字・数字・- と _ で、. と空白と大文字を受けない", () => {
    for (const ok of ["fast", "verify-fast", "pre_review2", "2fast"])
      expect(VERIFY_NAME.test(ok), ok).toBe(true);
    for (const ng of ["", "Fast", "a.b", "a b", "-fast", "verify:fast"])
      expect(VERIFY_NAME.test(ng), ng).toBe(false);
  });

  it("コマンドは語の並びで比べる（語を空白でつないだ文字列では比べない）", () => {
    expect(sameCommand(["mise", "run", "x"], ["mise", "run", "x"])).toBe(true);
    expect(sameCommand(["mise", "run x"], ["mise", "run", "x"])).toBe(false);
    expect(sameCommand(["mise", "run"], ["mise", "run", "x"])).toBe(false);
  });
});
