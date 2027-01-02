// 検証を回す場面と、場面ごとに回すもの（EX-6・EX-9、ADR-026）。
// 回すコマンドは config に名前を付けて置き（verify）、Workflow は場面ごとにその名前を指す（verify）。Workflow にコマンドは書かない。
// 場面の一覧と、設定から場面の検証を決める規則はここだけに置く（Workflow の形・検証・品質ゲート・フックがここから引く）。
// ここは値を受け取って決めるだけで、git・ファイルを読まない

/**
 * 検証を回す場面。チケットの場面は、push が push の前（手元の HEAD）、review が見直し役を起動する前、ready が PR を出す前
 * （dg ready）、merge がマージの前（dg merge）、release がリリースの PR の先端。
 * Iteration の場面は、audit が audit の前の base の先端、publish が公開の直前（リリースの PR をマージした後）の base の先端。
 * どれも dg gate <場面> <対象> が判定する。audit と release は、流れの関所（dg checkpoint）が覚えた結果を見る（回さない）。
 * 場面を足すときはここに足す（Workflow の形・独自の段階に使えない名前・ヘルプがここから引く）
 */
export const VERIFY_SCENES = [
  "push",
  "review",
  "ready",
  "merge",
  "audit",
  "release",
  "publish",
] as const;
export type VerifyScene = (typeof VERIFY_SCENES)[number];

/** Iteration を対象にする場面（base の先端を検証する）。ほかの場面はチケットを対象にする（作業ブランチの先端） */
const ITERATION_SCENES = ["audit", "publish"] as const satisfies readonly VerifyScene[];
export type IterationScene = (typeof ITERATION_SCENES)[number];
export type TicketScene = Exclude<VerifyScene, IterationScene>;

export function isIterationScene(scene: VerifyScene): scene is IterationScene {
  return (ITERATION_SCENES as readonly string[]).includes(scene);
}

/** 品質ゲートのほかの条件（PR・見直しなど）も判定する場面。ほかの場面は検証だけを判定する */
const GATE_SCENES = ["ready", "merge"] as const satisfies readonly VerifyScene[];
export type GateScene = (typeof GATE_SCENES)[number];

/** 検証のコマンドを回す時間の上限。リポジトリの検査の全体（テストを含む）を回す場面があるので長めにとる */
export const VERIFY_TIMEOUT_MS = 30 * 60_000;

/**
 * config の verify に付ける名前の形。小文字・数字・`-`・`_`。`.` を受けないのは、dg config set が項目を `.` で区切って指すため
 * （verify.<名前>）
 */
export const VERIFY_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * 覚えた結果の使い回し方（検証ごと）。commit は、同じコミットで同じコマンドが通っていれば回し直さない。
 * tree は、コミットが違っても tree（中身）が同じなら回し直さない（squash マージの後の base は、PR の先端と tree が同じ）。
 * never は、dg gate が毎回回す（コードが同じでも結果が変わる検証。依存の脆弱性など）。
 * tree は、base との差分で回す中身を決めるコマンドには選べない：同じ tree でも base が違えば、回す中身が変わる
 */
export const VERIFY_REUSES = ["commit", "tree", "never"] as const;
export type VerifyReuse = (typeof VERIFY_REUSES)[number];
export const DEFAULT_VERIFY_REUSE: VerifyReuse = "commit";

/**
 * config の verify の 1 件：コマンドの引数の配列か、使い回し方を添えた形（command と reuse）。
 * 配列は reuse が commit の短い書き方で、dg が書くときは commit なら配列にする（verifyEntryOf）
 */
export type VerifyEntry =
  | readonly string[]
  | { readonly command: readonly string[]; readonly reuse?: VerifyReuse | undefined };

const isCommand = (entry: VerifyEntry): entry is readonly string[] => Array.isArray(entry);

/** config の verify の 1 件から、回すコマンド（引数の配列）を取り出す */
export function verifyCommandOf(entry: VerifyEntry): string[] {
  return [...(isCommand(entry) ? entry : entry.command)];
}

