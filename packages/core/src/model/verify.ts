// 検証を回す場面と、場面ごとに回すもの（EX-6・EX-9、ADR-026）。
// 回すコマンドは config に名前を付けて置き（verify）、Workflow は場面ごとにその名前を指す（verify）。Workflow にコマンドは書かない。
// 前からの形（config の actions.* だけ）も、ここで同じ形（SceneVerify）に読み替える。品質ゲート（commands/gate-check.ts）は
// その形だけを見て、どちらの形で書かれたかを知らない。ここは値を受け取って決めるだけで、git・ファイルを読まない

/**
 * 検証を回す場面。pre_review は見直しの前と手直しの後（dg gate --only verify）、ready は PR を出す前（dg pr ready・dg ready）、
 * merge はマージの前（dg pr merge・dg merge）。場面を足すときはここに足す（Workflow の形と検証がここから引く）
 */
export const VERIFY_SCENES = ["pre_review", "ready", "merge"] as const;
export type VerifyScene = (typeof VERIFY_SCENES)[number];

/**
 * config の verify に付ける名前の形。小文字・数字・`-`・`_`。`.` を受けないのは、dg config set が項目を `.` で区切って指すため
 * （verify.<名前>）
 */
export const VERIFY_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** Workflow の verify：場面 → config の verify の名前。書いていない場面は持たない */
export type VerifyAssignment = Partial<Record<VerifyScene, string>>;

/** 場面の決め方に使う config の項目（model/config.ts の Config の一部。型だけを合わせ、スキーマは引かない） */
export interface VerifyConfig {
  actions: {
    test: readonly string[];
    light_test: readonly string[];
    light_paths: readonly string[];
    pre_review_test: readonly string[];
  };
  verify: Readonly<Record<string, readonly string[]>>;
}

/** 場面で回すもの。Workflow の verify が指した名前も、actions.* の形も、この形にする */
export interface SceneVerify {
  scene: VerifyScene;
  /** どちらの形が決めたか。workflow は Workflow の verify が config の名前を指した、actions は actions.* の形 */
  from: "workflow" | "actions";
  /** 場面の検証の呼び名（結果の detail に出す。verify.<名前> か actions.test）と、引数の配列のコマンド */
  label: string;
  command: string[];
  /**
   * 軽い検査（actions.light_test と actions.light_paths がどちらもあるときの actions.* の形だけ）。変えたファイルがすべて paths に
   * 入るときに、command の代わりに回す。verify の形は持たない（場面と回すものを 1 対 1 にする）
   */
  light?: { command: string[]; paths: string[] };
  /**
   * 見直しの前の検査（actions.* の形の pre_review の場面で、actions.pre_review_test が actions.test と違うときだけ）。
   * command の代わりに回し、通っても command が通ったことにはしない
   */
  instead?: string[];
}

/**
 * 場面の決まり方。assigned は回すものが決まった。unassigned は何も割り当てていない（判定せずに通す。detail は理由）。
 * unknown_name は Workflow が config の verify にない名前を指している（回すものがないので満たさない。detail は場所と直し方）
 */
export type SceneResolution =
  | { kind: "assigned"; verify: SceneVerify }
  | { kind: "unassigned"; detail: string }
  | { kind: "unknown_name"; label: string; detail: string };

const SCENE_COMMANDS: Record<VerifyScene, string> = {
  pre_review: "dg gate --only verify",
  ready: "dg pr ready (dg ready when review.mode is local)",
  merge: "dg pr merge (dg merge when review.mode is local)",
};

const sameCommand = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/** config の verify にある名前の並び（指摘の文に出す） */
function namesOf(config: Pick<VerifyConfig, "verify">): string {
  const names = Object.keys(config.verify);
  return names.length > 0 ? `the names there are ${names.join(", ")}` : "it has no names";
}

/** Workflow の verify.<場面> が config の verify にない名前を指しているときの文。場所（workflow.yaml の鍵）と直し方を言う */
function unknownNameMessage(
  scene: VerifyScene,
  name: string,
  config: Pick<VerifyConfig, "verify">,
): string {
  return `verify.${scene}: ${name} is not a name under verify in config.yaml (${namesOf(config)}). Add it with dg config set verify.${name} <command>, or point verify.${scene} at a name that exists`;
}

/**
 * 場面で回すものを決める。Workflow の verify がその場面に名前を書いていれば、config の verify のその名前のコマンド
 * （actions.* も書いてあっても、その場面は verify が決める）。書いていない場面は actions.* の形で決める：
 * actions.test が場面の検証で、軽い検査（light）と、見直しの前の検査（instead）が付く。場面ごとに決めるので、Workflow の verify に
 * 一部の場面だけを書いたボードは、残りの場面が actions.* のまま動く（書いていない場面が黙って回らなくなることはない）。
 * config の verify に名前があっても、Workflow が指していなければどの場面でも回らない（場面を決めるのは Workflow だけ）
 */
export function resolveSceneVerify(
  config: VerifyConfig,
  assignment: VerifyAssignment,
  scene: VerifyScene,
): SceneResolution {
  const name = assignment[scene];
  if (name !== undefined) {
    const command = Object.hasOwn(config.verify, name) ? config.verify[name] : undefined;
    const label = `verify.${name}`;
    if (!command)
      return {
        kind: "unknown_name",
        label,
        detail: `The Workflow (workflow.yaml) assigns a verification that config.yaml does not have, so nothing can be run: ${unknownNameMessage(scene, name, config)}`,
      };
    return { kind: "assigned", verify: { scene, from: "workflow", label, command: [...command] } };
  }
  const { actions } = config;
  if (actions.test.length === 0) {
    const unused = Object.keys(config.verify);
    return {
      kind: "unassigned",
      detail:
        `No verification is assigned to ${SCENE_COMMANDS[scene]}: the Workflow's verify.${scene} is not written and actions.test is empty, so the check is not judged (confirm it with the repository's check)` +
        (unused.length > 0
          ? `. config.yaml has verify.${unused.join(", verify.")}, but a name runs only where the Workflow's verify points a scene at it (dg workflow show --help)`
          : ""),
    };
  }
  const verify: SceneVerify = {
    scene,
    from: "actions",
    label: "actions.test",
    command: [...actions.test],
  };
  if (actions.light_test.length > 0 && actions.light_paths.length > 0)
    verify.light = { command: [...actions.light_test], paths: [...actions.light_paths] };
  if (
    scene === "pre_review" &&
    actions.pre_review_test.length > 0 &&
    !sameCommand(actions.pre_review_test, actions.test)
  )
    verify.instead = [...actions.pre_review_test];
  return { kind: "assigned", verify };
}

/**
 * Workflow の verify が config の verify にない名前を指している場所の指摘（場面の順）。読み込み（dg workflow validate）と
 * dg workflow set と、品質ゲートの結果が同じ文を使う
 */
export function unknownVerifyNames(
  config: Pick<VerifyConfig, "verify">,
  assignment: VerifyAssignment,
): string[] {
  return VERIFY_SCENES.flatMap((scene) => {
    const name = assignment[scene];
    return name !== undefined && !Object.hasOwn(config.verify, name)
      ? [unknownNameMessage(scene, name, config)]
      : [];
  });
}

/** config の verify の名前を指している場面（dg config unset が、指されている名前を消す前に止めるのに使う） */
export function scenesAssigned(assignment: VerifyAssignment, name: string): VerifyScene[] {
  return VERIFY_SCENES.filter((scene) => assignment[scene] === name);
}
