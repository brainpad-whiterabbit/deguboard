// deguboard worktree を走査してメモリ上に索引を作り、読み書きの入口になる（ADR-033）。
// 自分の書き込みは即座に索引へ反映し（write-through）、Git の取り込みの後は rescan() で作り直す。
// rescan() はファイルごとの inode・大きさ・更新時刻（ns）・変更時刻（ns）を覚え、変わっていないファイルは読み直さずに前の結果を使う。
// ファイルシステムの時刻の刻みは粗く inode も使い回されるので、更新が新しい（RACY_WINDOW_NS の内の）ファイルは覚えずに毎回読む（git の racy-clean と同じ考え方）。
// cacheDir を渡すと、覚えた結果をディスクに残して次のプロセスが開くときに使う（store-cache.ts）。印で確かめてから使うのはメモリのときと同じ

import { readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { OperationError } from "../errors.js";
import { RETIRED_PROJECT_KEYS } from "../model/common.js";
import {
  configSchema,
  nestedConfigValue,
  overlayLocalConfig,
  type Config,
} from "../model/config.js";
import { epicSchema, RETIRED_EPIC_KEYS, type Epic } from "../model/epic.js";
import {
  idFromFileName,
  idNumber,
  nextNumber,
  parseId,
  type EpicId,
  type IdKind,
  type IdOf,
  type IterationId,
  type PlanId,
  type TicketId,
} from "../model/id.js";
import { iterationSchema, RETIRED_ITERATION_KEYS, type Iteration } from "../model/iteration.js";
import type { LabelEntry, Vocabulary } from "../model/labels.js";
import { planSchema, type Plan } from "../model/plan.js";
import { isRunId, runSchema, type Run, type RunId } from "../model/run.js";
import { pendingDeps, RETIRED_TICKET_KEYS, ticketSchema, type Ticket } from "../model/ticket.js";
import { unknownVerifyNames, type VerifyAssignment, type VerifySettings } from "../model/verify.js";
import type { WorkflowDefinition } from "../model/workflow.js";
import { DEFAULT_WORKFLOW, type ResolvedWorkflow } from "../workflow/resolve.js";
import { validateWorkflow } from "../workflow/validate.js";
import { writeFileAtomic } from "./atomic.js";
import { loadLocalConfig, loadTeamConfig, readYamlFile } from "./config-file.js";
import { createDoc, readDoc, writeDoc, type Doc, type DocFormat } from "./documents.js";
import { formatIssue, type Issue } from "./issue.js";
import { loadLabels } from "./labels-file.js";
import {
  CONFIG_FILE,
  DIRS,
  LABELS_FILE,
  LOCAL_CONFIG_FILE,
  LOCAL_CONFIG_LABEL,
  deletedTicketPath,
  epicPath,
  iterationPath,
  planPath,
  RETIRED_WORKFLOWS_DIR,
  runPath,
  ticketPath,
  WORKFLOW_FILE,
} from "./paths.js";
import { RETIRED_CONFIG_KEYS } from "./retired-config-keys.js";
import {
  loadStoreCache,
  saveStoreCache,
  storeCacheFile,
  storeCacheKey,
  type CachedRead,
} from "./store-cache.js";
import { newYamlDocument, parseYamlDocument, patchYamlDocument, stringifyYaml } from "./yaml.js";

const VERIFY_NAME_UNKNOWN = "workflow_verify_name_unknown";

/**
 * Workflow の verify が config の verify にない名前を指している指摘（場所は workflow.yaml の verify.<場面>）。
 * 誤りにするが、Workflow そのものは使える形のままにする（遷移と照合は止めない）：その場面の検証が、回すものを決められないので
 * 通らなくなる（model/verify.ts の resolveScene）。名前は個人の設定では足せないので、チームの config と比べる
 */
function verifyNameIssuesOf(config: Pick<Config, "verify">, assignment: VerifyAssignment): Issue[] {
  return unknownVerifyNames(config.verify, assignment).map((message) => ({
    severity: "error",
    code: VERIFY_NAME_UNKNOWN,
    path: WORKFLOW_FILE,
    message,
  }));
}

export interface WorkflowEntry {
  path: string;
  /** workflow.yaml があるか。なければ definition はどの項目も省いた形で、resolved は Core の既定 */
  exists: boolean;
  definition: WorkflowDefinition;
  resolved: ResolvedWorkflow;
}

interface Collection<T extends { id: string }> {
  dir: string;
  format: DocFormat;
  schema: z.ZodType<T>;
  /** ファイル名から ID を取り出す。対象外のファイルなら undefined */
  idOf(fileName: string): string | undefined;
  pathOf(id: string): string;
  /**
   * やめたキー。書くたびに消す（スキーマにない項目は残す DT-2 の例外で、dg 自身が書いていた古い形だけを移す）。
   * 移すための書き込みは iteration update を引数なしで呼ぶだけでもよい
   */
  retired?: readonly string[];
}

const collections = {
  ticket: {
    dir: DIRS.tickets,
    format: "markdown",
    schema: ticketSchema,
    idOf: (f) => idFromFileName(f, "ticket"),
    pathOf: ticketPath,
    // Project（カンバンの中の区切り）と、チケットごとに選ぶ Workflow はやめた
    retired: RETIRED_TICKET_KEYS,
  } satisfies Collection<Ticket>,
  epic: {
    dir: DIRS.epics,
    format: "markdown",
    schema: epicSchema,
    idOf: (f) => idFromFileName(f, "epic"),
    pathOf: epicPath,
    // Project と、チケットだけが持つラベルはやめた
    retired: RETIRED_EPIC_KEYS,
  } satisfies Collection<Epic>,
  iteration: {
    dir: DIRS.iterations,
    format: "yaml",
    schema: iterationSchema,
    idOf: (f) => idFromFileName(f, "iteration"),
    pathOf: iterationPath,
    // 予定の期間（期間は実績の started_at・closed_at だけ）と Project はやめた
    retired: RETIRED_ITERATION_KEYS,
  } satisfies Collection<Iteration>,
  plan: {
    dir: DIRS.plans,
    format: "yaml",
    schema: planSchema,
    idOf: (f) => idFromFileName(f, "plan"),
    pathOf: planPath,
    retired: RETIRED_PROJECT_KEYS,
  } satisfies Collection<Plan>,
  // 完了時の集計だけ。実行中の詳細ログ（deguboard-local/runs/）は索引に入れない
  run: {
    dir: DIRS.runs,
    format: "json",
    schema: runSchema,
    idOf: (f) => (f.endsWith(".json") && isRunId(f.slice(0, -5)) ? f.slice(0, -5) : undefined),
    pathOf: runPath,
  } satisfies Collection<Run>,
};

export type EntityKind = keyof typeof collections;

/**
 * 更新時刻・変更時刻が rescan を始めた時刻からこの幅の内にあるファイルは覚えない。
 * 同じ刻みの中で同じ大きさに書き直されると印が変わらないため。FAT・SMB の 2 秒刻みも見込んで 3 秒にする。
 * ファイルの時刻と Date.now が同じ時計であることが前提（NFS・SMB でサーバの時計が遅れていると効かない）
 */
const RACY_WINDOW_NS = 3_000_000_000n;

/** rescan() の中で、印が前回と同じなら覚えた結果を返し、違えば load() で読み直して覚える */
type CachedLoader = <T>(relPath: string, load: () => Promise<T>) => Promise<T>;

/** 直前の rescan() で、ファイルを読み直した数と前の結果を使った数（測定とテストのため） */
export interface ScanStats {
  read: number;
  reused: number;
}
type EntityOf<K extends EntityKind> = z.output<(typeof collections)[K]["schema"]>;

/** Store.open の選択 */
export interface StoreOptions {
  /**
   * 個人の設定（config.yaml）を置く deguboard-local/ の絶対パス。省くと個人の設定は読まない。
   * 上書きできる項目（model/config.ts の scope が local）だけをチームの値に重ねる
   */
  localDir?: string | undefined;
  /**
   * 読みの結果を残すディレクトリ（deguboard-local/store-cache/ の絶対パス）。省くとディスクに残さず、開くたびにすべて読む。
   * 残した結果は、ファイルの印が同じときだけ使う（store-cache.ts）
   */
  cacheDir?: string | undefined;
}

export class Store {
  /** 各コマンドが使う値。個人 > チーム > 既定 の順に重ねたもの */
  config: Config = configSchema.parse({});
  /** チームの config.yaml を既定で補った値（個人の上書きを含まない）。1 項目を書くときの元は readTeamConfigRaw（補った既定をファイルに残さない） */
  teamConfig: Config = configSchema.parse({});
  /**
   * チームの config.yaml を読めなかった理由（YAML として読めない・スキーマに合わない）。読めていれば undefined。
   * 読めないとき teamConfig は既定だけの値で、検証の割り当て（verifySettings）はこれを見て、検証なしで通さない
   */
  teamConfigError: string | undefined;
  /** 重ねた個人の上書き（ドット区切りの項目名 → 値）。無視した項目は入らない */
  localConfig: Record<string, unknown> = {};
  /** 個人の config.yaml の中身（読めたとおり）。チームの値を書き直したときに重ね直すために持つ */
  private localRaw: unknown = undefined;
  /** 走査で見つかった、読めないファイルや定義の誤り */
  issues: Issue[] = [];
  readonly tickets = new Map<TicketId, Doc<Ticket>>();
  /** 墓標（tickets/deleted/）の番号。採番で再利用しないために読む */
  readonly deletedTicketNumbers = new Set<number>();
  /**
   * 種類ごとの、読めないファイルの ID（ファイル名が ID の形のもの）。ファイルは残っているので、採番の最大に入れ、
   * 同じ ID の作成を断る（DT-4）。読めたものは索引に入るので、ここには入れない
   */
  private readonly unreadableIds = new Map<EntityKind, Set<string>>();
  readonly epics = new Map<EpicId, Doc<Epic>>();
  readonly iterations = new Map<IterationId, Doc<Iteration>>();
  readonly plans = new Map<PlanId, Doc<Plan>>();
  readonly runs = new Map<RunId, Doc<Run>>();
  /** カンバンに 1 つの Workflow。workflow.yaml がなければ Core の既定、誤りがあって読めなければ undefined（遷移と照合が止まる） */
  workflow: WorkflowEntry | undefined;
  /** ラベルの語彙（labels.yaml。統合の記録も含む）。ファイルがなければ空で、読めない項目は入らない（issues に出る） */
  labels: Vocabulary = new Map();
  lastScan: ScanStats = { read: 0, reused: 0 };
  /**
   * 相対パスごとの読みの結果。rescan() で見つからなくなったファイルの分は捨てる。
   * 覚えた結果（Doc・config・Workflow・Issue）は次の rescan でもそのまま索引に戻すので、書き換えない（更新は複製して作る）
   */
  private readCache = new Map<string, CachedRead>();
  /** ディスクのキャッシュの場所と鍵。cacheDir を渡されなければ undefined */
  private diskCache: { file: string; key: string; loaded: boolean } | undefined;

  private constructor(
    readonly root: string,
    /** 個人の config.yaml の絶対パス。localDir を渡されなければ undefined */
    private readonly localConfigPath: string | undefined,
  ) {}

  static async open(root: string, options: StoreOptions = {}): Promise<Store> {
    const { localDir, cacheDir } = options;
    const store = new Store(root, localDir ? path.join(localDir, LOCAL_CONFIG_FILE) : undefined);
    if (cacheDir) {
      const key = await storeCacheKey(root);
      const file = storeCacheFile(cacheDir, key);
      store.readCache = await loadStoreCache(file, key);
      store.diskCache = { file, key, loaded: store.readCache.size > 0 };
    }
    await store.rescan();
    return store;
  }

  /**
   * 索引を作り直す。ディレクトリは毎回一覧し、ファイルは印（stat）が前回と同じなら読み直さない。
   * 他のプロセス（CLI・git）の書き込みは印が変わるか、更新が新しくて覚えていないかのどちらかなので取り込まれる
   */
  async rescan(): Promise<void> {
    // この時刻より前に更新されたファイルだけを覚える。覚えた後の書き込みは、刻みが粗くても印の時刻が変わる
    const settledBefore = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    const seen = new Set<string>();
    const stats: ScanStats = { read: 0, reused: 0 };
    // 覚えた結果が変わったか（ディスクのキャッシュを書き直すか）
    let changed = false;
    const cached = async <T>(relPath: string, load: () => Promise<T>): Promise<T> => {
      seen.add(relPath);
      const stamp = await this.stampOf(relPath);
      const hit = stamp === undefined ? undefined : this.readCache.get(relPath);
      if (hit && hit.stamp === stamp?.key) {
        stats.reused++;
        return hit.value as T;
      }
      stats.read++;
      const value = await load();
      if (stamp && stamp.changedNs < settledBefore) {
        this.readCache.set(relPath, { stamp: stamp.key, value });
        changed = true;
      } else if (this.readCache.delete(relPath)) changed = true;
      return value;
    };
    // Issue の順は並びの順に固定する（読み直すファイルの数で順が揺れないように）
    const issues = await Promise.all([
      this.readConfig(cached),
      this.readCollection("ticket", this.tickets, cached),
      this.readDeletedTickets(),
      this.readCollection("epic", this.epics, cached),
      this.readCollection("iteration", this.iterations, cached),
      this.readCollection("plan", this.plans, cached),
      this.readCollection("run", this.runs, cached),
      this.readWorkflow(cached),
      this.readLabels(cached),
    ]);
    // Workflow の verify が指す名前は、config と Workflow の 2 つのファイルにまたがるので、どちらも読んだ後に確かめる
    // （ファイルごとに覚えた結果には入れない）
    this.issues = [...issues.flat(), ...this.verifyNameIssues()];
    for (const key of this.readCache.keys()) {
      if (seen.has(key)) continue;
      this.readCache.delete(key);
      changed = true;
    }
    this.lastScan = stats;
    const disk = this.diskCache;
    if (disk && changed) {
      // 鍵の違う古いキャッシュの掃除は、読めるキャッシュが無かったとき（版を変えた後など）だけにする
      await saveStoreCache(disk.file, disk.key, this.readCache, !disk.loaded);
      disk.loaded = true;
    }
  }

  /**
   * ファイルの印と、更新時刻・変更時刻の新しい方。読めなければ undefined（覚えずに毎回読み、読めない理由を Issue にする）。
   * 印は読む前に取るので、読んでいる間に書き換わっても次の rescan で読み直す。絶対パス（個人の config.yaml）もそのまま受ける
   */
  private async stampOf(relPath: string): Promise<{ key: string; changedNs: bigint } | undefined> {
    try {
      const s = await stat(path.resolve(this.root, relPath), { bigint: true });
      return {
        key: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
        changedNs: s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs,
      };
    } catch {
      return undefined;
    }
  }

  // ---- 参照 ----

  private map<K extends EntityKind>(kind: K): Map<string, Doc<EntityOf<K>>> {
    return this[`${kind}s`] as unknown as Map<string, Doc<EntityOf<K>>>;
  }

  /** `t12` でも `12` でも引ける */
  resolve<K extends IdKind>(kind: K, ref: string): Doc<EntityOf<K>> | undefined {
    const id = parseId(ref, kind);
    return id ? this.map(kind).get(id) : undefined;
  }

  /** 見つからなければ NOT_FOUND */
  require<K extends IdKind>(kind: K, ref: string): Doc<EntityOf<K>> {
    const doc = this.resolve(kind, ref);
    if (!doc) throw new OperationError("NOT_FOUND", `${kind} ${ref} not found`);
    return doc;
  }

  /** カンバンの Workflow。workflow.yaml に誤りがあって読めなければ NOT_FOUND */
  requireWorkflow(): WorkflowEntry {
    if (!this.workflow) {
      throw new OperationError(
        "NOT_FOUND",
        `${WORKFLOW_FILE} has errors and cannot be read. See dg workflow validate`,
      );
    }
    return this.workflow;
  }

  /** 採番：既存（読めないファイルも、チケットは墓標も）の最大 + 1 */
  nextId<K extends IdKind>(kind: K): IdOf<K> {
    const used = [...this.map(kind).keys(), ...(this.unreadableIds.get(kind) ?? [])].map(idNumber);
    if (kind === "ticket") used.push(...this.deletedTicketNumbers);
    return `${{ ticket: "t", epic: "e", iteration: "s", plan: "p" }[kind]}${nextNumber(used)}` as IdOf<K>;
  }

  /** 終わっていない依存先（WF-2）。done・abandoned でない依存先を depends_on の順で返す。見つからない依存先も含める */
  pendingDeps(ticket: Ticket): TicketId[] {
    return pendingDeps(ticket, (id) => this.tickets.get(id)?.data.status);
  }

  /** deps_done（WF-2）。依存先がすべて done か abandoned なら真。やめたチケットは待たない */
  depsDone(ticket: Ticket): boolean {
    return this.pendingDeps(ticket).length === 0;
  }

  // ---- 書き込み（write-through）----

  async create<K extends EntityKind>(
    kind: K,
    data: Record<string, unknown>,
    body = "",
  ): Promise<Doc<EntityOf<K>>> {
    const c = collections[kind] as unknown as Collection<EntityOf<K>>;
    const id = String(data["id"]);
    // 読めないファイルの ID も既にあるものとして断る（上書きしない）。ファイルの有無は createDoc が書く前に確かめる
    if (this.map(kind).has(id) || this.unreadableIds.get(kind)?.has(id))
      throw new OperationError("ALREADY_EXISTS", `${kind} ${id} already exists`);
    const doc = await createDoc(this.root, c.pathOf(id), c.format, c.schema, data, body);
    this.map(kind).set(id, doc);
    return doc;
  }

  async update<K extends EntityKind>(
    kind: K,
    id: string,
    patch: Partial<Record<string, unknown>>,
    body?: string,
  ): Promise<Doc<EntityOf<K>>> {
    const c = collections[kind] as unknown as Collection<EntityOf<K>>;
    const doc = this.map(kind).get(id);
    if (!doc) throw new OperationError("NOT_FOUND", `${kind} ${id} not found`);
    const retired = Object.fromEntries((c.retired ?? []).map((k) => [k, undefined]));
    const next = await writeDoc(this.root, doc, c.schema, { ...retired, ...patch }, body);
    this.map(kind).set(id, next);
    return next;
  }

  /** チケットは消さずに墓標へ移す（番号を再利用しない） */
  async deleteTicket(id: TicketId): Promise<void> {
    const doc = this.tickets.get(id);
    if (!doc) throw new OperationError("NOT_FOUND", `ticket ${id} not found`);
    const to = path.join(this.root, deletedTicketPath(id));
    await writeFileAtomic(to, "");
    await rename(path.join(this.root, doc.path), to);
    this.tickets.delete(id);
    this.deletedTicketNumbers.add(idNumber(id));
  }

  /** チームの config.yaml の中身（読めたとおり。既定で補わない）。ファイルがなければ空 */
  async readTeamConfigRaw(): Promise<Record<string, unknown>> {
    const { doc } = await this.readConfigDocument();
    return (doc.toJS() ?? {}) as Record<string, unknown>;
  }

  /**
   * チームの config.yaml を書き換える（最上位の項目ごと。undefined は消す）。返すのは書いたチームの値（個人の上書きを重ねない。画面と CLI が書いた値をそのまま見せるため）。
   * やめたキー（RETIRED_CONFIG_KEYS）は、書くたびにファイルから消す
   */
  async writeConfig(patch: Record<string, unknown>): Promise<Config> {
    const { doc } = await this.readConfigDocument();
    patchYamlDocument(doc, {
      ...patch,
      ...Object.fromEntries(RETIRED_CONFIG_KEYS.map((k) => [k, undefined])),
    });
    const parsed = configSchema.safeParse(doc.toJS() ?? {});
    if (!parsed.success) {
      throw new OperationError(
        "VALIDATION_FAILED",
        "The config update does not match the schema",
        z.prettifyError(parsed.error),
      );
    }
    await writeFileAtomic(path.join(this.root, CONFIG_FILE), stringifyYaml(doc));
    this.teamConfig = parsed.data;
    this.teamConfigError = undefined;
    this.overlay();
    // verify の名前を足した・消した後の指摘に合わせる（次の rescan を待たない）
    this.issues = [
      ...this.issues.filter((i) => i.code !== VERIFY_NAME_UNKNOWN),
      ...this.verifyNameIssues(),
    ];
    return this.teamConfig;
  }

  /** 今の config と Workflow で、Workflow の verify が config にない名前を指している指摘。どちらかを読めないときは出さない（読めない指摘が先） */
  private verifyNameIssues(): Issue[] {
    return this.workflow && this.teamConfigError === undefined
      ? verifyNameIssuesOf(this.teamConfig, this.workflow.resolved.verify)
      : [];
  }

  /**
   * 場面の検証を決める材料（model/verify.ts の resolveScene に渡す）。config の verify はチーム専用なので、個人の上書きを
   * 重ねる前のチームの値を読む。config.yaml か workflow.yaml を読めなかったことも値で渡す
   */
  verifySettings(): VerifySettings {
    return {
      config:
        this.teamConfigError === undefined
          ? { kind: "read", verify: this.teamConfig.verify }
          : { kind: "unreadable", reason: this.teamConfigError },
      workflow: this.workflow
        ? { kind: "read", verify: this.workflow.resolved.verify }
        : {
            kind: "unreadable",
            reason:
              this.issues.find((i) => i.path === WORKFLOW_FILE && i.severity === "error")
                ?.message ?? "the definition has errors",
          },
    };
  }

  /**
   * 個人の config.yaml（deguboard-local/）の 1 項目（ドット区切り）を書き換える。葉を undefined にすると消し、上書きが残らなければファイルも消す。
   * Git 管理外なのでコミットも push もしない。上書きできる項目かどうかは呼び出し側（config.set）が確かめ、ここでは
   * この書き込みで無視される項目が増えないことだけを確かめる。返すのは重ねた値
   */
  async writeLocalConfig(key: string, leaf: unknown): Promise<Config> {
    if (!this.localConfigPath)
      throw new OperationError("VALIDATION_FAILED", "The location of personal settings is unknown");
    const { doc } = await readYamlFile(this.localConfigPath);
    const current = (doc.toJS() ?? {}) as Record<string, unknown>;
    // 書く前から無視されていた項目はそのまま残し、この書き込みで増える無視だけを拒む
    const before = new Set(overlayLocalConfig(this.teamConfig, current).ignored.map((i) => i.key));
    const [top, ...rest] = key.split(".") as [string, ...string[]];
    patchYamlDocument(doc, { [top]: nestedConfigValue(current[top], rest, leaf) });
    const raw = (doc.toJS() ?? {}) as Record<string, unknown>;
    const rejected = overlayLocalConfig(this.teamConfig, raw).ignored.filter(
      (i) => !before.has(i.key),
    );
    if (rejected.length > 0) {
      throw new OperationError(
        "VALIDATION_FAILED",
        "Items that cannot be set in personal settings",
        rejected.map((i) => `${i.key}: ${i.reason}`).join("\n"),
      );
    }
    if (Object.keys(raw).length === 0) {
      // 上書きが残らなければファイルを消す（空のファイルを残さない）
      await rm(this.localConfigPath, { force: true });
    } else await writeFileAtomic(this.localConfigPath, stringifyYaml(doc));
    this.localRaw = raw;
    this.overlay();
    return this.config;
  }

  /** チームの値に個人の上書きを重ね、config と localConfig を作り直す。無視した項目の警告は返す */
  private overlay(): Issue[] {
    const { config, local, ignored } = overlayLocalConfig(this.teamConfig, this.localRaw);
    this.config = config;
    this.localConfig = local;
    return ignored.map((i) => ({
      severity: "warning",
      code: "local_config_ignored",
      path: LOCAL_CONFIG_LABEL,
      message: `Ignored the personal setting ${i.key}`,
      detail: i.reason,
    }));
  }

  /**
   * workflow.yaml を書く（なければ作り、あれば置き換える）。読み込み時と同じ検証（WF-3）に通らなければ書かない。
   * 前の指摘は捨て、残った警告（未知の項目）を issues に入れる
   */
  async writeWorkflow(
    definition: Record<string, unknown>,
    comment?: string,
  ): Promise<WorkflowEntry> {
    const relPath = WORKFLOW_FILE;
    const result = validateWorkflow(definition, relPath);
    // config の verify にない名前を指す定義は書かない（名前を config に置いてから、Workflow で指す）
    if (result.workflow)
      result.issues.push(...verifyNameIssuesOf(this.teamConfig, result.workflow.verify));
    if (
      !result.workflow ||
      !result.definition ||
      result.issues.some((i) => i.severity === "error")
    ) {
      throw new OperationError(
        "VALIDATION_FAILED",
        "The Workflow definition has errors",
        result.issues
          .filter((i) => i.severity === "error")
          .map(formatIssue)
          .join("\n"),
      );
    }
    const doc = newYamlDocument(definition);
    if (comment) doc.commentBefore = ` ${comment}`;
    await writeFileAtomic(path.join(this.root, relPath), stringifyYaml(doc));
    const entry = {
      path: relPath,
      exists: true,
      definition: result.definition,
      resolved: result.workflow,
    };
    this.workflow = entry;
    // workflow.yaml ができたので、前の版の workflows/ が残る警告（readWorkflow）も捨てる
    this.issues = [
      ...this.issues.filter((i) => i.path !== relPath && i.path !== RETIRED_WORKFLOWS_DIR),
      ...result.issues,
    ];
    return entry;
  }

  /**
   * labels.yaml の項目を 1 回で書く（なければファイルを作る。項目が undefined なら消す）。ほかの項目とコメントはそのまま残す。
   * 何を書いてよいかの判定は呼び手（commands/label.ts と model/labels.ts）がする。ここで拒むのは、読めないファイルと、
   * 読めなかった項目（this.labels にないのにファイルにある名前）を黙って上書きすること。拒むときは何も書かない。
   * 書く項目がなければファイルに触らない
   */
  async writeLabels(
    entries: ReadonlyArray<readonly [name: string, entry: LabelEntry | undefined]>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const file = path.join(this.root, LABELS_FILE);
    const { doc, errors } = await readYamlFile(file);
    const raw: unknown = errors.length > 0 ? undefined : doc.toJS();
    if (errors.length > 0 || (raw != null && (typeof raw !== "object" || Array.isArray(raw))))
      throw new OperationError(
        "VALIDATION_FAILED",
        `${LABELS_FILE} cannot be read, so the vocabulary cannot be written`,
        errors.join("\n") || "The top level must be a mapping from label names to entries",
      );
    for (const [name] of entries)
      if (doc.has(name) && !this.labels.has(name))
        throw new OperationError(
          "VALIDATION_FAILED",
          `${LABELS_FILE} has an entry ${name} that cannot be read, so it is not overwritten`,
          "dg validate reports what is wrong with it. Fix or remove the entry in the file first",
        );
    patchYamlDocument(doc, Object.fromEntries(entries));
    await writeFileAtomic(file, stringifyYaml(doc));
    const labels = new Map(this.labels);
    for (const [name, entry] of entries) {
      if (entry === undefined) labels.delete(name);
      else labels.set(name, entry);
    }
    this.labels = labels;
  }

  // ---- 走査 ----

  // config.yaml の読み方は config-file.ts（ストアを開かずに読む remote-name.ts と同じ規則）
  private readConfigDocument() {
    return readYamlFile(path.join(this.root, CONFIG_FILE));
  }

  /**
   * チームの config.yaml と個人の config.yaml を読み、個人 > チーム > 既定 の順に重ねる。
   * 個人のファイルはたいてい無いので、無ければ読まない（読み直した数にも数えない）
   */
  private async readConfig(cached: CachedLoader): Promise<Issue[]> {
    const localPath = this.localConfigPath;
    const none = { raw: undefined, issues: [] as Issue[] };
    const loadLocal = async () =>
      localPath && (await this.stampOf(localPath))
        ? cached(localPath, () => loadLocalConfig(localPath))
        : none;
    const [team, local] = await Promise.all([
      cached(CONFIG_FILE, () => loadTeamConfig(path.join(this.root, CONFIG_FILE))),
      loadLocal(),
    ]);
    this.teamConfig = team.config;
    this.teamConfigError = team.issues.find((i) => i.severity === "error")?.message;
    this.localRaw = local.raw;
    return [...team.issues, ...local.issues, ...this.overlay()];
  }

  private async listFiles(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(path.join(this.root, dir), { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  private async readCollection<K extends EntityKind>(
    kind: K,
    target: Map<string, Doc<EntityOf<K>>>,
    cached: CachedLoader,
  ): Promise<Issue[]> {
    const c = collections[kind] as unknown as Collection<EntityOf<K>>;
    const issues: Issue[] = [];
    const files = await this.listFiles(c.dir);
    // 読みは並べて出す。索引と Issue はファイル名の順に積む
    const results = await Promise.all(
      files.map(async (file) => {
        const relPath = `${c.dir}/${file}`;
        const id = c.idOf(file);
        if (!id) return { file };
        const result = await cached(relPath, () =>
          readDoc(this.root, relPath, c.format, c.schema, id),
        );
        return { file, id, result };
      }),
    );
    target.clear();
    const unreadable = new Set<string>();
    for (const { file, id, result } of results) {
      if (!result) {
        issues.push({
          severity: "warning",
          code: "unexpected_file",
          path: `${c.dir}/${file}`,
          message: "The file name is not in the form of an ID",
        });
        continue;
      }
      if (result.ok) target.set(result.doc.id, result.doc);
      else {
        issues.push(result.issue);
        if (id) unreadable.add(id);
      }
    }
    this.unreadableIds.set(kind, unreadable);
    return issues;
  }

  private async readDeletedTickets(): Promise<Issue[]> {
    const files = await this.listFiles(DIRS.deletedTickets);
    this.deletedTicketNumbers.clear();
    for (const file of files) {
      const id = idFromFileName(file, "ticket");
      if (id) this.deletedTicketNumbers.add(idNumber(id));
    }
    return [];
  }

  /** workflow.yaml を読む。なければ Core の既定（どの項目も省いた形）にする */
  private async readWorkflow(cached: CachedLoader): Promise<Issue[]> {
    if (!(await this.stampOf(WORKFLOW_FILE))) {
      this.workflow = {
        path: WORKFLOW_FILE,
        exists: false,
        definition: {},
        resolved: DEFAULT_WORKFLOW,
      };
      // 前の版の workflows/<id>.yaml は読まないので、そこに書いた制約（by の制限など）は黙って既定に戻る。
      // 移していないカンバンで気づけるように警告する（workflow.yaml を置けば、残りは workflow set が消す）
      if ((await this.listFiles(RETIRED_WORKFLOWS_DIR)).length === 0) return [];
      return [
        {
          severity: "warning",
          code: "retired_workflows_dir",
          path: RETIRED_WORKFLOWS_DIR,
          message:
            "workflows/ is no longer read, and there is no workflow.yaml: the board runs on the default Workflow, without the limits written in workflows/. Move the values you use into one workflow.yaml with `dg workflow set` (it also removes workflows/)",
        },
      ];
    }
    const { entry, issues } = await cached(WORKFLOW_FILE, () => this.loadWorkflow());
    this.workflow = entry;
    return issues;
  }

  /** labels.yaml を読む。なければ語彙なし（たいてい無いので、無ければ読まず、読み直した数にも数えない） */
  private async readLabels(cached: CachedLoader): Promise<Issue[]> {
    if (!(await this.stampOf(LABELS_FILE))) {
      this.labels = new Map();
      return [];
    }
    const { entries, issues } = await cached(LABELS_FILE, () =>
      loadLabels(path.join(this.root, LABELS_FILE)),
    );
    this.labels = new Map(entries);
    return issues;
  }

  /** workflow.yaml を読んで検証する。誤りのある定義は entry を返さない */
  private async loadWorkflow(): Promise<{ entry?: WorkflowEntry; issues: Issue[] }> {
    const relPath = WORKFLOW_FILE;
    const failed = (code: string, message: string, detail: string) => ({
      issues: [{ severity: "error" as const, code, path: relPath, message, detail }],
    });
    let text: string;
    try {
      text = await readFile(path.join(this.root, relPath), "utf8");
    } catch (error) {
      return failed("read_error", "Cannot read the file", String(error));
    }
    const { doc, errors } = parseYamlDocument(text);
    if (errors.length > 0) return failed("yaml_error", "Cannot parse YAML", errors.join("\n"));
    const result = validateWorkflow(doc.toJS() ?? {}, relPath);
    const issues = result.issues;
    // 誤りのある定義は使わない（遷移と照合が止まる）。警告だけなら使う
    if (!result.workflow || !result.definition || issues.some((i) => i.severity === "error"))
      return { issues };
    return {
      issues,
      entry: {
        path: relPath,
        exists: true,
        definition: result.definition,
        resolved: result.workflow,
      },
    };
  }
}
