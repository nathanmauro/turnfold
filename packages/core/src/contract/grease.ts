import { chooseMember } from './read.js';
import { type ContractSchema, type SchemaNode, jsonTypeOf, resolveNode } from './validate.js';

/**
 * Grease: a server that already behaves like next year's server. Every object the schema
 * describes gains one property the schema does not have, at a position that changes from
 * line to line. A client that reads responses the way the contract says to cannot tell the
 * difference; one that closes its objects, or matches a line by its first bytes, fails on
 * the first response instead of on the day the contract grows.
 *
 * Only properties are added. An open enum is never given an invented value and a union
 * never an invented member: those would be lies about what happened. The golden vectors
 * cover those two.
 *
 * A value that is sent back (`x-agentic-verbatim`, a ref) is greased like any other, and
 * then handed to `reseal`: the server seals it again over the grease, so a client that
 * returns it with the grease taken off is told so.
 */

export interface GreaseOptions {
  /** Called with each greased verbatim value. What it returns is what goes out. */
  readonly reseal?: (value: Record<string, unknown>) => unknown;
}

/** Every name grease adds starts with this. The contract never defines such a name. */
export const GREASE_PREFIX = 'x-grease-';

type Nodes = Readonly<Record<string, SchemaNode>>;

/** mulberry32: small, seedable, and the same sequence in every engine. */
function generator(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;

    let mixed = state;

    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return jsonTypeOf(value) === 'object';
}

class Greaser {
  private readonly random: () => number;

  constructor(
    private readonly schema: ContractSchema,
    seed: number,
    private readonly reseal: GreaseOptions['reseal']
  ) {
    this.random = generator(seed);
  }

  private below(limit: number): number {
    return Math.floor(this.random() * limit);
  }

  private name(): string {
    return `${GREASE_PREFIX}${this.below(0x10000).toString(16).padStart(4, '0')}`;
  }

  /** Something a careless reader would trip on: every JSON type turns up, nested ones too. */
  private filler(): unknown {
    const fillers: readonly unknown[] = [
      null,
      true,
      this.below(1000),
      'grease',
      [],
      [this.below(10), 'grease', { [this.name()]: null }],
      { [this.name()]: [true, { [this.name()]: 'grease' }] },
    ];

    return fillers[this.below(fillers.length)];
  }

  walk(at: SchemaNode, value: unknown): unknown {
    const node = resolveNode(this.schema, at);

    if (Array.isArray(node['oneOf'])) {
      const choice = chooseMember(this.schema, node, value);

      return choice.kind === 'member' ? this.walk(choice.member, value) : value;
    }

    if (Array.isArray(value)) {
      const items = node['items'] as SchemaNode | undefined;

      return items ? value.map((item) => this.walk(items, item)) : value;
    }

    if (!isObject(value)) {
      return value;
    }

    const greased = this.object(node, value);

    return node['x-agentic-verbatim'] === true && this.reseal ? this.reseal(greased) : greased;
  }

  private object(node: SchemaNode, value: Record<string, unknown>): Record<string, unknown> {
    const properties = node['properties'] as Nodes | undefined;
    const additional = node['additionalProperties'];
    const entrySchema =
      jsonTypeOf(additional) === 'object' ? (additional as SchemaNode) : undefined;

    const entries = Object.entries(value).map(([key, entry]): [string, unknown] => {
      if (properties && Object.hasOwn(properties, key)) {
        return [key, this.walk(properties[key], entry)];
      }

      return [key, entrySchema ? this.walk(entrySchema, entry) : entry];
    });

    // In a map every key is data, and in "any object" the contract promises nothing: an
    // added key there would be a made-up counter or a made-up fact, not an unknown property.
    if (properties && !entrySchema && additional !== false) {
      entries.splice(this.below(entries.length + 1), 0, [this.name(), this.filler()]);
    }

    return Object.fromEntries(entries);
  }
}

/** Adds grease to values of a definition. One seed gives one sequence of additions. */
export type Grease = (def: string, value: unknown) => unknown;

export function createGrease(
  schema: ContractSchema,
  seed: number,
  opts: GreaseOptions = {}
): Grease {
  const greaser = new Greaser(schema, seed, opts.reseal);

  return (def, value) => greaser.walk({ $ref: `#/$defs/${def}` }, value);
}

function isGreaseName(key: string): boolean {
  return key.startsWith(GREASE_PREFIX);
}

/** Removes every greased property, wherever it is. For telling what a server really said. */
export function stripGrease(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripGrease);
  }

  if (!isObject(value)) {
    return value;
  }

  const kept = Object.entries(value).filter(([key]) => !isGreaseName(key));

  return Object.fromEntries(kept.map(([key, entry]) => [key, stripGrease(entry)]));
}
