import {
  type ContractIssue,
  type ContractSchema,
  type SchemaNode,
  defName,
  jsonTypeOf,
} from './validate.js';

/**
 * The compatibility gate: is `current` something every client and server written against
 * `frozen` can still talk to? Once a revision is frozen the file changes only by addition,
 * and this says what an addition is.
 *
 * Allowed: a new definition; a new optional property; a new value of an open enum; a new
 * member of an open union; a new method, document or op; a new rule. The list is the whole
 * of it: a node is compared key by key, and a key this file has no rule for must say
 * exactly what it said, in both directions. A keyword nobody thought of when the gate was
 * written (`minItems`, `format`, `allOf`) is therefore a change, not a blind spot.
 *
 * A description is one of those keys. It is where the contract says what a value means, in
 * what order things come and how they are counted, and nothing else could tell "oldest
 * first" from "newest first". What only explains belongs in the kit's README.
 *
 * Not allowed: removing or renaming anything; changing a type, a const, a closed enum, a
 * closed union, a bound, a length, a pattern, a discriminator or an unknown-value reading;
 * making a property required or no longer required; opening or closing an object; changing
 * the file without raising its revision.
 *
 * Constraints are frozen in both directions on purpose. Loosening one breaks the reader
 * that validates (a newer peer sends what the older one rejects); tightening one breaks the
 * writer. Which side reads depends on whether the shape is in a request or a response, and
 * a rule that needs no such bookkeeping is one nobody gets wrong.
 *
 * A definition marked experimental or unstable in `frozen` was never promised, so its inside
 * is not compared. It still may not vanish, and a promised shape may not become unpromised.
 * What a reader checks of one is promised all the same (the profile says a reader checks
 * its JSON type and, in a union, its discriminator): it keeps its type, and where it is a
 * member of a promised union it keeps the discriminator value it had, or it would start
 * matching as one of its stable siblings. A row of the ops table whose op is unpromised
 * stays in the table and may say anything.
 *
 * Key order is not content. Two nodes that differ only in it are the same here, though the
 * file is not: one revision is one file, byte for byte, and `sameRevisionIssues` holds a
 * schema to that.
 *
 * One addition needs more than the shape to judge. No later revision may add to a ref a
 * property that changes what the ref asks for (rule 10), since a client that drops what it
 * does not know would then send another request. A new property anywhere under `ActionRef`,
 * an `Op*` or a `Target*` definition is therefore a break until a review has said it is a
 * display field and put its pointer in `REVIEWED_REF_ADDITIONS`.
 */

/**
 * Properties added to a ref's shapes after they were frozen, each a JSON Pointer such as
 * `/$defs/OpInfraApply/properties/note`, that a review found change nothing about what a ref
 * asks for. Empty: nothing has been added.
 */
export const REVIEWED_REF_ADDITIONS: ReadonlySet<string> = new Set<string>();

export interface CompatOptions {
  /** In place of `REVIEWED_REF_ADDITIONS`, for a test. */
  readonly refAdditions?: ReadonlySet<string>;
}

type Nodes = Readonly<Record<string, SchemaNode>>;

const UNPROMISED = new Set(['experimental', 'unstable']);

/** Keys with a rule of their own below. Every other key must say exactly what it said. */
const RULED_KEYS = new Set([
  'properties',
  'required',
  'additionalProperties',
  'items',
  'oneOf',
  'x-agentic-known',
  'x-agentic-stability',
]);

/** Root keys compared elsewhere: the definitions one by one, x-agentic table by table. */
const ROOT_RULED_KEYS = new Set(['$defs', '$id', 'x-agentic']);

/** The parts of x-agentic with a rule of their own in `compatIssues`. */
const X_AGENTIC_RULED_KEYS = new Set([
  'schema',
  'revision',
  'methods',
  'documents',
  'ops',
  'roots',
  'profile',
  'rules',
]);

function isNode(value: unknown): value is SchemaNode {
  return jsonTypeOf(value) === 'object';
}

