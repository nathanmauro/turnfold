import {
  CONTRACT_DIGEST,
  CONTRACT_REVISION,
  CONTRACT_SCHEMA_TEXT,
} from '@nathanmauro/agentic-sdk-core/contract';
import type { CliIo } from './cli.js';

/**
 * `ae schema`: the published contract, from the binary that speaks it. A caller in any
 * language pins the digest it was written against and compares it with `hello.contract`.
 */

export const SCHEMA_USAGE = [
  '  ae schema              print the JSON Schema for agentic/1, byte for byte',
  '  ae schema --digest     print its sha256, as hello reports it',
  '  ae schema --revision   print its revision (from 1 on, a revision only adds to the last)',
];

export function runSchemaCli(argv: readonly string[], io: CliIo): number {
  const [flag, ...rest] = argv;

  if (rest.length > 0) {
    io.stderr(`Usage:\n${SCHEMA_USAGE.join('\n')}\n`);

    return 2;
  }

  switch (flag) {
    case undefined:
      io.stdout(CONTRACT_SCHEMA_TEXT);

      return 0;

    case '--digest':
      io.stdout(`${CONTRACT_DIGEST}\n`);

      return 0;

    case '--revision':
      io.stdout(`${CONTRACT_REVISION}\n`);

      return 0;

    case '--help':
    case '-h':
      io.stdout(`Usage:\n${SCHEMA_USAGE.join('\n')}\n`);

      return 0;

    default:
      io.stderr(`Unknown option: ${flag}\nUsage:\n${SCHEMA_USAGE.join('\n')}\n`);

      return 2;
  }
}
