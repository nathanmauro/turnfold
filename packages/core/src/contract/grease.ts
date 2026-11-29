import { chooseMember } from './read.js';
import {
  type ContractSchema,
  type SchemaNode,
  defName,
  jsonTypeOf,
  resolveNode,
} from './validate.js';

/**
 * Grease: a server that already behaves like next year's server. Every object the schema
 * describes gains one property the schema does not have, at a position that changes from
 * line to line. A client that reads responses the way the contract says to cannot tell the
 * difference; one that closes its objects, or matches a line by its first bytes, fails on
 * the first response instead of on the day the contract grows.
 *
 * One more thing is added, where it is not a lie: a list of actions gains an action that
 * cannot be taken, whose id and effect kind are grease. An action is an offer, so one more
 * that nobody can accept says nothing false, and it is what a client that reads a list by
 * position, or switches on an effect kind without a default, will trip on. Everywhere else
 * an invented enum value or union member would be a lie about what happened, and the golden
 * vectors cover those.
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

/** The definition whose lists gain a greased member. */
const ACTION_DEF = 'ActionDescriptor';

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

      if (!items) {
        return value;
      }

      const greased = value.map((item) => this.walk(items, item));
      const extra = defName(items['$ref']) === ACTION_DEF ? this.action(items, value) : null;

      if (extra !== null) {
        greased.splice(this.below(greased.length + 1), 0, extra);
      }

      return greased;
    }

    if (!isObject(value)) {
      return value;
    }

    const greased = this.object(node, value);

    return node['x-agentic-verbatim'] === true && this.reseal ? this.reseal(greased) : greased;
  }

  /**
   * An action to add to `actions`: about the same subject as the first of them, never
   * available, with an id and an effect kind no contract will ever define. An empty list is
   * left empty, since there is no subject to borrow.
   */
  private action(items: SchemaNode, actions: readonly unknown[]): unknown {
    const first = actions.find(isObject);

    if (first === undefined) {
      return null;
    }

    const invented = {
      id: this.name(),
      label: 'grease',
      subject: first['subject'],
      availability: { ok: false, reason: 'unsupported' },
      effect: { kind: this.name() },
      safety: {
        readOnly: true,
        destructive: false,
        idempotent: true,
        requiresConfirmation: false,
        sideEffect: 'none',
      },
    };

    return this.walk(items, invented);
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

function isGreaseName(key: unknown): boolean {
  return typeof key === 'string' && key.startsWith(GREASE_PREFIX);
}

/** An action a greased server added: its id and its effect kind are both grease. */
export function isGreaseAction(value: unknown): boolean {
  if (!isObject(value) || !isGreaseName(value['id'])) {
    return false;
  }

  const effect = value['effect'];

  return isObject(effect) && isGreaseName(effect['kind']);
}

/**
 * `value` without the actions a greased server added, and with everything else as it came.
 * A list is then in the positions the server meant, which is what a pointer into a recorded
 * conversation needs. Greased properties stay: a ref goes back with its grease.
 */
export function dropGreaseActions(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((entry) => !isGreaseAction(entry)).map(dropGreaseActions);
  }

  if (!isObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, dropGreaseActions(entry)])
  );
}

/**
 * Removes every greased property and every greased action, wherever it is. For telling what
 * a server really said.
 */
export function stripGrease(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((entry) => !isGreaseAction(entry)).map(stripGrease);
  }

  if (!isObject(value)) {
    return value;
  }

  const kept = Object.entries(value).filter(([key]) => !isGreaseName(key));

  return Object.fromEntries(kept.map(([key, entry]) => [key, stripGrease(entry)]));
}