/** Key order is not content: two values that differ only in it are the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }

  if (!isNode(value)) {
    return value;
  }

  // No prototype: assigning a key named __proto__ to a plain object sets its prototype and
  // the key is gone, so a row that gained one would compare equal to the row without it.
  const sorted = Object.create(null) as Record<string, unknown>;

  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonical(value[key]);
  }

  return sorted;
}

/** A node's own value for a key: `node['__proto__']` would answer with the prototype. */
function own(node: SchemaNode, key: string): unknown {
  return Object.hasOwn(node, key) ? node[key] : undefined;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function isUnpromised(node: SchemaNode): boolean {
  return UNPROMISED.has(String(node['x-agentic-stability']));
}

/** What tells one member of a union from another: the definition it names, or its text. */
function memberKey(member: SchemaNode): string {
  return defName(member['$ref']) ?? JSON.stringify(canonical(member));
}

/** The definitions that make up what a ref asks for. */
function isRefShape(name: string): boolean {
  return name === 'ActionRef' || /^(Op|Target)[A-Z]/.test(name);
}

/** Pointers to every property `current` has that `frozen` did not, at any depth. */
function addedProperties(frozen: SchemaNode, current: SchemaNode, path: string): string[] {
  const was = (own(frozen, 'properties') ?? {}) as Nodes;
  const now = (own(current, 'properties') ?? {}) as Nodes;
  const added: string[] = [];

  for (const [name, property] of Object.entries(now)) {
    const at = `${path}/properties/${name}`;

    if (!Object.hasOwn(was, name)) {
      added.push(at);
    } else if (isNode(was[name]) && isNode(property)) {
      added.push(...addedProperties(was[name], property, at));
    }
  }

  const wasItems = own(frozen, 'items');
  const nowItems = own(current, 'items');

  if (isNode(wasItems) && isNode(nowItems)) {
    added.push(...addedProperties(wasItems, nowItems, `${path}/items`));
  }

  return added;
}

class Comparison {
  readonly issues: ContractIssue[] = [];

  constructor(
    private readonly frozenDefs: Nodes,
    private readonly currentDefs: Nodes
  ) {}

  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }

  node(frozen: SchemaNode, current: SchemaNode, path: string): void {
    const keys = new Set([...Object.keys(frozen), ...Object.keys(current)]);

    for (const key of keys) {
      if (!RULED_KEYS.has(key) && !same(own(frozen, key), own(current, key))) {
        const was = Object.hasOwn(frozen, key) ? JSON.stringify(frozen[key]) : 'absent';

        this.add(`${path}/${key}`, `is frozen: it was ${was}`);
      }
    }

    // Inside a promised shape the mark is part of the promise: a property or an array item
    // that was stable stays so.
    if (!same(frozen['x-agentic-stability'], current['x-agentic-stability'])) {
      this.add(`${path}/x-agentic-stability`, 'is frozen inside a promised shape');
    }

    this.knownValues(frozen, current, path);
    this.union(frozen, current, path);
    this.object(frozen, current, path);

    if (isNode(frozen['items']) && isNode(current['items'])) {
      this.node(frozen['items'], current['items'], `${path}/items`);
    } else if (!same(frozen['items'], current['items'])) {
      this.add(`${path}/items`, 'is frozen: an array keeps the items it had');
    }
  }

  private knownValues(frozen: SchemaNode, current: SchemaNode, path: string): void {
    const was = frozen['x-agentic-known'];
    const now = current['x-agentic-known'];

    if (!Array.isArray(was)) {
      if (Array.isArray(now)) {
        this.add(`${path}/x-agentic-known`, 'a string that was free cannot become an enum');
      }

      return;
    }

    const kept = new Set<unknown>(Array.isArray(now) ? now : []);

    for (const value of was) {
      if (!kept.has(value)) {
        this.add(`${path}/x-agentic-known`, `lost the value ${JSON.stringify(value)}`);
      }
    }
  }

  private union(frozen: SchemaNode, current: SchemaNode, path: string): void {
    const was = frozen['oneOf'];
    const now = current['oneOf'];

    if (!Array.isArray(was) || !Array.isArray(now)) {
      if (Array.isArray(was) !== Array.isArray(now)) {
        this.add(`${path}/oneOf`, 'is frozen: a union stays a union and nothing becomes one');
      }

      return;
    }

    const wasKeys = (was as SchemaNode[]).map(memberKey);
    const nowByKey = new Map((now as SchemaNode[]).map((member) => [memberKey(member), member]));
    const nowKeys = new Set(nowByKey.keys());

    for (const [index, key] of wasKeys.entries()) {
      const counterpart = nowByKey.get(key);

      if (!counterpart) {
        this.add(`${path}/oneOf`, `lost the member ${key}`);

        continue;
      }

      // A member that names a definition is matched by the name alone, so what sits beside
      // the name (its description) is compared here.
      this.node(was[index] as SchemaNode, counterpart, `${path}/oneOf/${index}`);
    }

    const discriminator = frozen['x-agentic-discriminator'];

    if (typeof discriminator === 'string') {
      for (const member of was as SchemaNode[]) {
        this.unpromisedMember(defName(member['$ref']), discriminator);
      }
    }

    // A union chosen by JSON type has no way to mark a member a reader does not know, and a
    // closed one promised never to grow.
    const closed =
      typeof frozen['x-agentic-discriminator'] !== 'string' ||
      typeof frozen['x-agentic-closed'] === 'string';

    if (closed && nowKeys.size > wasKeys.length) {
      this.add(`${path}/oneOf`, 'is closed: it cannot gain a member');
    }
  }

  /**
   * An unpromised definition may change inside, but not in the one thing a reader checks
   * wherever it meets one: its JSON type. That holds for a union as well, which has none.
   */
  unpromised(name: string, was: SchemaNode, now: SchemaNode): void {
    const path = `/$defs/${name}`;

    if (!same(was['type'], now['type'])) {
      this.add(`${path}/type`, `is frozen: it was ${JSON.stringify(was['type'] ?? null)}`);
    }

    if (Array.isArray(was['oneOf']) !== Array.isArray(now['oneOf'])) {
      this.add(`${path}/oneOf`, 'is frozen: a union stays a union and nothing becomes one');
    }
  }

  /**
   * An unpromised member of a promised union also keeps what a reader matches it by: the
   * value that tells it from its siblings.
   */
  private unpromisedMember(name: string | null, discriminator: string): void {
    const was = name === null ? undefined : this.frozenDefs[name];
    const now = name === null ? undefined : this.currentDefs[name];

    if (!was || !now || !isUnpromised(was)) {
      return;
    }

    const path = `/$defs/${name}`;
    const tag = (node: SchemaNode): unknown =>
      (node['properties'] as Nodes | undefined)?.[discriminator];

    if (!same(tag(was), tag(now))) {
      this.add(
        `${path}/properties/${discriminator}`,
        `is frozen: a union matches this member by ${JSON.stringify(tag(was))}`
      );
    }
  }

  private object(frozen: SchemaNode, current: SchemaNode, path: string): void {
    const was = (frozen['properties'] ?? {}) as Nodes;
    const now = (current['properties'] ?? {}) as Nodes;
    const wasRequired = new Set((frozen['required'] ?? []) as string[]);
    const nowRequired = new Set((current['required'] ?? []) as string[]);

    if ('properties' in frozen !== 'properties' in current) {
      this.add(`${path}/properties`, 'is frozen: an object stays described or stays free');
    }

    for (const [name, property] of Object.entries(was)) {
      const at = `${path}/properties/${name}`;

      if (!Object.hasOwn(now, name)) {
        this.add(at, 'was removed');

        continue;
      }

      if (wasRequired.has(name) !== nowRequired.has(name)) {
        this.add(at, wasRequired.has(name) ? 'was required and must stay so' : 'was optional');
      }

      this.node(property, now[name], at);
    }

    for (const name of Object.keys(now)) {
      if (!Object.hasOwn(was, name) && nowRequired.has(name)) {
        this.add(`${path}/properties/${name}`, 'is new, so it must be optional');
      }
    }

    // A required name with no property behind it constrains just the same.
    for (const name of nowRequired) {
      if (!Object.hasOwn(now, name) && !wasRequired.has(name)) {
        this.add(`${path}/required`, `gained ${JSON.stringify(name)}`);
      }
    }

    for (const name of wasRequired) {
      if (!Object.hasOwn(was, name) && !nowRequired.has(name)) {
        this.add(`${path}/required`, `lost ${JSON.stringify(name)}`);
      }
    }

    const wasAdditional = frozen['additionalProperties'];
    const nowAdditional = current['additionalProperties'];

    if (isNode(wasAdditional) && isNode(nowAdditional)) {
      this.node(wasAdditional, nowAdditional, `${path}/additionalProperties`);
    } else if (!same(wasAdditional, nowAdditional)) {
      this.add(`${path}/additionalProperties`, 'is frozen: an object stays as open as it was');
    }
  }

  /** Every key outside `ruled` must say exactly what it said, and none may appear. */
  rest(frozen: SchemaNode, current: SchemaNode, ruled: ReadonlySet<string>, path: string): void {
    const keys = new Set([...Object.keys(frozen), ...Object.keys(current)]);

    for (const key of keys) {
      if (ruled.has(key) || same(own(frozen, key), own(current, key))) {
        continue;
      }

      const was = Object.hasOwn(frozen, key) ? JSON.stringify(frozen[key]) : 'absent';

      this.add(`${path}/${key}`, `is frozen: it was ${was}`);
    }
  }

  /**
   * A table of `x-agentic`: rows may be added, and no row may change. A row that says
   * `"stability": "experimental"` was never promised: it stays, and may say anything.
   */
  table(frozen: unknown, current: unknown, path: string): void {
    const now = isNode(current) ? current : {};

    for (const [key, row] of Object.entries(isNode(frozen) ? frozen : {})) {
      if (!Object.hasOwn(now, key)) {
        this.add(`${path}/${key}`, 'was removed');
      } else if (isNode(row) && UNPROMISED.has(String(row['stability']))) {
        // Never promised.
      } else if (!same(row, now[key])) {
        this.add(`${path}/${key}`, `is frozen: it was ${JSON.stringify(row)}`);
      }
    }
  }
}

