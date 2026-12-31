// 集計（runs/<id>.json）のある実行中の記録（deguboard-local/runs/<id>.json）を消してよいかを決める（t1583）。
// git もファイルも読まない。事実は git/committed.ts が読む（HEAD と書き込みのロック）。集計があるか（ファイルか索引）は
// record.ts が先に見分け、集計のない記録（実行中の Run）はここに渡さない

/** 集計のある実行中の記録 1 つについての事実 */
export interface RunningFacts {
  /** 集計がデータのブランチの HEAD に入っているか。読めなかったときは false にする（消さない側） */
  committed: boolean;
  /**
   * ほかの dg が書き込みの途中か（書き込みのロックを生きた持ち主が持っている）。途中の書き込みは、push が拒否されるか届かないとき、
   * 自分のコミットを捨てて変更からやり直す（git/write.ts の CAS）ので、HEAD に入った集計もまだ消えうる。
   * 書き込みのロックを自分が持つ呼び出し側（closeRun）は false を渡す（ほかの書き込みは途中にない）
   */
  writing: boolean;
}

/**
 * 集計のある実行中の記録の扱い：
 *   - closing：集計をコミットし終えていない（コミットの前か、コミットを捨てうる書き込みの途中）。閉じた Run として扱い
 *     （実行中の一覧に出さない。集計は索引が読む）、記録は消さない。閉じる処理が例外で終わって集計が消えても、記録から閉じ直せる
 *   - leftover：集計をコミットし終えた後に残った記録（消す前に止まった finish の残り）。消す
 */
export type RunningFate = "closing" | "leftover";

export function judgeRunning(facts: RunningFacts): RunningFate {
  return facts.committed && !facts.writing ? "leftover" : "closing";
}
