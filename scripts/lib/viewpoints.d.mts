// test/scripts の型検査用。実装は viewpoints.mjs

export interface ViewpointFinding {
  /** test/viewpoints.yaml の行 */
  line: number;
  message: string;
}
export function isFrameTestFile(file: string): boolean;
/** 観点の ID と、フレームごとの観点・テストファイル */
export interface ViewpointFrames {
  viewpoints: readonly string[];
  frames: readonly { id: string; viewpoints: readonly string[]; tests: readonly string[] }[];
}
export function readFrames(text: string): ViewpointFrames;
export function checkViewpoints(input: {
  /** test/viewpoints.yaml の中身 */
  text: string;
  /** docs/requirements.md の中身 */
  requirementsText: string;
  /** リポジトリにあるテストファイル（ルートからのパス） */
  testFiles: readonly string[];
}): {
  findings: ViewpointFinding[];
  /** どのフレームにも属さないテストファイル */
  unassignedTests: string[];
  /** テストファイルのないフレームの数 */
  framesWithoutTests: number;
  /** どの観点にも当たらない要件の ID */
  unassignedRequirements: string[];
};
