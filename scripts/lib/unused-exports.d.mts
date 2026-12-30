// test/scripts の型検査用。実装は unused-exports.mjs

export interface ExportException {
  /** リポジトリの根からのパス */
  file: string;
  name: string;
  /** 外から使う語が出てこないのに export を残す理由 */
  reason: string;
}
export interface UnusedExport {
  file: string;
  name: string;
  line: number;
  /** 宣言したファイルの中では使っているか（export を外すだけか、消すかの目安） */
  usedInFile: boolean;
}
export function isCodeFile(file: string): boolean;
export function findUnusedExports(
  files: ReadonlyMap<string, string>,
  exceptions: readonly ExportException[],
): { checked: number; findings: UnusedExport[]; staleExceptions: ExportException[] };
