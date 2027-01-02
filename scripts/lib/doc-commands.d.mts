// test/scripts の型検査用。実装は doc-commands.mjs

/** 照らすのに要る名前だけの、コマンドの木 */
export interface CommandSpec {
  /** オプションの名前（--json・-C）→ 値を取るか。上のコマンドのオプションも含む */
  options: ReadonlyMap<string, boolean>;
  /** 下位コマンドの名前（エイリアスを含む）→ その木 */
  subcommands: ReadonlyMap<string, CommandSpec>;
  takesArguments: boolean;
}
/** commandSpec が読む commander の Command の部分（scripts と test は commander に依存しない） */
export interface CommanderCommand {
  name(): string;
  aliases(): readonly string[];
  readonly commands: readonly CommanderCommand[];
  readonly registeredArguments: readonly unknown[];
  createHelp(): {
    visibleOptions(command: never): readonly {
      short?: string | undefined;
      long?: string | undefined;
      required: boolean;
      optional: boolean;
    }[];
  };
}
export const RETIRED_MARK: string;
export function commandSpec(command: CommanderCommand): CommandSpec;
export function checkDocCommands(
  text: string,
  root: CommandSpec,
): { examples: number; findings: { line: number; message: string }[] };
