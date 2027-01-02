// 場面で回す検証の決め方（EX-6・EX-9）を、git なしで確かめる。場面 × Workflow の verify × config の verify × actions.* を
// 掛け合わせ、どちらの形で書いても同じ形（SceneVerify）になることと、前からの形の動きが変わらないことを固める。
// 決めたものを回して覚える経路の代表は commands/gate.test.ts が見る
import { describe, expect, it } from "vitest";
import {
  resolveSceneVerify,
  scenesAssigned,
  unknownVerifyNames,
  VERIFY_NAME,
  VERIFY_SCENES,
  type SceneVerify,
  type VerifyAssignment,
  type VerifyConfig,
  type VerifyScene,
} from "./verify.js";

const TEST = ["mise", "run", "fast"];
const LIGHT = ["mise", "run", "light"];
const PRE = ["mise", "run", "related"];
const PATHS = ["docs/**"];

/** 何も書かないボードの config に、書いた項目だけを重ねる */
function config(
  actions: Partial<VerifyConfig["actions"]> = {},
  verify: VerifyConfig["verify"] = {},
): VerifyConfig {
  return {
    actions: { test: [], light_test: [], light_paths: [], pre_review_test: [], ...actions },
    verify,
  };
}

/** 決まった場面で回すもの。決まらなければ落とす */
function assigned(c: VerifyConfig, a: VerifyAssignment, scene: VerifyScene): SceneVerify {
  const r = resolveSceneVerify(c, a, scene);
  if (r.kind !== "assigned") throw new Error(`${scene} は決まるはずが ${r.kind}`);
  return r.verify;
}

describe("前からの形（actions.* だけ）の場面ごとの決まり方", () => {
  it("何も書かないボードは、どの場面も判定せずに通し、理由に場面と actions.test が空であることを出す", () => {
    for (const scene of VERIFY_SCENES) {
      const r = resolveSceneVerify(config(), {}, scene);
      expect(r.kind, scene).toBe("unassigned");
      if (r.kind !== "unassigned") continue;
      expect(r.detail).toContain(`the Workflow's verify.${scene} is not written`);
      expect(r.detail).toContain("actions.test is empty, so the check is not judged");
    }
  });

  it("actions.test が空なら、軽い検査と見直しの前の検査を書いていても、どの場面も回さない", () => {
    const c = config({ light_test: LIGHT, light_paths: PATHS, pre_review_test: PRE });
    for (const scene of VERIFY_SCENES)
      expect(resolveSceneVerify(c, {}, scene).kind, scene).toBe("unassigned");
  });

  it("actions.test だけなら、どの場面も actions.test を回し、軽い検査も見直しの前の検査も付かない", () => {
    for (const scene of VERIFY_SCENES)
      expect(assigned(config({ test: TEST }), {}, scene)).toEqual({
        scene,
        from: "actions",
        label: "actions.test",
        command: TEST,
      });
  });

  it("見直しの前の検査は見直しの前の場面にだけ付き、ready と merge は actions.test のまま", () => {
    const c = config({ test: TEST, pre_review_test: PRE });
    expect(assigned(c, {}, "pre_review")).toMatchObject({ command: TEST, instead: PRE });
    for (const scene of ["ready", "merge"] as const)
      expect(assigned(c, {}, scene).instead, scene).toBeUndefined();
  });

  it("見直しの前の検査が actions.test と同じコマンドなら付けない（全体の検査そのもの）", () => {
    const c = config({ test: TEST, pre_review_test: [...TEST] });
    expect(assigned(c, {}, "pre_review").instead).toBeUndefined();
  });

  it("軽い検査は、コマンドと対象のパスがどちらもあるときだけ、どの場面にも付く", () => {
    const both = config({ test: TEST, light_test: LIGHT, light_paths: PATHS });
    for (const scene of VERIFY_SCENES)
      expect(assigned(both, {}, scene).light, scene).toEqual({ command: LIGHT, paths: PATHS });
    for (const half of [{ light_test: LIGHT }, { light_paths: PATHS }])
      for (const scene of VERIFY_SCENES)
        expect(assigned(config({ test: TEST, ...half }), {}, scene).light).toBeUndefined();
  });
});

