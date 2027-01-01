// コマンド定義の形。CLI・HTTP・Webview はこの定義を写すだけで、ロジックを持たない（ADR-033）

import type { z } from "zod";
import { UsageError } from "../errors.js";
import { commandOperation } from "../workflow/resolve.js";
import { requireOperation, type PermissionInput } from "./permission.js";
import {
  checkOutside,
  describeOutside,
  outsideAdoptOrDiscard,
  outsideError,
  type OutsideChanges,
} from "../git/outside.js";
import { REBASE_REMEDY } from "../git/rebase.js";
import { forgetIdentityConfig, missingDataRemote } from "../git/repo.js";
import type { ActorKind, UserSource } from "../model/actor.js";
import { dataRemoteMissingText } from "../model/remote-url.js";
import type { WriteContext, WriteOutcome } from "../git/write.js";
import type { WorktreeOrigin } from "../git/worktree.js";
import type { HistoryReader } from "../git/history.js";

/** 操作の主体。入口が決める（CLI は環境変数かオプション、UI は常に human） */
export interface ActorInfo {
  kind: ActorKind;
  /** ユーザ名。既定は git config の deguboard.user、git の user.name、OS のユーザ名の順 */
  user: string;
  /** ユーザ名の出どころ（whoami が返す） */
  userSource: UserSource;
  /** `eiki` か `eiki/agent`。created_by と assignee に記録する（model/actor.ts） */
  id: string;
}

export interface CommandContext extends WriteContext {
  actor: ActorInfo;
  now: () => Date;
  /** openContext が worktree を作ったときだけ入る（init の結果に使う） */
  worktree?: WorktreeOrigin | undefined;
  /** マージドライバとして git に登録する、dg を呼ぶ argv の前置（init と sync が登録する。git/merge.ts） */
  mergeDriver?: readonly string[] | undefined;
  /** 環境変数。Adapter が会話記録の場所と DEGUBOARD_NO_TRANSCRIPTS と run start・ticket claim の agent の判定を、ask が HOME（Skill の置き場所）を見る。省けば process.env */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * ストアを開いていない文脈（コマンドの storeless が真のとき openContextFor が作る）。repo の場所（topLevel・commonDir・dataDir・localDir）と
   * now・env だけを持ち、store・config・actor を読むと例外になる。repo.dataRemote は storelessRemote が真のときだけ読める（repo.codeRemote は読めない）
   */
  storeless?: boolean | undefined;
  /** 経過の読み手。プロセス内の CommandClient が HEAD で使い回す読み手を入れる（local.ts）。省けば毎回 git log を読む readHistory */
  readHistory?: HistoryReader | undefined;
}

export interface CommandResult<O> {
  data: O;
  write?: WriteOutcome | undefined;
  warnings: string[];
}

export interface CommandDef<I extends z.ZodType, O> {
  /** `ticket.create` のように群と操作をドットでつなぐ。群の中をさらに分けるときは 3 つをつなぐ（`label.axis.set` は `dg label axis set`） */
  name: string;
  group: string;
  summary: string;
  input: I;
  /** データを書き換えるか */
  write: boolean;
  /** repo：初期化前でも動く（init）。store：deguboard worktree が要る */
  needs: "repo" | "store";
  /** CLI で位置引数にする入力のキー（順に）。最後が配列なら可変長 */
  positionals?: readonly string[] | undefined;
  /**
   * 入力がこれを満たすとき、入口（openContextFor）はストアを開かずに場所だけの文脈で呼ぶ（CommandContext の storeless）。
   * 何度も呼ばれて待ちが効く操作のためにある（dg hook の PreToolUse。t554）。Workflow を読まないので governance も判定しない
   */
  storeless?(input: z.output<I>, env: Readonly<Record<string, string | undefined>>): boolean;
  /**
   * storeless が真の入力のうち、config のデータのリモートの名前（git.data_remote。省けば git.remote）だけを読む文脈で動かすもの（t770）。真なら repo.dataRemote を読める。
   * dg の外の変更を Stop で確かめる（checkOutside が repo.dataRemote を使う）ために、ストアを開かずに済ませる。ほかの config の項目は読めない
   */
  storelessRemote?(input: z.output<I>, env: Readonly<Record<string, string | undefined>>): boolean;
  /**
   * dg の外の変更の検査（SY-7）を runCommand で行わない。自分で扱うコマンドだけが付ける（取り込む dg adopt と、
   * Stop で確かめてエージェントに返し、ほかのイベントで作業を止めない dg hook、書くときだけ止めて読むだけのときは警告にする dg pr ready、
   * 全体の検査の秒数を書くが、計測の値のためにマージを止めないので警告にする dg pr merge）
   */
  ownsOutsideCheck?: boolean;
  /**
   * やめた入力のキーと、渡されたときの誤りの文（UsageError）。スキーマから外したキーは zod が黙って捨てるので、
   * 渡した人に項目がなくなったことを伝える。flag は CLI のオプションの名前で、CLI はヘルプに出さずに受けてここに回す
   */
  retiredInputs?: Readonly<Record<string, RetiredInput>>;
  run(ctx: CommandContext, input: z.output<I>): Promise<CommandResult<O>>;
}

