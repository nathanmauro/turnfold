/**
 * A validator for the keyword profile `contract/agentic-1.schema.json` is written in. It is
 * small on purpose: the profile is what a Python, Java or shell caller has to implement to
 * check the same documents, so every keyword here is a keyword they need.
 *
 * Two modes:
 *
 * - tolerant (default): what a client runs on responses. Properties, enum values and union
 *   members it does not know pass, so a client survives a server that has gained some. Two
 *   kinds of value it checks for their JSON type and no further: one the schema marks
 *   verbatim, which goes back as it came, and one of a shape the schema does not promise
 *   (experimental or unstable), whose inside may be anything by the time a newer server
 *   sends it.
 * - strict: what the server runs on requests and the tests run on everything. Every object
 *   is closed and every open enum is held to its known values.
 */

export type SchemaNode = Readonly<Record<string, unknown>>;

export interface ContractSchema extends SchemaNode {
  readonly $defs: Readonly<Record<string, SchemaNode>>;
}

export interface ContractIssue {
  /** Where in the document, as a JSON Pointer. Empty for the document itself. */
  readonly path: string;
  readonly message: string;
}

export interface ValidateOptions {
  readonly strict?: boolean;
  /** Stop after this many issues. Default 16. */
  readonly maxIssues?: number;
  /** Told each `$defs` name and union member the value was checked against. */
  readonly onVisit?: (name: string) => void;
}

export const REF_PREFIX = '#/$defs/';

const DEFAULT_MAX_ISSUES = 16;

const patterns = new Map<string, RegExp>();

function patternFor(source: string): RegExp {
  let compiled = patterns.get(source);

  if (!compiled) {
    compiled = new RegExp(source);
    patterns.set(source, compiled);
  }

  return compiled;
}

/** The JSON type of `value`, with `integer` kept apart from `number`. */
export function jsonTypeOf(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return 'array';
  }

  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? 'integer' : 'number';
  }

  return typeof value;
}

const UNPROMISED = new Set(['experimental', 'unstable']);

/** Whether `node` is a shape whose contents the contract does not promise. */
export function isUnpromised(node: SchemaNode): boolean {
  return UNPROMISED.has(String(node['x-agentic-stability']));
}

function matchesType(wanted: string, actual: string): boolean {
  return wanted === actual || (wanted === 'number' && actual === 'integer');
}

/** JSON Schema counts string length in code points, not UTF-16 units. */
function codePoints(text: string): number {
  let count = 0;

  for (const _ of text) {
    count += 1;
  }

  return count;
}

