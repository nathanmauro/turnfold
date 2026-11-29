import { GREASE_PREFIX } from './grease.js';
import {
  type ContractIssue,
  type ContractSchema,
  type SchemaNode,
  defName,
  discriminatorConst,
  resolveNode,
} from './validate.js';

/**
 * Holds the schema file to its keyword profile. The profile is the promise that makes the
 * file usable outside TypeScript: nothing in it needs more than a few dozen lines to check
 * in any language, and every union says which property tells its members apart.
 */

const TOP_LEVEL = new Set(['$schema', '$id', 'title', 'description', 'x-agentic', '$defs']);

const KEYWORDS = new Set([
  '$ref',
  'additionalProperties',
  'const',
  'description',
  'enum',
  'items',
  'maxLength',
  'maximum',
  'minLength',
  'minimum',
  'oneOf',
  'pattern',
  'properties',
  'required',
  'type',
  'x-agentic-brand',
  'x-agentic-closed',
  'x-agentic-discriminator',
  'x-agentic-known',
  'x-agentic-stability',
  'x-agentic-unknown',
  'x-agentic-verbatim',
]);

const TYPES = new Set(['null', 'boolean', 'integer', 'number', 'string', 'array', 'object']);
const STABILITY = new Set(['stable', 'experimental', 'unstable']);
const MAX_SAFE = 9007199254740991;

// A definition, as opposed to anything inside one.
const DEFINITION_PATH = /^\/\$defs\/[^/]+$/;

// Constructs that do not mean the same thing in ECMAScript, Python `re`, Java and RE2.
const PATTERN_HAZARDS = /\(\?|\\[dDwWsSbBpPkuUx0-9]/;

type Nodes = Readonly<Record<string, SchemaNode>>;

function isNode(value: unknown): value is SchemaNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGreaseValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(GREASE_PREFIX);
}

function isScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

/** The single type a node allows besides `null`, or null when it does not name one. */
function baseType(node: SchemaNode): string | null {
  const type = node['type'];

  if (typeof type === 'string') {
    return type;
  }

  return Array.isArray(type) && typeof type[0] === 'string' ? type[0] : null;
}

function isNullable(node: SchemaNode): boolean {
  const type = node['type'];

  return Array.isArray(type) && type.includes('null');
}

class Linter {
  readonly issues: ContractIssue[] = [];
  readonly reached = new Set<string>();

