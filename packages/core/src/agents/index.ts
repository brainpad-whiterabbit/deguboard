// Agent Adapter の一覧と、Run の使用量の取り込み（AG-5・MT-1・MT-2、ADR-029）。
// Core の汎用部分はここだけを import し、Run の agent の値で Adapter を選ぶ。adapters/ を直接 import しない（.oxlintrc.json）

import type { Config } from "../model/config.js";
import { claudeCodeAdapter } from "./adapters/claude-code.js";
import { checkCommandsOf } from "./check-commands.js";
import type {
  AgentAdapter,
  AgentEnv,
  CollectedUsage,
  CollectedWaits,
  HookSupport,
  SkillDirs,
  SkillQuery,
  UsageQuery,
} from "./define.js";

export type * from "./define.js";

// Adapter は Claude Code だけに置く（理由は先頭のコメントの ADR）。ほかの agent の Run も記録はでき、使用量は null のまま
const ADAPTERS: readonly AgentAdapter[] = [claudeCodeAdapter];

/** Adapter のある agent の名前 */
export function agentNames(): string[] {
  return ADAPTERS.map((a) => a.name);
}

/** 検査とテストを回していた秒数（Run の check_seconds）を数える Adapter の agent の名前。ヘルプと設定の説明が使う */
export function checkAgentNames(): string[] {
  return ADAPTERS.filter((a) => a.countsChecks).map((a) => a.name);
}

/** Adapter が Skill を読むディレクトリをまとめたもの。ask が形式の既定を決めるのに使う（AG-8） */
export function agentSkillDirs(query: SkillQuery): string[] {
  return agentSkillPlaces(query).map((p) => p.dir);
}

/** Skill の置き場所の 1 つ。scope は project（リポジトリ）か personal（個人）で、dg skill install の呼び名と同じ */
export interface SkillPlace {
  scope: "project" | "personal";
  /** Skill のディレクトリの絶対パス */
  dir: string;
}

/**
 * Adapter が Skill を読むディレクトリを、置き場所ごとに返す（project、personal の順）。topLevel を省くと personal だけ（リポジトリの外）。
 * Skill の置き場所を並べるのはここだけで、agentSkillDirs もここを通す。入れてある dg の Skill が古いかを確かめるのに使う
 */
export function agentSkillPlaces(query: {
  env: AgentEnv;
  topLevel?: string | undefined;
}): SkillPlace[] {
  return agentSkillPlaceGroups(query).flat();
}

/**
 * agentSkillPlaces を agent ごとに分けたもの（Skill のない agent は入れない）。
 * agent はリポジトリと個人の両方の Skill を読むので、入れていない Skill を案内するときに、同じ agent のほかの置き場所にあるかを見るのに使う
 */
export function agentSkillPlaceGroups(query: {
  env: AgentEnv;
  topLevel?: string | undefined;
}): SkillPlace[][] {
  const { topLevel } = query;
  return ADAPTERS.flatMap((a): SkillPlace[][] =>
    a.skillDirs
      ? [
          [
            ...(topLevel === undefined
              ? []
              : [{ scope: "project" as const, dir: a.skillDirs.project(topLevel) }]),
            { scope: "personal", dir: a.skillDirs.personal(query.env) },
          ],
        ]
      : [],
  );
}

/** dg skill install が Skill を書くエージェント（core の commands/skill-files.ts の installSkill。汎用部分は製品の名前を書かないので、ここから引く） */
export const DEFAULT_SKILL_AGENT = "claude-code";

/**
 * 前の版が agent ごとのモデル名（models.<agent>.<tier>）を読んだ agent。t1465 でその鍵をなくし、残った値を
 * なくした config の項目として知らせるのに使う（core の storage/removed-config-keys.ts。汎用部分は製品の名前を書かないので、ここから引く）。
 * 鍵を作れたのは、呼んだ agent を判定できた Adapter だけだった。lead は手順を進める agent で、その値は models.<tier> へそのまま移せる。
 * others の値は lead が受け付けないモデル名でありうる。label は警告の文に出す名前
 */
export const FORMER_MODEL_AGENTS: {
  readonly lead: { readonly name: string; readonly label: string };
  readonly others: readonly string[];
} = {
  lead: { name: "claude-code", label: "Claude Code" },
  others: ["codex"],
};

/** agent の Skill の置き場所。dg skill install が書く先を決めるのに使う。Skill のない agent は undefined */
export function skillDirsOf(agent: string): SkillDirs | undefined {
  return findAdapter(agent)?.skillDirs;
}

/** agent のフック（dg hooks install・dg hook）。フックのない agent は undefined */
export function hooksOf(agent: string): HookSupport | undefined {
  return findAdapter(agent)?.hooks;
}

/** フックを持つ agent の名前 */
export function hookAgentNames(): string[] {
  return ADAPTERS.filter((a) => a.hooks).map((a) => a.name);
}

