import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { migrateCommand } from './commands/migrate.js';
import { schemaCommand } from './commands/schema.js';
import { validateCommand } from './commands/validate.js';
import { EXIT, printJson, processIO, type CliIO } from './io.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Commands planned for later phases, listed so agents reading `--help` know the roadmap. */
const PLANNED = ['render', 'inspect', 'export', 'batch', 'models', 'init'] as const;

function buildProgram(io: CliIO, setExit: (code: number) => void): Command {
  const program = new Command()
    .name('openretouch')
    .description(
      'Declarative, non-destructive photo editing for AI agents.\nEvery command prints one JSON document on stdout. Exit codes: 0 ok, 1 invalid input, 2 usage error.',
    )
    .version(pkg.version)
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout(s),
      writeErr: (s) => io.stderr(s),
    })
    .showSuggestionAfterError(true);

  program
    .command('validate')
    .description(
      'Validate edit/look files: schema, references, extends chain and referenced files.',
    )
    .argument('<files...>', 'edit or look JSON files')
    .option('--no-check-files', 'skip checking that source/LUT files exist')
    .option('--root <dir>', 'project root that referenced files must stay inside (default: cwd)')
    .option(
      '--allow-outside-root',
      'allow references outside the project root (trusted files only)',
    )
    .action(
      async (
        files: string[],
        opts: { checkFiles: boolean; root?: string; allowOutsideRoot?: boolean },
      ) => {
        setExit(await validateCommand(files, opts, io));
      },
    );

  program
    .command('schema')
    .description(
      'Print the edit-file JSON Schema, or just one op/mask/definition (e.g. `schema exposure`, `schema mask:radial`). Use --list to see every name.',
    )
    .argument('[name]', 'op, retouch op, mask type (mask:<type>) or definition name')
    .option('--list', 'list every op, retouch op, mask type, blend mode and export preset')
    .option('--out <file>', 'write the schema to a file instead of stdout')
    .action(async (name: string | undefined, opts: { out?: string; list?: boolean }) => {
      setExit(await schemaCommand(name, opts, io));
    });

  program
    .command('migrate')
    .description('Upgrade an edit/look file to the current schema version.')
    .argument('<file>', 'edit or look JSON file')
    .option('--write', 'write the upgraded file in place (default: print it)')
    .action(async (file: string, opts: { write?: boolean }) => {
      setExit(await migrateCommand(file, opts, io));
    });

  for (const name of PLANNED) {
    program
      .command(name, { hidden: false })
      .description('(not implemented yet: see README roadmap)')
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        printJson(io, {
          ok: false,
          error: {
            code: 'not_implemented',
            message: `"${name}" is not implemented yet`,
            hint: 'See the roadmap in README.md.',
          },
        });
        setExit(EXIT.usage);
      });
  }
  return program;
}

/** Run the CLI with the given arguments (without `node` and script path). Returns the exit code. */
export async function run(argv: string[], io: CliIO = processIO): Promise<number> {
  let code: number = EXIT.ok;
  const program = buildProgram(io, (c) => (code = c));
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    if (e instanceof CommanderError) {
      if (
        e.code === 'commander.helpDisplayed' ||
        e.code === 'commander.version' ||
        e.exitCode === 0
      ) {
        return EXIT.ok;
      }
      if (e.code === 'commander.help') return EXIT.ok;
      printJson(io, {
        ok: false,
        error: {
          code: 'usage',
          message: e.message.replace(/^error: /, ''),
          hint: 'Run `openretouch --help`.',
        },
      });
      return EXIT.usage;
    }
    printJson(io, {
      ok: false,
      error: { code: 'internal', message: e instanceof Error ? e.message : String(e) },
    });
    return EXIT.invalid;
  }
  return code;
}
