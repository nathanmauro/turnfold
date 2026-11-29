import {
  type ContractSchema,
  type SchemaNode,
  discriminatorConst,
  isUnpromised,
  jsonTypeOf,
  resolveNode,
} from './validate.js';

/**
 * The tolerant reader: what "responses are open" means, as a function. It turns a response
 * from any server that speaks the contract, including one newer than this build, into a
 * value this build fully understands:
 *
 * - a property the schema does not name is dropped;
 * - an unknown value of an open enum becomes the fallback the schema names for it
 *   (`x-agentic-unknown`), or stays as it is when the schema says to carry it opaquely;
 * - a union member with an unknown discriminator is cut down to its discriminator: the
 *   reader knows what it is called and nothing more, so it cannot act on it;
 * - so is a member this schema knows and does not promise (experimental or unstable): what
 *   is inside one may have changed by the time a newer server sends it. An unpromised value
 *   that is not a union member (`Diagnostics`) has nothing to be cut down to: it comes out
 *   whole, to show and never to act on;
 * - a value marked `x-agentic-verbatim` (an `ActionRef`) is none of the reader's business:
 *   it comes out exactly as it went in, because it is sent back, and a ref with the parts a
 *   newer server added taken off is a different request that an older rule would accept.
 *
 * What comes out of a conforming response passes the strict validator, except where a cut
 * down union member or a verbatim value stands. Reading is not validating: check the line
 * first.
 *
 * A client still shows what a ref is about, and for that it reads a copy of one like
 * anything else (`forDisplay`). The copy is for looking at. The one that goes back is the
 * one that came.
 */

export interface ReadOptions {
  /**
   * Read inside verbatim values too. What comes out is a copy to show or compare, never the
   * value to send back.
   */
  readonly forDisplay?: boolean;
}

interface Reading {
  readonly schema: ContractSchema;
  readonly forDisplay: boolean;
}

type Nodes = Readonly<Record<string, SchemaNode>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return jsonTypeOf(value) === 'object';
}

/** How a union sees `value`: the member that takes it, or why none does. */
export type MemberChoice =
  | { readonly kind: 'member'; readonly member: SchemaNode }
  | { readonly kind: 'unknown'; readonly discriminator: string; readonly tag: string | boolean }
  | { readonly kind: 'none' };

/** Picks the member of a `oneOf` the way the validator does: by discriminator, else by type. */
export function chooseMember(
  schema: ContractSchema,
  union: SchemaNode,
  value: unknown
): MemberChoice {
  const members = union['oneOf'] as readonly SchemaNode[];
  const discriminator = union['x-agentic-discriminator'];

  if (typeof discriminator !== 'string') {
    const actual = jsonTypeOf(value);

    const byType = members.find((candidate) => {
      const type = resolveNode(schema, candidate)['type'];

      return type === actual || (type === 'number' && actual === 'integer');
    });

    return byType ? { kind: 'member', member: byType } : { kind: 'none' };
  }

  if (!isObject(value)) {
    return { kind: 'none' };
  }

  const tag = value[discriminator];

  if (typeof tag !== 'string' && typeof tag !== 'boolean') {
    return { kind: 'none' };
  }

  const member = members.find(
    (candidate) => discriminatorConst(schema, candidate, discriminator) === tag
  );

  return member ? { kind: 'member', member } : { kind: 'unknown', discriminator, tag };
}

function readNode(reading: Reading, at: SchemaNode, value: unknown): unknown {
  const node = resolveNode(reading.schema, at);

  if (node['x-agentic-verbatim'] === true && !reading.forDisplay) {
    return value;
  }

  if (Array.isArray(node['oneOf'])) {
    const choice = chooseMember(reading.schema, node, value);

    if (choice.kind === 'unknown') {
      return { [choice.discriminator]: choice.tag };
    }

    if (choice.kind === 'none') {
      return value;
    }

    const discriminator = node['x-agentic-discriminator'];
    const unpromised = isUnpromised(resolveNode(reading.schema, choice.member));

    // Known by name, promised nothing about: read like a member this build cannot name.
    if (unpromised && typeof discriminator === 'string' && isObject(value)) {
      return { [discriminator]: value[discriminator] };
    }

    return readNode(reading, choice.member, value);
  }

  if (isUnpromised(node)) {
    return value;
  }

  if (typeof value === 'string') {
    const known = node['x-agentic-known'];
    const fallback = node['x-agentic-unknown'];
    const isUnknown = Array.isArray(known) && !known.includes(value);

    return isUnknown && typeof fallback === 'string' ? fallback : value;
  }

  if (Array.isArray(value)) {
    return readArray(reading, node, value);
  }

  if (isObject(value)) {
    return readObject(reading, node, value);
  }

  return value;
}

function readArray(reading: Reading, node: SchemaNode, value: unknown[]): unknown[] {
  const items = node['items'] as SchemaNode | undefined;

  return items ? value.map((item) => readNode(reading, items, item)) : value;
}

function readObject(
  reading: Reading,
  node: SchemaNode,
  value: Record<string, unknown>
): Record<string, unknown> {
  const properties = node['properties'] as Nodes | undefined;
  const additional = node['additionalProperties'];
  const entrySchema = jsonTypeOf(additional) === 'object' ? (additional as SchemaNode) : undefined;

  // An object that lists no properties and types no entries is "any object": all of it is data.
  if (!properties && !entrySchema) {
    return value;
  }

  const read: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(value)) {
    if (properties && Object.hasOwn(properties, key)) {
      read[key] = readNode(reading, properties[key], entry);
    } else if (entrySchema) {
      read[key] = readNode(reading, entrySchema, entry);
    }
  }

  return read;
}

/** Reads `value` as the definition named `def`, the way a client of the contract must. */
export function readContractValue(
  schema: ContractSchema,
  def: string,
  value: unknown,
  opts: ReadOptions = {}
): unknown {
  const reading: Reading = { schema, forDisplay: opts.forDisplay === true };

  return readNode(reading, { $ref: `#/$defs/${def}` }, value);
}