describe("verify の形（config の名前を Workflow が場面ごとに指す）の決まり方", () => {
  const verify = { related: PRE, fast: TEST, full: ["mise", "run", "full"] };
  const all: VerifyAssignment = { pre_review: "related", ready: "fast", merge: "full" };

  it("場面ごとに、Workflow が指した名前のコマンドだけを回す（軽い検査も見直しの前の検査も付かない）", () => {
    const c = config({}, verify);
    expect(VERIFY_SCENES.map((scene) => assigned(c, all, scene))).toEqual([
      { scene: "pre_review", from: "workflow", label: "verify.related", command: PRE },
      { scene: "ready", from: "workflow", label: "verify.fast", command: TEST },
      { scene: "merge", from: "workflow", label: "verify.full", command: verify.full },
    ]);
  });

  it("ready と merge が同じ名前を指せば、同じコマンドになる（同じコミットの結果を使い回せる）", () => {
    const c = config({}, verify);
    const same: VerifyAssignment = { ready: "fast", merge: "fast" };
    expect(assigned(c, same, "ready").command).toEqual(assigned(c, same, "merge").command);
  });

  it("actions.* も書いてあるとき、Workflow が書いた場面は verify が決め、actions.* の軽い検査と見直しの前の検査を持ち込まない", () => {
    const c = config(
      { test: ["old"], light_test: LIGHT, light_paths: PATHS, pre_review_test: ["old-pre"] },
      verify,
    );
    for (const scene of VERIFY_SCENES)
      expect(assigned(c, all, scene), scene).toEqual({
        scene,
        from: "workflow",
        label: `verify.${all[scene]}`,
        command: verify[all[scene] as keyof typeof verify],
      });
  });

  it("Workflow が一部の場面だけを書けば、書いていない場面は actions.* のまま動く（黙って回らなくならない）", () => {
    const c = config(
      { test: ["old"], light_test: LIGHT, light_paths: PATHS, pre_review_test: ["old-pre"] },
      verify,
    );
    const onlyMerge: VerifyAssignment = { merge: "full" };
    expect(assigned(c, onlyMerge, "merge")).toMatchObject({
      from: "workflow",
      command: verify.full,
    });
    expect(assigned(c, onlyMerge, "ready")).toEqual({
      scene: "ready",
      from: "actions",
      label: "actions.test",
      command: ["old"],
      light: { command: LIGHT, paths: PATHS },
    });
    expect(assigned(c, onlyMerge, "pre_review")).toMatchObject({
      from: "actions",
      command: ["old"],
      instead: ["old-pre"],
    });
  });

  it("Workflow が一部の場面だけを書き、actions.test も空なら、書いていない場面は判定せずに通し、理由を出す", () => {
    const r = resolveSceneVerify(config({}, verify), { merge: "full" }, "ready");
    expect(r).toMatchObject({ kind: "unassigned" });
  });

  it("config に名前があっても Workflow が指していなければ回らず、理由に、指されていない名前があることを出す", () => {
    const r = resolveSceneVerify(config({}, verify), {}, "ready");
    if (r.kind !== "unassigned") throw new Error(r.kind);
    expect(r.detail).toContain("config.yaml has verify.related, verify.fast, verify.full");
    expect(r.detail).toContain("runs only where the Workflow's verify points a scene at it");
    // actions.test があれば、名前は使わずに actions.test を回す
    expect(assigned(config({ test: TEST }, verify), {}, "ready").label).toBe("actions.test");
  });

  it("Workflow が config にない名前を指す場面は満たさず、場所（verify.<場面>）と今ある名前を出し、actions.* に替えない", () => {
    const c = config({ test: ["old"] }, { fast: TEST });
    const r = resolveSceneVerify(c, { ready: "fsat" }, "ready");
    expect(r).toMatchObject({ kind: "unknown_name", label: "verify.fsat" });
    if (r.kind !== "unknown_name") return;
    expect(r.detail).toContain(
      "verify.ready: fsat is not a name under verify in config.yaml (the names there are fast)",
    );
    // ほかの場面は巻き込まない
    expect(assigned(c, { ready: "fsat" }, "merge").label).toBe("actions.test");
  });

  it("オブジェクトが元から持つ名前（constructor など）を、config にある名前と取り違えない", () => {
    const r = resolveSceneVerify(config(), { ready: "constructor" }, "ready");
    expect(r.kind).toBe("unknown_name");
    expect(unknownVerifyNames(config(), { ready: "constructor" })).toHaveLength(1);
  });

  it("返すコマンドは写しで、呼び出し側が書き換えても config の値を変えない", () => {
    const c = config({}, { fast: [...TEST] });
    assigned(c, { ready: "fast" }, "ready").command.push("--x");
    expect(c.verify["fast"]).toEqual(TEST);
  });
});

describe("Workflow の verify が指す名前の指摘（unknownVerifyNames・scenesAssigned）", () => {
  it("config にない名前を指す場面だけを、場面の順に、場所と直し方つきで返す", () => {
    const problems = unknownVerifyNames(config({}, { fast: TEST }), {
      merge: "full",
      pre_review: "related",
      ready: "fast",
    });
    expect(problems).toEqual([
      "verify.pre_review: related is not a name under verify in config.yaml (the names there are fast). Add it with dg config set verify.related <command>, or point verify.pre_review at a name that exists",
      "verify.merge: full is not a name under verify in config.yaml (the names there are fast). Add it with dg config set verify.full <command>, or point verify.merge at a name that exists",
    ]);
  });

  it("config の verify が空なら、名前がないことを言う。指す名前がすべてあれば指摘はない", () => {
    expect(unknownVerifyNames(config(), { ready: "fast" })[0]).toContain("(it has no names)");
    expect(
      unknownVerifyNames(config({}, { fast: TEST }), { ready: "fast", merge: "fast" }),
    ).toEqual([]);
    expect(unknownVerifyNames(config(), {})).toEqual([]);
  });

  it("名前を指している場面を、場面の順に返す", () => {
    const a: VerifyAssignment = { merge: "fast", ready: "fast", pre_review: "related" };
    expect(scenesAssigned(a, "fast")).toEqual(["ready", "merge"]);
    expect(scenesAssigned(a, "full")).toEqual([]);
  });

  it("名前は小文字・数字・-・_ で、. と空白と大文字を受けない（dg config set が . で項目を区切るため）", () => {
    for (const ok of ["fast", "verify-fast", "pre_review", "2x"])
      expect(VERIFY_NAME.test(ok)).toBe(true);
    for (const bad of ["a.b", "mise run test", "Fast", "-x", "", "verify:fast"])
      expect(VERIFY_NAME.test(bad), bad).toBe(false);
  });
});
