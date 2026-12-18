export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const processIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/** Every command prints exactly one JSON document on stdout, so agents can always parse it. */
export function printJson(io: CliIO, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

export const EXIT = {
  ok: 0,
  /** The input was understood but is invalid (e.g. a broken edit file). */
  invalid: 1,
  /** Bad command-line usage. */
  usage: 2,
} as const;
