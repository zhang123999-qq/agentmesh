/**
 * Tiny argv parser for the standalone CLI.
 *
 * No dependency on `node:util#parseArgs` (it exists, but keeping the parser here
 * means the bundled output has exactly the same behaviour on every Node ≥ 22 and
 * the error text is ours to keep stable for the E2E test).
 *
 * Grammar: `<command> [<positional>...] [--flag value] [--flag=value] [--boolean]`
 * Repeated flags keep the last value; `--no-x` sets boolean false.
 */

export class CliUsageError extends Error {}

export interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  let command: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const equals = body.indexOf('=');
      if (equals >= 0) {
        const name = body.slice(0, equals);
        flags.set(name, body.slice(equals + 1));
        continue;
      }
      if (body.startsWith('no-') && body.length > 3) {
        flags.set(body.slice(3), false);
        continue;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(body, next);
        index += 1;
      } else {
        flags.set(body, true);
      }
      continue;
    }
    if (command === undefined) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

export function readFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (typeof value === 'string') return value;
  return undefined;
}

export function requireFlag(args: ParsedArgs, name: string, hint: string): string {
  const value = readFlag(args, name);
  if (value === undefined || value.trim() === '') {
    throw new CliUsageError(`missing --${name} (${hint})`);
  }
  return value;
}

export function readNumberFlag(args: ParsedArgs, name: string): number | undefined {
  const raw = readFlag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new CliUsageError(`--${name} must be a number, got "${raw}"`);
  return value;
}

/**
 * Boolean flags accept all the spellings a shell user is likely to try:
 * `--flag` (true), `--no-flag` (false), `--flag=false`, `--flag=0`, `--flag=off`.
 * The default applies only when the flag is absent entirely.
 */
export function readBooleanFlag(args: ParsedArgs, name: string, defaultValue: boolean): boolean {
  const raw = args.flags.get(name);
  if (raw === undefined) return defaultValue;
  if (typeof raw === 'boolean') return raw;
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
  return true;
}