export interface RetiredInput {
  flag: string;
  message: string;
}

/** 入力にやめたキーがあれば、その誤りの文 */
function retiredInputError(def: AnyCommand, rawInput: unknown): string | undefined {
  if (!def.retiredInputs || typeof rawInput !== "object" || rawInput === null) return undefined;
  const key = Object.keys(def.retiredInputs).find(
    (k) => (rawInput as Record<string, unknown>)[k] !== undefined,
  );
  return key === undefined ? undefined : def.retiredInputs[key]!.message;
}

// 入口がコマンドを型を気にせず列挙するための形
export type AnyCommand = CommandDef<z.ZodType, unknown>;

export function defineCommand<I extends z.ZodType, O>(def: CommandDef<I, O>): CommandDef<I, O> {
  return def;
}

export function ok<O>(data: O, write?: WriteOutcome, warnings: string[] = []): CommandResult<O> {
  return { data, write, warnings: [...(write?.warnings ?? []), ...warnings] };
}

/**
 * 入力を検証してから実行する。形の誤りは UsageError（終了コード 2）。
 * 名前だけで操作が決まるコマンド（workflow/resolve.ts の commandOperation：Core に固定の workflow set、流れの段階の
 * Iteration・Epic への出し入れ・Plan の承認・Iteration を閉じる/再開する、カンバンの管理の起票・チケットを消す・Epic を閉じる/再開する・ラベルの語彙を書く）は、
 * 実行の前に Core の固定と Workflow の flow・governance で判定し、通らなければ TRANSITION_REJECTED で止める
 * （全入口がここを通るので検査は 1 か所）。入力とデータで決まる操作（チームの設定・担当の付け替え・段を下げる・
 * ticket update の Iteration と Epic・dg が作った base を外す epic update と iteration update）は、コマンドが同じ判定（permission.ts の requireOperation）を自分で呼ぶ。
 * ストアを開いていない文脈（storeless）では Workflow がないので検査しない。
 * データのリポジトリに dg の外の変更（SY-7）があれば、書くコマンドは OUTSIDE_CHANGES で止め、読むだけのコマンドは警告を足す
 * （ストアを開かない文脈・初期化の前に動く needs: repo・検査を自分で扱うコマンドでは見ない）。
 * config が名指ししたデータのリモート（git.data_remote の名前か URL）がこのクローンで使えなければ、済んだ操作に警告を足す（push の要る操作は書く前にエラーになる）。
 * ここはロックの外なので、書く前の決め手はデータに書くときの書き込みのロックの中の検査（withWriteLock）で、ここは早く知らせるだけ。
 * 操作の中で覚えた git config の値（主体と作者。git/repo.ts の identityConfigs）は、成否によらず操作の終わりに捨てる
 * （文脈を持ち続ける入口（local.ts）で、次の操作が古い値を使わないように。t1075）
 */