/** 環境変数から判定した agent。agent は 1 つの Adapter だけが自分と判定したときの名前で、それ以外は null */
interface AgentDetection {
  agent: string | null;
  /** 自分と判定した Adapter の名前。2 つ以上なら（エージェントの中から別のエージェントを呼んだなど）どれとも決めない */
  matched: string[];
}

/**
 * dg を呼んだプロセスの環境変数から agent を判定する（AG-5・RN-1）。run start と ticket claim が --agent を省いたときに使い、
 * 判定できなければ（判定する Adapter がないか、2 つ以上が自分と判定した）agent は null
 */
export function detectAgent(env: AgentEnv): AgentDetection {
  const matched = ADAPTERS.filter((a) => a.detect?.(env) === true).map((a) => a.name);
  return { agent: matched.length === 1 ? matched[0]! : null, matched };
}

/**
 * 環境変数から判定した agent の Adapter が読む会話記録のセッション ID（AG-5）。agent を判定できないか、
 * その Adapter がセッションを読まなければ undefined
 */
export function sessionFromEnv(env: AgentEnv): string | undefined {
  const { agent } = detectAgent(env);
  return agent ? findAdapter(agent)?.sessionFromEnv?.(env) : undefined;
}

function findAdapter(agent: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.name === agent);
}

/** DEGUBOARD_NO_TRANSCRIPTS が空でも 0 でもなければ、そのマシンでは会話記録を読まない */
function refusedOnThisMachine(env: UsageQuery["env"]): boolean {
  const v = env["DEGUBOARD_NO_TRANSCRIPTS"];
  return v !== undefined && v !== "" && v !== "0";
}

/**
 * finish の前に、Run の agent の Adapter で使用量を取り込む。取れない値は null のまま警告を返し、例外にしない（RN-2）。
 * 読む許可は config の metrics.read_transcripts（チームの方針）と DEGUBOARD_NO_TRANSCRIPTS（個人の拒否）の両方で確かめる。
 * 検査とテストに数えるコマンドは config から決めて Adapter に渡す（check-commands.ts）
 */
export async function collectRunUsage(
  config: Pick<Config, "metrics" | "actions">,
  query: UsageQuery,
): Promise<CollectedUsage> {
  // 警告の文は場合ごとに 1 つの文字列で書く（画面が訳の表の鍵にする。packages/web の l10n-core.ts）
  const skipped = (warning: string): CollectedUsage => ({
    usage: { input: null, output: null, cache_read: null, cache_write: null },
    model: null,
    tools: null,
    checks: null,
    warnings: [warning],
  });
  const adapter = findAdapter(query.run.agent);
  if (!adapter) {
    return skipped(
      `There is no Adapter for agent ${query.run.agent} (only ${agentNames().join(", ")} can be imported). Usage is left as null`,
    );
  }
  if (!config.metrics.read_transcripts) {
    return skipped(
      "metrics.read_transcripts is false, so the conversation record is not read. Usage is left as null",
    );
  }
  if (refusedOnThisMachine(query.env)) {
    return skipped(
      "DEGUBOARD_NO_TRANSCRIPTS is set, so the conversation record is not read. Usage is left as null",
    );
  }
  try {
    return await adapter.readTranscriptUsage({ ...query, checkCommands: checkCommandsOf(config) });
  } catch (e) {
    return skipped(
      `Cannot read the ${adapter.name} conversation record (${errorCode(e)}). Usage is left as null`,
    );
  }
}

/** メッセージはパスや中身を含みうるので、コード（なければ例外の名前）だけを出す */
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : e instanceof Error ? e.name : "unknown";
}

/**
 * finish の前に、Run の agent の Adapter で、親の依頼を待った区間を取り込む（RN-1）。使用量と同じ会話記録を、同じ許可で読む。
 * 数えられなければ intervals は null で、例外にしない（RN-2）。Adapter がない・待ちを数えない・読む許可がないときは、
 * 警告を出さない（Adapter と許可は collectRunUsage が同じ理由を警告する。待ちを数えない Adapter は欠けでなく仕様）
 */
export async function collectRunWaits(
  config: { metrics: Pick<Config["metrics"], "read_transcripts"> },
  query: UsageQuery,
): Promise<CollectedWaits> {
  const adapter = findAdapter(query.run.agent);
  if (
    !adapter?.readTranscriptWaits ||
    !config.metrics.read_transcripts ||
    refusedOnThisMachine(query.env)
  ) {
    return { intervals: null, warnings: [] };
  }
  try {
    return await adapter.readTranscriptWaits(query);
  } catch (e) {
    return {
      intervals: null,
      warnings: [
        `Cannot read the waits from the ${adapter.name} conversation record (${errorCode(e)}). waited_seconds is left as null`,
      ],
    };
  }
}