/**
 * Every way `current` breaks a peer written against `frozen`. No issues means it is `frozen`
 * or an addition to it.
 */
export function compatIssues(
  frozen: ContractSchema,
  current: ContractSchema,
  options: CompatOptions = {}
): ContractIssue[] {
  const comparison = new Comparison(frozen.$defs, current.$defs);
  const reviewed = options.refAdditions ?? REVIEWED_REF_ADDITIONS;
  const was = (frozen['x-agentic'] ?? {}) as SchemaNode;
  const now = (current['x-agentic'] ?? {}) as SchemaNode;

  if (frozen['$id'] !== current['$id'] || was['schema'] !== now['schema']) {
    comparison.add('/$id', 'is frozen: another id is another contract');
  }

  // The file's own title and description are promises like any other, and a key this gate
  // has no rule for is a change, at the root as inside a definition.
  comparison.rest(frozen, current, ROOT_RULED_KEYS, '');
  comparison.rest(was, now, X_AGENTIC_RULED_KEYS, '/x-agentic');

  // One revision is one file. Any difference changes the digest a client may have pinned,
  // the order of two keys included, so it needs a number of its own.
  const wasRevision = was['revision'];
  const nowRevision = now['revision'];
  const changed = JSON.stringify(frozen) !== JSON.stringify(current);

  if (!Number.isSafeInteger(nowRevision) || !Number.isSafeInteger(wasRevision)) {
    comparison.add('/x-agentic/revision', 'must be an integer');
  } else if (Number(nowRevision) < Number(wasRevision)) {
    comparison.add('/x-agentic/revision', `went back from ${String(wasRevision)}`);
  } else if (changed && nowRevision === wasRevision) {
    comparison.add(
      '/x-agentic/revision',
      `the schema differs from revision ${String(wasRevision)} and still carries its number`
    );
  }

  for (const name of ['methods', 'documents', 'ops', 'roots']) {
    comparison.table(was[name], now[name], `/x-agentic/${name}`);
  }

  // The rules are prose, and they are promises: one may be added at the end, none taken
  // back, and none moved. A rule is cited by its place, so its place is frozen with it.
  for (const name of ['profile', 'rules']) {
    const kept: unknown[] = Array.isArray(now[name]) ? now[name] : [];

    for (const [index, line] of (Array.isArray(was[name]) ? was[name] : []).entries()) {
      if (kept[index] === line) {
        continue;
      }

      const verdict = kept.includes(line) ? 'was moved' : 'was removed or reworded';

      comparison.add(`/x-agentic/${name}/${index}`, verdict);
    }
  }

  for (const [name, node] of Object.entries(frozen.$defs)) {
    const path = `/$defs/${name}`;
    const counterpart = current.$defs[name];

    if (!counterpart) {
      comparison.add(path, 'was removed');
    } else if (isUnpromised(node)) {
      // Never promised: free to change inside, and free to be promised now.
      comparison.unpromised(name, node, counterpart);
    } else if (isUnpromised(counterpart)) {
      comparison.add(`${path}/x-agentic-stability`, 'a frozen shape cannot become unpromised');
    } else {
      comparison.node(node, counterpart, path);

      if (isRefShape(name)) {
        for (const at of addedProperties(node, counterpart, path)) {
          if (!reviewed.has(at)) {
            comparison.add(at, 'is new in what a ref asks for: unreviewed, it is a break');
          }
        }
      }
    }
  }

  return comparison.issues;
}

/**
 * One revision is one file. `text` claims a revision that is already frozen as `frozenText`,
 * so the two must be the same bytes: the digest a client pins is of the bytes, and a
 * reordered key or a changed line ending moves it as surely as a new property does.
 */
export function sameRevisionIssues(frozenText: string, text: string): ContractIssue[] {
  if (frozenText === text) {
    return [];
  }

  let at = 0;

  while (at < frozenText.length && frozenText[at] === text[at]) {
    at += 1;
  }

  const line = frozenText.slice(0, at).split('\n').length;

  return [
    {
      path: '/x-agentic/revision',
      message: `the file differs from the frozen file of its own revision, first at line ${line}`,
    },
  ];
}