/** config の verify の 1 件の、結果の使い回し方（書いていなければ commit） */
export function verifyReuseOf(entry: VerifyEntry): VerifyReuse {
  return isCommand(entry) ? DEFAULT_VERIFY_REUSE : (entry.reuse ?? DEFAULT_VERIFY_REUSE);
}

/** コマンドと使い回し方から、config に書く 1 件を作る（commit は配列の形にして、前からの書き方を変えない） */
export function verifyEntryOf(command: readonly string[], reuse: VerifyReuse): VerifyEntry {
  return reuse === DEFAULT_VERIFY_REUSE ? [...command] : { command: [...command], reuse };
}

/** config の項目の鍵のうち、検証のコマンドを読み書きするもの。使い回し方を添えた形は、値を読める鍵が command の下になる */
export function verifyCommandKey(name: string, entry: VerifyEntry): string {
  return isCommand(entry) ? `verify.${name}` : `verify.${name}.command`;
}

/** Workflow の verify：場面 → config の verify の名前（書いた順に回す）。書いていない場面は持たない */
export type VerifyAssignment = Partial<Record<VerifyScene, readonly string[]>>;

/**
 * 場面の検証を決める材料。config.yaml と workflow.yaml は、読めなかったことも値で持つ（reason は理由の文）：
 * 読めないファイルを「何も割り当てていない」と同じに扱うと、書き間違い 1 つで検証を回さずに通してしまう
 */
export interface VerifySettings {
  config:
    | { kind: "read"; verify: Readonly<Record<string, VerifyEntry>> }
    | { kind: "unreadable"; reason: string };
  workflow: { kind: "read"; verify: VerifyAssignment } | { kind: "unreadable"; reason: string };
}

/** 場面で回す検証の 1 つ：config の verify の名前と、そのコマンドと、結果の使い回し方（省くと commit） */
export interface VerifyCheck {
  name: string;
  command: string[];
  reuse?: VerifyReuse;
}

/** 検証の使い回し方（VerifyCheck の reuse を、省いた値を補って読む） */
export function reuseOf(check: Pick<VerifyCheck, "reuse">): VerifyReuse {
  return check.reuse ?? DEFAULT_VERIFY_REUSE;
}

/**
 * 場面の決まり方。assigned は回すものが決まった（checks は回す順）。unassigned は Workflow がその場面に何も割り当てていない
 * （何も回さずに通す）。blocked は回すものを決められない（通さない）：config.yaml か workflow.yaml を読めない、
 * Workflow が config の verify にない名前を指している
 */
export type SceneResolution =
  | { kind: "assigned"; scene: VerifyScene; checks: VerifyCheck[] }
  | { kind: "unassigned"; scene: VerifyScene; detail: string }
  | {
      kind: "blocked";
      scene: VerifyScene;
      why: "config_unreadable" | "workflow_unreadable" | "unknown_name";
      detail: string;
    };

/** config の verify にある名前の並び（指摘の文に出す） */
function namesOf(verify: Readonly<Record<string, VerifyEntry>>): string {
  const names = Object.keys(verify);
  return names.length > 0 ? `the names there are ${names.join(", ")}` : "it has no names";
}

/** Workflow の verify.<場面> が config の verify にない名前を指しているときの文。場所（workflow.yaml の鍵）と直し方を言う */
function unknownNameMessage(
  scene: VerifyScene,
  name: string,
  verify: Readonly<Record<string, VerifyEntry>>,
): string {
  return `verify.${scene}: ${name} is not a name under verify in config.yaml (${namesOf(verify)}). Add it with dg config set verify.${name} <command>, or point verify.${scene} at a name that exists`;
}

/**
 * 場面で回すものを決める。回すのは、Workflow の verify がその場面に書いた名前の、config の verify のコマンドだけ（書いた順）。
 * config の verify に名前があっても、Workflow が指していなければどの場面でも回らない（場面を決めるのは Workflow だけ）。
 * 読めないファイルがあれば、その場面に何を書いていたかを知れないので、どの場面も決められない（blocked）。
 * 名前が 1 つでも config になければ、ある名前のコマンドも回さずに blocked にする（一部だけ回して通ったように見せない）
 */
