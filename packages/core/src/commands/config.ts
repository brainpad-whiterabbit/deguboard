// dg config：設定の読み書き（show・set・unset。branching は branching.ts）。ほかの用意のコマンドは setup.ts。
// 項目・既定値・範囲のスキーマは model/config.ts に置き、ここはそれに当てて config.yaml と個人の設定を読み書きするコマンドの定義

import { z } from "zod";
import { OperationError } from "../errors.js";
import { withLock } from "../git/lock.js";
import { findDataRemoteView, listRemotes, type GitRepo, type RemoteView } from "../git/repo.js";
import { withWrite } from "../git/write.js";
import {
  configFields,
  configSchema,
  dataRemoteNameOf,
  dataRemoteViewOf,
  defaultConfig,
  nestedConfigValue,
  NO_DATA_REMOTE,
  type Config,
  type ConfigField,
  type DataRemoteView,
  verifyFields,
} from "../model/config.js";
import {
  LABEL_AXIS_CANDIDATES,
  labelAxesState,
  type LabelAxesState,
  type LabelAxisCandidate,
} from "../model/label-axes.js";
import { displayRemoteUrl, remoteUrlHasCredentials } from "../model/remote-url.js";
import {
  DEFAULT_VERIFY_REUSE,
  scenesAssigned,
  VERIFY_REUSES,
  verifyCommandOf,
  verifyEntryOf,
  verifyReuseOf,
  type VerifyEntry,
  type VerifyReuse,
} from "../model/verify.js";
import { REMOVED_CONFIG_KEYS, removedConfigIssues } from "../storage/removed-config-keys.js";
import { decideDataRemoteNone } from "./data-remote-none.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import {
  hasRecord,
  permissionFields,
  recordNote,
  rejectUnjudgedAuto,
  requireOperation,
  type PermissionInput,
} from "./permission.js";
import { sharedDataTarget } from "./shared-data-target.js";
import { pinDefaultBase } from "./ticket-base.js";