export async function runCommand<I extends z.ZodType, O>(
  def: CommandDef<I, O>,
  ctx: CommandContext,
  rawInput: unknown,
): Promise<CommandResult<O>> {
  try {
    return await runChecked(def, ctx, rawInput);
  } finally {
    forgetIdentityConfig(ctx.repo);
  }
}

async function runChecked<I extends z.ZodType, O>(
  def: CommandDef<I, O>,
  ctx: CommandContext,
  rawInput: unknown,
): Promise<CommandResult<O>> {
  const retired = retiredInputError(def as AnyCommand, rawInput);
  if (retired !== undefined) throw new UsageError(retired);
  const parsed = def.input.safeParse(rawInput);
  if (!parsed.success) {
    const { prettifyError } = await import("zod");
    throw new UsageError(`Invalid input for ${def.name}`, prettifyError(parsed.error));
  }
  const operation = ctx.storeless ? undefined : commandOperation(def.name);
  if (operation)
    requireOperation(
      ctx,
      operation,
      parsed.data as PermissionInput,
      `dg ${def.name.replaceAll(".", " ")}`,
    );
  const check =
    ctx.storeless || def.needs === "repo" || def.ownsOutsideCheck
      ? undefined
      : await checkOutside(ctx.repo);
  if (check?.kind === "found" && def.write) throw outsideError(check.changes, def.name);
  // rebase の途中は外の変更と報告しない。書くコマンドは書き込みのロックの中（settleRebase）が取り消すか止める（t753）
  const ran = await def.run(ctx, parsed.data);
  // 名指ししたデータのリモートがこのクローンにない：push の要る操作はエラーで止まっている（requireDataRemote）。
  // ここまで来た操作（読むだけ・手元にだけ書く）は続け、同期していないことを警告で知らせる
  const missing = ctx.storeless ? undefined : missingDataRemote(ctx.repo, ctx.config);
  const result = missing
    ? { ...ran, warnings: [...ran.warnings, dataRemoteMissingWarning(missing)] }
    : ran;
  if (check?.kind === "found")
    return { ...result, warnings: [...result.warnings, outsideWarning(check.changes)] };
  if (check?.kind === "rebasing" && !def.write)
    return { ...result, warnings: [...result.warnings, rebaseWarning(check.byDg)] };
  if (check?.kind === "set_aside" && !def.write)
    return { ...result, warnings: [...result.warnings, SET_ASIDE_WARNING] };
  return result;
}

/** 名指ししたデータのリモートがこのクローンにないまま済んだ操作の警告（読んだのは手元のデータで、取り込みも push もしていない） */
export function dataRemoteMissingWarning(value: string): string {
  return dataRemoteMissingText(value).warning;
}

/** 読むだけのコマンドが rebase の途中を見つけたときの警告（読んだデータは途中の状態） */
export function rebaseWarning(byDg: boolean): string {
  return byDg
    ? "A rebase that an earlier dg left halfway (it was stopped or timed out) remains in the deguboard worktree, so what was read may be halfway. The next dg command that writes aborts it"
    : `A rebase started outside dg is in progress in the deguboard worktree, so what was read may be halfway, and dg commands that write stop. ${REBASE_REMEDY}`;
}

/** 読むだけのコマンドが、前の dg が退けたままの変更を見つけたときの警告（読んだデータには、その変更が入っていない） */
export const SET_ASIDE_WARNING =
  "Uncommitted changes that an earlier dg set aside for a sync (it was stopped, or could not put them back) are not back in the deguboard worktree, so what was read does not include them. Nothing is lost: the next dg command that writes puts them back, or says how";

/**
 * 読むだけで済んだときの、dg の外の変更の警告（runCommand と、検査を自分で扱う pr ready が使う）。
 * 規則の文（outsideRemedy の先頭と同じ文）までを 1 つの文字列で書く：変更の一覧は「). 」を含みうるので、
 * 画面の訳の鍵が一覧の終わりを括弧の後ろの規則の文で見つける（packages/web の l10n-core.ts）
 */
export function outsideWarning(changes: OutsideChanges): string {
  return `The data repository has changes made outside dg (${describeOutside(changes)}). Write the data (.git/deguboard/) only with dg commands. ${outsideAdoptOrDiscard(changes)}`;
}