  constructor(readonly schema: ContractSchema) {}

  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }

  /** Marks `name` and everything it refers to as reachable from a published root. */
  reach(name: string): void {
    if (this.reached.has(name)) {
      return;
    }

    const node = this.schema.$defs[name];

    if (!node) {
      return;
    }

    this.reached.add(name);
    this.reachIn(node);
  }

  private reachIn(value: unknown): void {
    if (Array.isArray(value)) {
      for (const entry of value) {
        this.reachIn(entry);
      }

      return;
    }

    if (!isNode(value)) {
      return;
    }

    const name = defName(value['$ref']);

    if (name !== null) {
      this.reach(name);
    }

    for (const entry of Object.values(value)) {
      this.reachIn(entry);
    }
  }

  node(node: unknown, path: string): void {
    if (!isNode(node)) {
      this.add(path, 'must be a schema object');

      return;
    }

    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key)) {
        this.add(`${path}/${key}`, 'is not a keyword of the profile');
      }
    }

    if ('$ref' in node) {
      this.ref(node, path);

      return;
    }

    if ('oneOf' in node) {
      this.union(node, path);

      return;
    }

    this.type(node, path);
    this.scalars(node, path);

    if ('items' in node) {
      this.node(node['items'], `${path}/items`);
    }

    if ('properties' in node || 'required' in node || 'additionalProperties' in node) {
      this.object(node, path);
    }
  }

  private ref(node: SchemaNode, path: string): void {
    const name = defName(node['$ref']);

    if (name === null || !this.schema.$defs[name]) {
      this.add(`${path}/$ref`, 'must name a definition in $defs');
    }

    for (const key of Object.keys(node)) {
      if (key !== '$ref' && key !== 'description') {
        this.add(`${path}/${key}`, 'a $ref carries nothing but a description');
      }
    }
  }

  private type(node: SchemaNode, path: string): void {
    const type = node['type'];

    if (type === undefined) {
      this.add(path, 'must say its type');

      return;
    }

    if (typeof type === 'string') {
      if (!TYPES.has(type)) {
        this.add(`${path}/type`, `${type} is not a JSON type`);
      }

      return;
    }

    const ok =
      Array.isArray(type) &&
      type.length === 2 &&
      type[1] === 'null' &&
      type[0] !== 'null' &&
      TYPES.has(String(type[0]));

    if (!ok) {
      this.add(`${path}/type`, 'must be one type, or [type, "null"]');
    }
  }

  private scalars(node: SchemaNode, path: string): void {
    const base = baseType(node);

    if ('const' in node && !isScalar(node['const'])) {
      this.add(`${path}/const`, 'must be a scalar');
    }

    if ('enum' in node) {
      const values = node['enum'];

      if (!Array.isArray(values) || values.length === 0 || !values.every(isScalar)) {
        this.add(`${path}/enum`, 'must be a non-empty list of scalars');
      }

      // A closed list is a promise never to add a value. It has to say why that is safe.
      if (typeof node['x-agentic-closed'] !== 'string') {
        this.add(`${path}/enum`, 'needs x-agentic-closed saying why the list can never grow');
      }
    }

    if (base === 'integer') {
      const { minimum, maximum } = node;

      const bounded =
        typeof minimum === 'number' &&
        typeof maximum === 'number' &&
        minimum >= -MAX_SAFE &&
        maximum <= MAX_SAFE;

      if (!bounded && !('const' in node)) {
        this.add(path, 'an integer states its minimum and maximum, within the safe range');
      }
    }

    if ('pattern' in node) {
      this.pattern(node['pattern'], `${path}/pattern`);
    }

    const known = node['x-agentic-known'];

    if (known !== undefined || 'x-agentic-unknown' in node) {
      const fallback = node['x-agentic-unknown'];

      const listed =
        Array.isArray(known) &&
        known.length > 0 &&
        known.every((entry) => typeof entry === 'string') &&
        new Set(known).size === known.length;

      if (!listed || base !== 'string') {
        this.add(`${path}/x-agentic-known`, 'must be a list of distinct strings on a string');
      } else if (!('x-agentic-unknown' in node)) {
        this.add(path, 'an open enum says what to read an unknown value as (x-agentic-unknown)');
      } else if (fallback !== null && !(known as unknown[]).includes(fallback)) {
        this.add(`${path}/x-agentic-unknown`, 'must be null or one of the known values');
      }
    }

    const stability = node['x-agentic-stability'];

    if (stability !== undefined && !STABILITY.has(String(stability))) {
      this.add(`${path}/x-agentic-stability`, 'must be stable, experimental or unstable');
    }

    // A mark on a property could never be dropped: the gate freezes it with the shape
    // around it, and compares the insides it was meant to excuse.
    if (stability !== undefined && !DEFINITION_PATH.test(path)) {
      this.add(`${path}/x-agentic-stability`, 'sits on a definition and nowhere else');
    }

    // Grease may invent a value as well as a name, so the contract can have neither.
    const values = [node['const'], ...(Array.isArray(known) ? known : [])];

    if (values.some(isGreaseValue)) {
      this.add(path, `no value in the contract starts with ${GREASE_PREFIX}: grease owns those`);
    }

    // Only a whole object can be handed back untouched, and "not verbatim" is said by silence.
    if (
      'x-agentic-verbatim' in node &&
      (node['x-agentic-verbatim'] !== true || baseType(node) !== 'object')
    ) {
      this.add(`${path}/x-agentic-verbatim`, 'must be true, on an object');
    }
  }

  private pattern(pattern: unknown, path: string): void {
    if (typeof pattern !== 'string' || !pattern.startsWith('^') || !pattern.endsWith('$')) {
      this.add(path, 'must be anchored with ^ and $');

      return;
    }

    if (PATTERN_HAZARDS.test(pattern)) {
      this.add(path, 'uses a construct that differs between regex engines');
    }

    try {
      new RegExp(pattern);
    } catch {
      this.add(path, 'does not compile');
    }
  }

  private object(node: SchemaNode, path: string): void {
    if (baseType(node) !== 'object') {
      this.add(path, 'properties, required and additionalProperties belong on an object');
    }

    const properties = (node['properties'] ?? {}) as Nodes;
    const required = node['required'] ?? [];

    if (!isNode(properties)) {
      this.add(`${path}/properties`, 'must be an object');

      return;
    }

    if (!Array.isArray(required) || !required.every((name) => Object.hasOwn(properties, name))) {
      this.add(`${path}/required`, 'must list names that are in properties');

      return;
    }

    for (const [name, property] of Object.entries(properties)) {
      const at = `${path}/properties/${name}`;

      if (name.startsWith(GREASE_PREFIX)) {
        this.add(at, `no name in the contract starts with ${GREASE_PREFIX}: grease owns those`);
      }

      this.node(property, at);

      // "Absent" and "null" are one idea in most languages. A property gets one of them.
      if (isNode(property) && isNullable(property) && !required.includes(name)) {
        this.add(at, 'is both optional and nullable; pick one way to say "none"');
      }
    }

    const additional = node['additionalProperties'];

    if (additional !== undefined && additional !== false) {
      this.node(additional, `${path}/additionalProperties`);
    }
  }

  private union(node: SchemaNode, path: string): void {
    const members = node['oneOf'];
    const discriminator = node['x-agentic-discriminator'];

    const carried = ['oneOf', 'description', 'x-agentic-discriminator', 'x-agentic-closed'];

    for (const key of Object.keys(node)) {
      if (!carried.includes(key)) {
        this.add(`${path}/${key}`, 'a union carries only its members and its discriminator');
      }
    }

    // A union chosen by JSON type is closed already: there is no way to mark a new member.
    if ('x-agentic-closed' in node) {
      const says = node['x-agentic-closed'];

      if (typeof says !== 'string' || says === '' || typeof discriminator !== 'string') {
        this.add(
          `${path}/x-agentic-closed`,
          'says why a union with a discriminator can never gain a member'
        );
      }
    }

    if (!Array.isArray(members) || members.length < 2 || !members.every(isNode)) {
      this.add(`${path}/oneOf`, 'must list at least two members');

      return;
    }

    members.forEach((member, index) => this.node(member, `${path}/oneOf/${index}`));

    const resolved = members.map((member) => this.resolved(member));

    if (resolved.some((member) => member === null)) {
      return;
    }

    if (discriminator === undefined) {
      const types = resolved.map((member) => (member as SchemaNode)['type']);
      const named = types.every((type) => typeof type === 'string');

      // With no discriminator, the JSON type of a value has to pick exactly one member.
      if (!named || new Set(types).size !== types.length) {
        this.add(path, 'a union of objects names its discriminator (x-agentic-discriminator)');
      }

      return;
    }

    if (typeof discriminator !== 'string') {
      this.add(`${path}/x-agentic-discriminator`, 'must be a property name');

      return;
    }

    const tags = new Set<unknown>();

    members.forEach((member, index) => {
      const target = resolved[index] as SchemaNode;
      const tag = discriminatorConst(this.schema, member, discriminator);
      const required = (target['required'] ?? []) as readonly unknown[];
      const at = `${path}/oneOf/${index}`;

      if (typeof tag !== 'string' && typeof tag !== 'boolean') {
        this.add(at, `must pin "${discriminator}" with a string or boolean const`);
      } else if (tags.has(tag)) {
        this.add(at, `repeats the "${discriminator}" value ${JSON.stringify(tag)}`);
      } else if (!required.includes(discriminator)) {
        this.add(at, `must require "${discriminator}"`);
      }

      tags.add(tag);
    });
  }

  private resolved(member: SchemaNode): SchemaNode | null {
    try {
      return resolveNode(this.schema, member);
    } catch {
      // The bad $ref was already reported where it is written.
      return null;
    }
  }

  /** `x-agentic` names definitions by string. Each name has to exist. */
  tables(): void {
    const meta = this.schema['x-agentic'];

    if (!isNode(meta)) {
      this.add('/x-agentic', 'is required');

      return;
    }

    const named = (table: unknown, at: string, keys: readonly string[]): void => {
      if (!isNode(table)) {
        this.add(at, 'must be an object');

        return;
      }

      for (const [entry, value] of Object.entries(table)) {
        const names = isNode(value) ? keys.map((key) => value[key]) : [value];

        for (const name of names) {
          if (typeof name !== 'string' || !this.schema.$defs[name]) {
            this.add(`${at}/${entry}`, `names a definition that does not exist: ${String(name)}`);
          } else {
            this.reach(name);
          }
        }
      }
    };

    named(meta['methods'], '/x-agentic/methods', ['params', 'result']);
    named(meta['documents'], '/x-agentic/documents', []);
    named(meta['roots'], '/x-agentic/roots', []);

    this.requestUnion(meta['methods']);
    this.opsTable(meta['ops']);
  }

  /**
   * A row of the ops table is promised exactly when its op is: the freeze skips a row that
   * says it is experimental, so the row and the `Op` member must say the same.
   */
  private opsTable(ops: unknown): void {
    const union = this.schema.$defs['Op'];

    if (!union || !isNode(ops)) {
      return;
    }

    for (const member of (Array.isArray(union['oneOf']) ? union['oneOf'] : []) as SchemaNode[]) {
      const def = this.schema.$defs[defName(member['$ref']) ?? ''];
      const tag = (def?.['properties'] as Record<string, SchemaNode> | undefined)?.['op'];
      const op = String(tag?.['const']);
      const row = ops[op];

      if (!def || !isNode(row)) {
        this.add(`/x-agentic/ops/${op}`, 'every member of Op has a row');
      } else if (row['stability'] !== def['x-agentic-stability']) {
        this.add(`/x-agentic/ops/${op}/stability`, 'must say what the op definition says');
      }
    }
  }

  /** The `Request` union and the method table are two views of one list. */
  private requestUnion(methods: unknown): void {
    const request = this.schema.$defs['Request'];

    if (!request || !isNode(methods)) {
      this.add('/$defs/Request', 'is required, with x-agentic.methods');

      return;
    }

    const members = (Array.isArray(request['oneOf']) ? request['oneOf'] : []) as SchemaNode[];
    const seen = new Set<string>();

    for (const member of members) {
      const target = this.resolved(member);
      const properties = (target?.['properties'] ?? {}) as Nodes;
      const method = properties['method']?.['const'];
      const params = defName(properties['params']?.['$ref']);
      const row = typeof method === 'string' ? methods[method] : undefined;

      if (typeof method !== 'string' || !isNode(row)) {
        this.add('/$defs/Request', `has a member for a method the table lacks: ${String(method)}`);
      } else if (row['params'] !== params) {
        this.add('/$defs/Request', `disagrees with the table on the params of ${method}`);
      } else {
        seen.add(method);
      }
    }

    for (const method of Object.keys(methods)) {
      if (!seen.has(method)) {
        this.add('/$defs/Request', `has no member for the method ${method}`);
      }
    }
  }
}

/** Every way `schema` steps outside the profile. No issues means it is inside. */
export function lintContract(schema: ContractSchema): ContractIssue[] {
  const linter = new Linter(schema);

  for (const key of Object.keys(schema)) {
    if (!TOP_LEVEL.has(key)) {
      linter.add(`/${key}`, 'is not a top-level keyword of the profile');
    }
  }

  if (!isNode(schema.$defs)) {
    linter.add('/$defs', 'is required');

    return linter.issues;
  }

  for (const [name, node] of Object.entries(schema.$defs)) {
    linter.node(node, `/$defs/${name}`);

    if (isNode(node) && typeof node['description'] !== 'string') {
      linter.add(`/$defs/${name}`, 'needs a description');
    }
  }

  linter.tables();

  for (const name of Object.keys(schema.$defs)) {
    if (!linter.reached.has(name)) {
      linter.add(`/$defs/${name}`, 'is not reachable from any method, document or root');
    }
  }

  return linter.issues;
}