export const configShow = defineCommand({
  name: "config.show",
  group: "setup",
  summary:
    "Show settings filled in with defaults: the values each command uses, layered as personal overrides (deguboard-local/config.yaml) > team config.yaml > defaults. " +
    `An item that dg no longer uses (${REMOVED_CONFIG_KEYS.join(", ")}) left in the team's config.yaml with a value (not an empty list or null, nor an empty string in an agent's model) is named in a warning with the command that removes it, and for an agent's model, how to move the value to models.<tier> (dg validate shows the same warning)`,
  input: z.object({
    fields: z
      .boolean()
      .optional()
      .describe(
        "Also show, with the values, each leaf item's key, type, default, summary, description, example, empty (what an empty value does), option_descriptions, and scope (scope: team is team-only, local can be overridden personally), plus the team values, personal overrides, and the defaults of every item (in the form { config, team, local, defaults, fields }; used by the settings screen). remotes lists this clone's git remotes as { name, url }, with credentials (user:token@) removed from the URL. data_remotes has what the saved git.data_remote points to in this clone, for the team's value (team) and for the value in effect (config): kind url with the remote's name and url (from_code when git.data_remote is empty and git.remote's remote is used; a URL is matched by host and path, so an https URL and an ssh or scp-style URL of one repository count as the same), none (the data is not synced), missing (no remote has that name), or by_url (a URL that no remote of this clone points to). fields also has one item for each name that the team's config.yaml has under verify (verify.<name>, a list: the words of that verification's command; a new name is written with dg config set verify.<name>). fields leaves out the perspectives of the retrospective (retro.perspectives), which are nested by perspective and written with dg retro; their default is in defaults. fields also leaves out the axes of the labels (labels.axes), written with dg label axis; label_axes_state has their state (undecided, off, or on, as in dg label axis list) and label_axis_candidates has the candidate axes that dg holds",
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    // 同じ文脈で config.set した後も今の値を出すよう、ctx.config（開いたときの写し）でなく store から読む
    const config = ctx.store.config;
    const warnings = removedConfigIssues(ctx.store.teamConfig).map(
      (i) => `${i.path}: ${i.message}`,
    );
    if (input.fields) {
      return ok<ConfigShowView | Config>(
        {
          config,
          team: ctx.store.teamConfig,
          local: ctx.store.localConfig,
          defaults: defaultConfig(),
          fields: [...configFields(), ...verifyFields(ctx.store.teamConfig.verify)],
          label_axes_state: labelAxesState(ctx.store.teamConfig.labels.axes),
          label_axis_candidates: LABEL_AXIS_CANDIDATES,
          remotes: await listRemotes(ctx.repo),
          data_remotes: {
            team: await shownDataRemote(ctx.repo, ctx.store.teamConfig),
            config: await shownDataRemote(ctx.repo, config),
          },
        },
        undefined,
        warnings,
      );
    }
    return ok<ConfigShowView | Config>(config, undefined, warnings);
  },
});

/** config のデータのリモートの値がこのクローンで指すもの（当たるリモートは findDataRemote と同じ決め方。リモートを足さない） */
async function shownDataRemote(
  repo: Pick<GitRepo, "topLevel">,
  config: Config,
): Promise<DataRemoteView | null> {
  const value = dataRemoteNameOf(config);
  return dataRemoteViewOf(config, value ? await findDataRemoteView(repo, value) : null);
}

/** config.show --fields の出力。設定画面が値・既定値・要約と説明・例・空のときの動き・選択肢ごとの説明・範囲・空にすると既定に戻るか（clears_to_default）を一度に読む */
export interface ConfigShowView {
  /** 個人 > チーム > 既定 を重ねた、各コマンドが使う値 */
  config: Config;
  /** チームの config.yaml を既定で補った値（個人の上書きを含まない） */
  team: Config;
  /** 個人の上書き（ドット区切りの項目名 → 値）。上書きできる項目でスキーマに合うものだけ */
  local: Record<string, unknown>;
  /**
   * どの値も既定のままの config（config.yaml が空のときの値）。葉の項目の既定は fields の default と同じ値で、
   * fields に入らない振り返りの観点（retro.perspectives）の既定もここで返す。画面は値がこれと同じときだけ、既定のままとして表示言語に訳す（UI-11）
   */
  defaults: Config;
  fields: ConfigField[];
  /**
   * チームのラベルの軸（labels.axes）の状態（model/label-axes.ts の labelAxesState。dg label axis list の state と同じ）。
   * 画面は書いていない（undecided）と `[]`（off）を自分で見分けず、これを出す
   */
  label_axes_state: LabelAxesState;
  /**
   * dg が持つラベルの軸の候補（model/label-axes.ts）。fields に入らないラベルの軸（labels.axes）は既定を持たないので、
   * 画面は軸の名前と説明がこの候補と同じときだけ、候補のままとして説明を表示言語に訳す（UI-11）
   */
  label_axis_candidates: readonly LabelAxisCandidate[];
  /**
   * このクローンのリモート（名前と、認証情報を落とした URL。git/repo.ts の listRemotes）。設定画面は git.remote・git.data_remote の欄の下に、
   * 欄の値が指すリモートの URL を出す（git.remote と、保存する前の git.data_remote の値を名前で引く）
   */
  remotes: RemoteView[];
  /**
   * 保存済みの git.data_remote がこのクローンで指すもの（model/config.ts の dataRemoteViewOf）。team はチームの値、
   * config は個人を重ねた値のもの。URL を手元のリモートと比べるのも、名前か URL かを見分けるのも core だけがして、
   * 設定画面は欄が保存済みの値のときにこれをそのまま出す
   */
  data_remotes: { team: DataRemoteView | null; config: DataRemoteView | null };
}

/** "true"/"false"/数字の文字列は値に直す（CLI から来る）。文字列の項目に合わなければ config.set は元の文字列で試し直す */
function coerce(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/** CLI から来た配列の項目。カンマ区切りで、空文字は空の配列 */
function splitList(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** 項目の名前を最上位と残りに分け、--local なら個人で上書きできる項目かも確かめる */
function splitKey(
  key: string,
  local: boolean,
): { top: string; rest: string[]; field?: ConfigField } {
  const [top, ...rest] = key.split(".");
  if (!top) throw new OperationError("VALIDATION_FAILED", "key is empty");
  const field = configFields().find((f) => f.key === key);
  if (local && field?.scope !== "local") {
    throw new OperationError(
      "VALIDATION_FAILED",
      `${key} cannot be set in personal settings`,
      field
        ? "This item is team-only. Drop --local and change the team's config.yaml"
        : `Not in the schema. Items you can override: ${configFields()
            .filter((f) => f.scope === "local")
            .map((f) => f.key)
            .join(", ")}`,
    );
  }
  return { top, rest, ...(field ? { field } : {}) };
}

/**
 * 入力の値を、スキーマに合う葉の値に直す。base（チームの値か、個人を重ねた値）に当てて確かめる。
 * 空にすると既定に戻る項目（ConfigField の clears_to_default。既定が空でない文字列の項目）を空にしたら undefined（キーを消して既定か、チームの値に戻す）。
 * どの項目がそうかは項目の定義だけが決め、ここでは型や既定値を見ない（設定画面も同じ値を読む）
 */
function resolveLeaf(
  key: string,
  rawValue: unknown,
  field: ConfigField | undefined,
  rest: string[],
  base: Config,
): unknown {
  const top = key.split(".")[0]!;
  // enum の項目は空文字・null と同じく、値を省いた（undefined）呼び出しも誤りとして弾く。
  // 通すと葉が undefined になり、スキーマの既定で補われて黙って既定に戻ってしまう（戻すのは config.unset）
  if (field?.type === "enum" && rawValue === undefined)
    throw new OperationError(
      "VALIDATION_FAILED",
      `Invalid value for ${key}`,
      `A value is required. Options: ${(field.options ?? []).join(", ")}`,
    );
  const clearsToDefault =
    field?.clears_to_default === true &&
    (rawValue === "" || rawValue === undefined || rawValue === null);
  // CLI の文字列は値に直したもの・元の文字列・カンマ区切りの配列の順に試す。元の文字列も試すので、文字列の項目に "2026"・"true" を入れられる
  const candidates: unknown[] = clearsToDefault ? [undefined] : [coerce(rawValue)];
  if (!clearsToDefault && typeof rawValue === "string")
    candidates.push(rawValue, splitList(rawValue));
  let error: z.ZodError | undefined;
  for (const leaf of candidates) {
    const next = nestedConfigValue((base as Record<string, unknown>)[top], rest, leaf);
    const probe = configSchema.safeParse({ ...base, [top]: next });
    if (probe.success) return leaf;
    error ??= probe.error;
  }
  throw new OperationError(
    "VALIDATION_FAILED",
    `Invalid value for ${key}`,
    z.prettifyError(error!),
  );
}

/** config の verify の 1 件の中の場所（verify.<名前>.command・verify.<名前>.reuse） */
const VERIFY_PARTS = ["command", "reuse"] as const;

/**
 * verify.<名前>・verify.<名前>.command・verify.<名前>.reuse への書き込みを、名前の 1 件（verify.<名前> に書く値）に直す。
 * verify のほかの鍵（verify ごと）は undefined（ほかの項目と同じ道で書く）。
 * コマンドを書くときは今の使い回し方を残し、使い回し方を書くときは今のコマンドを残す。書く形は verifyEntryOf が決める
 * （commit は配列。前からの書き方を変えない）。value の undefined は消す操作（config.unset）：名前は 1 件ごと消し、
 * 使い回し方は既定に戻し、コマンドだけは消せない
 */
function verifyEntryWrite(
  key: string,
  rest: readonly string[],
  value: unknown,
  team: Config,
): { rest: string[]; leaf: VerifyEntry | undefined } | undefined {
  const [name, part, ...more] = rest;
  if (name === undefined) return undefined;
  const invalid = (hint: string) =>
    new OperationError("VALIDATION_FAILED", `Invalid value for ${key}`, hint);
  if (
    more.length > 0 ||
    (part !== undefined && !(VERIFY_PARTS as readonly string[]).includes(part))
  )
    throw invalid(
      `Under verify.${name} there are only ${VERIFY_PARTS.join(" and ")} (verify.${name} itself takes the command)`,
    );
  const current = Object.hasOwn(team.verify, name) ? team.verify[name] : undefined;
  if (part === "reuse") {
    if (current === undefined)
      throw invalid(
        `There is no verify.${name} yet. Write its command first: dg config set verify.${name} <the words, separated by commas>`,
      );
    const reuse = value === undefined ? DEFAULT_VERIFY_REUSE : value;
    if (!(VERIFY_REUSES as readonly unknown[]).includes(reuse))
      throw invalid(`Options: ${VERIFY_REUSES.join(", ")}`);
    return { rest: [name], leaf: verifyEntryOf(verifyCommandOf(current), reuse as VerifyReuse) };
  }
  if (value === undefined) {
    if (part === "command")
      throw invalid(
        `A verification needs its command. Remove the whole name with dg config unset verify.${name}`,
      );
    return { rest: [name], leaf: undefined };
  }
  const command = typeof value === "string" ? splitList(value) : value;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((word) => typeof word === "string" && word.length > 0)
  )
    throw invalid(
      "A verify command needs at least its program: write its words separated by commas",
    );
  return {
    rest: [name],
    leaf: verifyEntryOf(
      command as string[],
      current === undefined ? DEFAULT_VERIFY_REUSE : verifyReuseOf(current),
    ),
  };
}

const LOCAL_FILE_NOTE =
  "Personal settings are in <git-common-dir>/deguboard-local/config.yaml (not put into Git, and never committed or pushed). Only items that can be overridden personally (scope is local in config show --fields) are read there, and values are read in the order personal > team > default";
const LOCAL_SET_DESCRIPTION = `Write to personal settings instead of the team's config.yaml. ${LOCAL_FILE_NOTE}`;
const LOCAL_UNSET_DESCRIPTION = `Remove the personal override and return to the team's value. ${LOCAL_FILE_NOTE}`;

/**
 * チームのデータの置き場所（git.data_remote・git.data_branch）を変える書き込みは、commit.mode によらずすぐコミットして、今の置き場所へ push する。
 * まとめ待ちに残すと、次のコマンドは新しい置き場所を使うので、元の置き場所に変更が届かず、元の置き場所を使うクローンが移ったことを知れない
 */
function moveOptions(key: string): { immediate?: true } {
  return key === "git.data_remote" || key === "git.data_branch" ? { immediate: true } : {};
}

/**
 * チームの config.yaml を変えるのは、カンバンの管理の操作（Workflow の governance.config）。個人の設定（--local）は
 * 自分のマシンだけの値なので判定しない。書き込みのロックの中（取り込んだ後の Workflow）で呼ぶ
 */
function requireTeamConfig(
  ctx: CommandContext,
  command: "config.set" | "config.unset",
  input: PermissionInput & { key: string },
): void {
  requireOperation(
    ctx,
    { command, governs: "config" },
    input,
    `changing the team's setting ${input.key}`,
  );
}

/** チームの設定の書き込みの扱い。承認者と強制の理由は、その操作のコミットに残す（まとめ待ちにしない） */
function teamWriteOptions(input: PermissionInput & { key: string }): { immediate?: true } {
  return hasRecord(input) ? { immediate: true } : moveOptions(input.key);
}

/** チームの config.yaml を変える操作のヘルプの決まり（個人の設定の --local を除く）。--local を持たない dg config branching set もこれを使う */
export const TEAM_GOVERNANCE_NOTE =
  "Changing the team's config.yaml is judged by the Workflow's governance.config (dg workflow show gives its value; see dg workflow show --help for the values): an agent passes --approved-by after a person approved the change, and the approver is recorded in the commit message (--auto goes ahead without asking only when the value is ask_unless_auto).";

/** dg config set と dg config unset のヘルプの決まり。--local を持つので、個人の設定が判定されないことを足す */
const TEAM_CONFIG_NOTE = `${TEAM_GOVERNANCE_NOTE} Personal settings (--local) are not judged`;

/** config.set と config.unset のヘルプに足す、git.base_branch を変えるときの書き込みの案内（pinBaseBeforeChange） */
export const BASE_PIN_NOTE =
  "A change to the team's git.base_branch also writes, in the same commit, the previous value as base to the tickets in progress or in review that have no base recorded, so that work already started keeps its base (the result's warnings list them). ";

export const configSet = defineCommand({
  name: "config.set",
  positionals: ["key", "value"],
  group: "setup",
  summary:
    "Change one item of config.yaml (point to it with dots, like commit.mode). Separate array items with commas, and set an empty string to empty the list. For a non-empty string default (such as priority.*; clears_to_default is true in config show --fields), an empty string returns it to the default. For items with choices (such as commit.mode), empty, null, and omitted values are rejected. For number items (such as work.parallel), a string of digits is turned into a number, and values out of range are rejected. --local writes to personal settings. The perspectives of the retrospective (retro.perspectives) are not written here but with dg retro perspective and dg retro metric, and the axes of the labels (labels.axes) with dg label axis set. A verification command is written under verify by a name of your choice (lowercase letters, digits, - and _), as the words of one command separated by commas: dg config set verify.fast mise,run,verify:fast. It is run without a shell and without asking, and only at the scenes where the Workflow's verify names it (dg gate --help; team-only). dg config set verify.<name>.reuse <commit, tree, or never> says how a passing result of that name is reused (commit when it is not written: the same commit; tree: any commit with the same tree, which must not be chosen for a command that picks what it runs from the diff against base; never: run every time), and writing the command again keeps it. Returns the value that was written: the team value, or the value layered with personal settings. " +
    BASE_PIN_NOTE +
    TEAM_CONFIG_NOTE,
  input: z.object({
    key: z.string().min(1).describe("Item. Example: commit.mode"),
    value: z.unknown().describe("Value"),
    local: z.boolean().optional().describe(LOCAL_SET_DESCRIPTION),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    // 振り返りの観点は観点ごとの入れ子で、1 つの値では書けない（指標の定義は数え方と出どころが揃って 1 つ）。
    // --local の分岐より先に弾く。後に置くと --local では splitKey の「スキーマにない」の案内になり、dg retro に辿り着けない
    if (input.key === "retro" || input.key.startsWith("retro."))
      throw new OperationError(
        "VALIDATION_FAILED",
        `${input.key} cannot be set with config set`,
        "Write the perspectives of the retrospective with dg retro perspective, dg retro metric, and dg retro remove (dg config unset retro.perspectives returns to the defaults)",
      );
    // ラベルの軸も軸ごとの入れ子（名前と説明が揃って 1 つ）なので、同じく --local の分岐より先に弾いて専用のコマンドを案内する
    if (input.key === "labels" || input.key.startsWith("labels."))
      throw new OperationError(
        "VALIDATION_FAILED",
        `${input.key} cannot be set with config set`,
        "Write the axes of the labels with dg label axis set and dg label axis remove (dg config unset labels.axes returns to not decided)",
      );
    if (input.local) {
      rejectUnjudgedAuto(ctx, input, "changing a personal setting");
      // 個人の設定は Git 管理外なので withWrite（取り込み・コミット・push）を通さず、同じマシンの書き込みの排他だけ取る
      const written = await withLock(ctx.repo.localDir, "write", async () => {
        const { rest, field } = splitKey(input.key, true);
        const leaf = resolveLeaf(input.key, input.value, field, rest, ctx.store.config);
        rejectRemoteCredentials(input.key, leaf);
        const notes = await requireDataRemoteNoneAllowed(ctx, input.key, leaf, "local");
        return { config: await ctx.store.writeLocalConfig(input.key, leaf), notes };
      });
      return ok(written.config, undefined, written.notes);
    }
    // 変更からやり直すと mutate がもう一度走るので、知らせは最後に通った回のものを使う
    let notes: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        const { top, rest, field } = splitKey(input.key, false);
        // 値はチームの値に当てて確かめる（個人の上書きを重ねた値だと、上書きしだいで通るかどうかが変わる）。
        // 戻りも書いたチームの値（writeConfig）。重ねた値を返すと、個人の上書きがある項目で保存が効かなかったように見える
        const team = ctx.store.teamConfig;
        // 検証の 1 件（verify.<名前> とその中）は、コマンドと使い回し方を揃えた 1 件に直してから書く
        const entry =
          top === "verify" ? verifyEntryWrite(input.key, rest, input.value, team) : undefined;
        if (entry !== undefined) {
          const probe = configSchema.safeParse({
            ...team,
            verify: { ...team.verify, [entry.rest[0]!]: entry.leaf },
          });
          if (!probe.success)
            throw new OperationError(
              "VALIDATION_FAILED",
              `Invalid value for ${input.key}`,
              z.prettifyError(probe.error),
            );
          requireTeamConfig(ctx, "config.set", input);
          return writeTeamItem(ctx, top, entry.rest, entry.leaf);
        }
        const leaf = resolveLeaf(input.key, input.value, field, rest, team);
        rejectRemoteCredentials(input.key, leaf);
        rejectAssignedVerify(ctx, top, rest, leaf ?? null);
        requireTeamConfig(ctx, "config.set", input);
        // 取り込んだ後（即時の書き込みは mutate の前に fetch する）の追跡 ref で、データのブランチがリモートにあるかを見る
        notes = await requireDataRemoteNoneAllowed(ctx, input.key, leaf, "team");
        notes = [...notes, ...(await pinBaseBeforeChange(ctx, input.key, leaf))];
        return writeTeamItem(ctx, top, rest, leaf);
      },
      {
        message: `Change config ${input.key}${recordNote(ctx, input)}`,
        ...teamWriteOptions(input),
        // データのリモートをなしにする変更は、今のデータのリモートへ push しない：通るのはデータのブランチがリモートにないボードだけで、
        // push すると、手元だけに置くと決めたボードをリモートに出してしまう（知らせる相手のクローンもない）
        ...(input.key === "git.data_remote" && input.value === NO_DATA_REMOTE
          ? { push: false as const }
          : {}),
      },
    );
    return ok(result.value, result.write, notes);
  },
});

/**
 * 認証情報（`user:token@`）を含む URL を git.data_remote に書かせない（全入口の dg config set。設定画面の保存もここを通る）。
 * チームの config はデータを読める全員に共有され、個人の設定も平文のファイルに残る。文には書かれた値を出さない
 */
function rejectRemoteCredentials(key: string, value: unknown): void {
  if (key !== "git.data_remote" || typeof value !== "string" || !remoteUrlHasCredentials(value))
    return;
  throw new OperationError(
    "VALIDATION_FAILED",
    "git.data_remote cannot hold a URL that carries credentials (a user name and token or password before @): the config is a plain file, and the team's one is shared with everyone who can read the data",
    `Write the URL without them (${displayRemoteUrl(value)}) and keep the credentials in git's credential helper, or use an SSH URL`,
  );
}

/**
 * git.data_remote を none にする dg config set を、判定（data-remote-none.ts の decideDataRemoteNone）に通す。
 * 拒むときは VALIDATION_FAILED で次の手を案内し、通すときは結果に足す知らせを返す。ほかの項目と値では何もしない
 */
async function requireDataRemoteNoneAllowed(
  ctx: CommandContext,
  key: string,
  value: unknown,
  scope: "team" | "local",
): Promise<string[]> {
  const decision = decideDataRemoteNone({
    key,
    value,
    scope,
    // 事実を読むのは git.data_remote を書くときだけ（ほかの項目の書き込みに git の起動を足さない）
    sharedOn: key === "git.data_remote" ? await sharedDataTarget(ctx) : null,
  });
  if (decision.kind === "reject")
    throw new OperationError("VALIDATION_FAILED", decision.message, decision.hint);
  return decision.kind === "allow" ? decision.warnings : [];
}

/**
 * チームの git.base_branch を変える書き込みの中で、base の記録がない作業中のチケットに前の値を書き込み、知らせを返す（TK-15）。
 * 記録のないチケットは既定を base として読むので、書かずに変えると、始めた作業の base が新しい既定へ動く。
 * 同じ書き込み（同じコミット）に入れ、設定だけが先に届くことをなくす。ほかの項目と、値が変わらない書き込みでは何もしない
 */
export async function pinBaseBeforeChange(
  ctx: CommandContext,
  key: string,
  next: unknown,
): Promise<string[]> {
  if (key !== "git.base_branch") return [];
  const previous = ctx.store.teamConfig.git.base_branch;
  if (next === previous) return [];
  const pinned = await pinDefaultBase(ctx.store, previous);
  return pinned.length === 0
    ? []
    : [
        `Recorded the previous git.base_branch (${previous}) as the base of the tickets in progress or in review that had none: ${pinned.join(", ")}. To move one to another base, use dg ticket update <ticket> --base`,
      ];
}

/**
 * チームの config.yaml の 1 項目だけを置き換える（leaf が undefined なら消す）。config.set と config.unset の書き込み。
 * 元にするのはファイルに書いてあるとおりの値。既定で補った値（teamConfig）を元にすると、同じ節のほかの項目の既定値まで
 * ファイルに残り、後の版で既定が変わっても、なくした項目になっても、人が決めた値に見える
 */
async function writeTeamItem(
  ctx: CommandContext,
  top: string,
  rest: string[],
  leaf: unknown,
): Promise<Config> {
  const raw = await ctx.store.readTeamConfigRaw();
  return ctx.store.writeConfig({ [top]: nestedConfigValue(raw[top], rest, leaf) });
}

/**
 * Workflow の verify が指している名前を config の verify から消させない（verify.<名前> と、verify ごと消す・書き換えるとき）。
 * 消すと、その場面の検証は回すものを決められなくなって通らなくなる（model/verify.ts の resolveScene）。
 * 先に Workflow の指す先を変えてから消す。workflow.yaml を読めないときは、指されているかを知れないので止めない
 * （その間はどの場面の検証も通らない）
 */
function rejectAssignedVerify(
  ctx: CommandContext,
  top: string,
  rest: string[],
  kept: unknown = undefined,
): void {
  if (top !== "verify") return;
  const assignment = ctx.store.workflow?.resolved.verify ?? {};
  // verify ごと書き換える・消すときは、書いた後に残らない名前を見る（kept は書く値。消すときは undefined）
  const stays = (name: string) => typeof kept === "object" && kept !== null && name in kept;
  const names =
    rest[0] === undefined
      ? Object.keys(ctx.store.teamConfig.verify).filter((name) => !stays(name))
      : kept === undefined
        ? [rest[0]]
        : [];
  const held = names.flatMap((name) =>
    scenesAssigned(assignment, name).map((scene) => `verify.${scene}: ${name}`),
  );
  if (held.length === 0) return;
  throw new OperationError(
    "VALIDATION_FAILED",
    `The Workflow (workflow.yaml) points at ${[top, ...rest].join(".")}, so it is not removed`,
    `${held.join(", ")}. Removing the name would leave the scene with nothing it can run, and its verification would not pass. Point the scene at another name, or take it out of the Workflow's verify, with dg workflow set first`,
  );
}

export const configUnset = defineCommand({
  name: "config.unset",
  positionals: ["key"],
  group: "setup",
  summary:
    "Remove one item from config.yaml and return it to the default (point to it with dots, like commit.mode). With --local, remove the personal override and return to the team value. dg config unset verify.<name> removes one verification command; it is refused while the Workflow's verify points a scene at that name (change the Workflow first). dg config unset verify.<name>.reuse returns that name to reusing a result for the same commit. Returns the value that was written: the team value, or the value layered with personal settings. " +
    BASE_PIN_NOTE +
    TEAM_CONFIG_NOTE,
  input: z.object({
    key: z.string().min(1).describe("Item. Example: commit.mode"),
    local: z.boolean().optional().describe(LOCAL_UNSET_DESCRIPTION),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    if (input.local) {
      rejectUnjudgedAuto(ctx, input, "changing a personal setting");
      const config = await withLock(ctx.repo.localDir, "write", async () => {
        splitKey(input.key, true);
        return ctx.store.writeLocalConfig(input.key, undefined);
      });
      return ok(config);
    }
    // 変更からやり直すと mutate がもう一度走るので、知らせは最後に通った回のものを使う
    let notes: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        const { top, rest } = splitKey(input.key, false);
        // 検証の 1 件の中（verify.<名前>.reuse）を消すのは、名前を消さずに使い回し方を既定に戻す書き込み
        const entry =
          top === "verify"
            ? verifyEntryWrite(input.key, rest, undefined, ctx.store.teamConfig)
            : undefined;
        if (entry?.leaf !== undefined) {
          requireTeamConfig(ctx, "config.unset", input);
          return writeTeamItem(ctx, top, entry.rest, entry.leaf);
        }
        rejectAssignedVerify(ctx, top, rest);
        requireTeamConfig(ctx, "config.unset", input);
        // 既定に戻すのも git.base_branch を変える書き込み（config.set と同じ）
        notes = await pinBaseBeforeChange(ctx, input.key, defaultConfig().git.base_branch);
        return writeTeamItem(ctx, top, rest, undefined);
      },
      {
        message: `Reset config ${input.key} to the default${recordNote(ctx, input)}`,
        ...teamWriteOptions(input),
      },
    );
    return ok(result.value, result.write, notes);
  },
});