export function resolveScene(settings: VerifySettings, scene: VerifyScene): SceneResolution {
  const { config, workflow } = settings;
  if (workflow.kind === "unreadable")
    return {
      kind: "blocked",
      scene,
      why: "workflow_unreadable",
      detail: `workflow.yaml cannot be read (${workflow.reason}), so what the ${scene} scene verifies is unknown and nothing was run. Fix the file (dg workflow validate shows what is wrong) and judge again`,
    };
  if (config.kind === "unreadable")
    return {
      kind: "blocked",
      scene,
      why: "config_unreadable",
      detail: `config.yaml cannot be read (${config.reason}), so the commands under verify are unknown and nothing was run. Fix the file (dg validate shows what is wrong) and judge again`,
    };
  const names = workflow.verify[scene] ?? [];
  if (names.length === 0)
    return {
      kind: "unassigned",
      scene,
      detail: `No verification is assigned to the ${scene} scene (the Workflow's verify.${scene} is not written), so nothing was run`,
    };
  const unknown = names.filter((name) => !Object.hasOwn(config.verify, name));
  if (unknown.length > 0)
    return {
      kind: "blocked",
      scene,
      why: "unknown_name",
      detail: `The Workflow (workflow.yaml) assigns a verification that config.yaml does not have, so nothing was run: ${unknown.map((name) => unknownNameMessage(scene, name, config.verify)).join("; ")}`,
    };
  return {
    kind: "assigned",
    scene,
    checks: names.map((name) => {
      const entry = config.verify[name]!;
      const reuse = verifyReuseOf(entry);
      return {
        name,
        command: verifyCommandOf(entry),
        // 既定（commit）は持たせない：前からの形のままにして、使い回し方を選んだ検証だけが持つ
        ...(reuse === DEFAULT_VERIFY_REUSE ? {} : { reuse }),
      };
    }),
  };
}

/**
 * Workflow の verify が config の verify にない名前を指している場所の指摘（場面の順、場面の中は書いた順）。
 * 読み込み（dg workflow validate）と dg workflow set が同じ文を使う
 */
export function unknownVerifyNames(
  verify: Readonly<Record<string, VerifyEntry>>,
  assignment: VerifyAssignment,
): string[] {
  return VERIFY_SCENES.flatMap((scene) =>
    (assignment[scene] ?? [])
      .filter((name) => !Object.hasOwn(verify, name))
      .map((name) => unknownNameMessage(scene, name, verify)),
  );
}

/**
 * Workflow のどれかの場面が指している検証の 1 つ（dg workflow show の verifications。設定画面は写すだけ）。
 * state は、defined が config の verify にある、undefined が名前がない、unreadable が config.yaml を読めず、あるかもわからない。
 * command（引数の配列）と config_key（そのコマンドを持つ config の項目の鍵）は、defined でなければ null
 */
export interface AssignedVerification {
  name: string;
  state: "defined" | "undefined" | "unreadable";
  command: string[] | null;
  config_key: string | null;
}

/** Workflow の verify が指している検証を、場面の順（場面の中は書いた順）に、名前ごとに 1 つ返す */
export function assignedVerifications(
  config: VerifySettings["config"],
  assignment: VerifyAssignment,
): AssignedVerification[] {
  const names = new Set(VERIFY_SCENES.flatMap((scene) => assignment[scene] ?? []));
  return [...names].map((name) => {
    if (config.kind === "unreadable")
      return { name, state: "unreadable", command: null, config_key: null };
    const entry = Object.hasOwn(config.verify, name) ? config.verify[name] : undefined;
    return entry === undefined
      ? { name, state: "undefined", command: null, config_key: null }
      : {
          name,
          state: "defined",
          command: verifyCommandOf(entry),
          config_key: verifyCommandKey(name, entry),
        };
  });
}

/** config の verify の名前を指している場面（dg config unset が、指されている名前を消す前に止めるのに使う） */
export function scenesAssigned(assignment: VerifyAssignment, name: string): VerifyScene[] {
  return VERIFY_SCENES.filter((scene) => (assignment[scene] ?? []).includes(name));
}

/** コマンド（引数の配列）が同じか。覚えた結果と記録は、コミット（か tree）とこの比べ方で引く */
export function sameCommand(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((word, i) => word === b[i]);
}