function pointer(path: string, key: string | number): string {
  return `${path}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

export function defName(ref: unknown): string | null {
  return typeof ref === 'string' && ref.startsWith(REF_PREFIX)
    ? ref.slice(REF_PREFIX.length)
    : null;
}

/** Follows `$ref` until it reaches a node that says something itself. */
export function resolveNode(schema: ContractSchema, node: SchemaNode): SchemaNode {
  let current = node;

  for (let hops = 0; hops < 32; hops++) {
    const name = defName(current['$ref']);

    if (name === null) {
      return current;
    }

    const target = schema.$defs[name];

    if (!target) {
      throw new Error(`Unknown $ref: ${String(current['$ref'])}`);
    }

    current = target;
  }

  throw new Error('A $ref chain is too long to be anything but a cycle');
}

/** The value a union member pins its discriminator to, or undefined when it pins none. */
export function discriminatorConst(
  schema: ContractSchema,
  member: SchemaNode,
  discriminator: string
): unknown {
  const properties = resolveNode(schema, member)['properties'] as
    Readonly<Record<string, SchemaNode>> | undefined;

  return properties?.[discriminator]?.['const'];
}

class Run {
  readonly issues: ContractIssue[] = [];

  constructor(
    readonly schema: ContractSchema,
    readonly strict: boolean,
    readonly maxIssues: number,
    readonly onVisit: ((name: string) => void) | undefined
  ) {}

  get full(): boolean {
    return this.issues.length >= this.maxIssues;
  }

  add(path: string, message: string): void {
    if (!this.full) {
      this.issues.push({ path, message });
    }
  }

  check(node: SchemaNode, value: unknown, path: string): void {
    if (this.full) {
      return;
    }

    const name = defName(node['$ref']);

    if (name !== null) {
      const target = this.schema.$defs[name];

      if (!target) {
        this.add(path, `the schema refers to a definition it does not have: ${name}`);

        return;
      }

      this.onVisit?.(name);
      this.check(target, value, path);

      return;
    }

    if (Array.isArray(node['oneOf'])) {
      this.checkUnion(node, node['oneOf'] as SchemaNode[], value, path);

      return;
    }

    const actual = jsonTypeOf(value);
    const wanted = node['type'];

    if (wanted !== undefined) {
      const allowed = Array.isArray(wanted) ? (wanted as string[]) : [wanted as string];

      if (!allowed.some((type) => matchesType(type, actual))) {
        this.add(path, `must be ${allowed.join(' or ')}, not ${actual}`);

        return;
      }
    }

    // A client looks no further into a value it sends back or one it was promised nothing
    // about. A union has already matched an unpromised member by its discriminator.
    if (!this.strict && (node['x-agentic-verbatim'] === true || isUnpromised(node))) {
      return;
    }

    if ('const' in node && value !== node['const']) {
      this.add(path, `must be ${JSON.stringify(node['const'])}`);
    }

    if (Array.isArray(node['enum']) && !node['enum'].includes(value)) {
      this.add(
        path,
        `must be one of ${node['enum'].map((entry) => JSON.stringify(entry)).join(', ')}`
      );
    }

    if (typeof value === 'string') {
      this.checkString(node, value, path);
    } else if (typeof value === 'number') {
      this.checkNumber(node, value, path);
    } else if (Array.isArray(value)) {
      this.checkArray(node, value, path);
    } else if (actual === 'object') {
      this.checkObject(node, value as Record<string, unknown>, path);
    }
  }

  private checkUnion(node: SchemaNode, members: SchemaNode[], value: unknown, path: string): void {
    const discriminator = node['x-agentic-discriminator'];
    const actual = jsonTypeOf(value);

    // Without a discriminator the members differ by JSON type, so the type picks one.
    if (typeof discriminator !== 'string') {
      const member = members.find((candidate) => {
        const type = resolveNode(this.schema, candidate)['type'];

        return typeof type === 'string' && matchesType(type, actual);
      });

      if (member) {
        this.check(member, value, path);
      } else {
        this.add(path, `no member of the union takes ${actual}`);
      }

      return;
    }

    if (actual !== 'object') {
      this.add(path, `must be object, not ${actual}`);

      return;
    }

    const tag = (value as Record<string, unknown>)[discriminator];

    if (typeof tag !== 'string' && typeof tag !== 'boolean') {
      this.add(pointer(path, discriminator), 'must be present: it says which member this is');

      return;
    }

    const member = members.find(
      (candidate) => discriminatorConst(this.schema, candidate, discriminator) === tag
    );

    // An open union may have gained a member since this schema: a client lets it pass.
    const closed = this.strict || typeof node['x-agentic-closed'] === 'string';

    if (member) {
      this.check(member, value, path);
    } else if (closed) {
      this.add(pointer(path, discriminator), `${JSON.stringify(tag)} is not a known member`);
    }
  }

  private checkString(node: SchemaNode, value: string, path: string): void {
    const min = node['minLength'];
    const max = node['maxLength'];

    if (typeof min === 'number' || typeof max === 'number') {
      const length = codePoints(value);

      if (typeof min === 'number' && length < min) {
        this.add(path, `must be at least ${min} characters`);
      }

      if (typeof max === 'number' && length > max) {
        this.add(path, `must be at most ${max} characters`);
      }
    }

    const pattern = node['pattern'];

    if (typeof pattern === 'string' && !patternFor(pattern).test(value)) {
      this.add(path, `must match ${pattern}`);
    }

    const known = node['x-agentic-known'];

    if (this.strict && Array.isArray(known) && !known.includes(value)) {
      this.add(path, `${JSON.stringify(value)} is not a known value`);
    }
  }

  private checkNumber(node: SchemaNode, value: number, path: string): void {
    const min = node['minimum'];
    const max = node['maximum'];

    if (typeof min === 'number' && value < min) {
      this.add(path, `must be at least ${min}`);
    }

    if (typeof max === 'number' && value > max) {
      this.add(path, `must be at most ${max}`);
    }
  }

  private checkArray(node: SchemaNode, value: unknown[], path: string): void {
    const items = node['items'] as SchemaNode | undefined;

    if (!items) {
      return;
    }

    for (let index = 0; index < value.length && !this.full; index++) {
      this.check(items, value[index], pointer(path, index));
    }
  }

  private checkObject(node: SchemaNode, value: Record<string, unknown>, path: string): void {
    const properties = (node['properties'] ?? {}) as Readonly<Record<string, SchemaNode>>;
    const required = (node['required'] ?? []) as readonly string[];
    const additional = node['additionalProperties'];

    // An object that lists no properties at all is "any object", not "the empty object".
    const closed = additional === false || (this.strict && 'properties' in node);

    for (const key of required) {
      if (!Object.hasOwn(value, key)) {
        this.add(pointer(path, key), 'is required');
      }
    }

    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        this.check(properties[key], entry, pointer(path, key));
      } else if (typeof additional === 'object' && additional !== null) {
        this.check(additional as SchemaNode, entry, pointer(path, key));
      } else if (closed) {
        this.add(pointer(path, key), 'is not a property this contract has');
      }
    }
  }
}

/** Checks `value` against the definition named `def`. No issues means it conforms. */
export function validateContract(
  schema: ContractSchema,
  def: string,
  value: unknown,
  opts: ValidateOptions = {}
): ContractIssue[] {
  const run = new Run(
    schema,
    opts.strict === true,
    opts.maxIssues ?? DEFAULT_MAX_ISSUES,
    opts.onVisit
  );

  run.check({ $ref: `${REF_PREFIX}${def}` }, value, '');

  return run.issues;
}

/** One line per issue, for an error message or a test failure. */
export function formatIssues(issues: readonly ContractIssue[]): string {
  return issues.map((issue) => `${issue.path || '(document)'} ${issue.message}`).join('; ');
}
