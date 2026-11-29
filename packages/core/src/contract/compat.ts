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
 * member of an open union; a new method, document or op; a changed description. The list is
 * the whole of it: a node is compared key by key, and a key this file has no rule for must
 * say exactly what it said, in both directions. A keyword nobody thought of when the gate
 * was written (`minItems`, `format`, `allOf`) is therefore a change, not a blind spot.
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
 * One thing about it is promised all the same: where it is a member of a promised union, it
 * stays an object with the discriminator value it had, or it would start matching as one of
 * its stable siblings. The same goes for a row of the ops table whose op is unpromised.
 */

type Nodes = Readonly<Record<string, SchemaNode>>;

const UNPROMISED = new Set(['experimental', 'unstable']);

/** Keys with a rule of their own below. Every other key must say exactly what it said. */
const RULED_KEYS = new Set([
  'description',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'oneOf',
  'x-agentic-known',
  'x-agentic-stability',
]);

function isNode(value: unknown): value is SchemaNode {
  return jsonTypeOf(value) === 'object';
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isUnpromised(node: SchemaNode): boolean {
  return UNPROMISED.has(String(node['x-agentic-stability']));
}

/** What tells one member of a union from another: the definition it names, or its text. */
function memberKey(member: SchemaNode): string {
  return defName(member['$ref']) ?? JSON.stringify(member);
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
      if (!RULED_KEYS.has(key) && !same(frozen[key], current[key])) {
        const was = key in frozen ? JSON.stringify(frozen[key]) : 'absent';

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
    const nowKeys = new Set((now as SchemaNode[]).map(memberKey));

    for (const key of wasKeys) {
      if (!nowKeys.has(key)) {
        this.add(`${path}/oneOf`, `lost the member ${key}`);
      }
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
   * An unpromised member of a promised union may change inside, but not in what a reader
   * matches it by: its type and the value that tells it from its siblings.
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

    if (!same(was['type'], now['type'])) {
      this.add(`${path}/type`, `is frozen: it was ${JSON.stringify(was['type'])}`);
    }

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

/** Key order is not content: two files that differ only in it are the same schema. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }

  if (!isNode(value)) {
    return value;
  }

  const sorted: Record<string, unknown> = {};

  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonical(value[key]);
  }

  return sorted;
}

/**
 * Every way `current` breaks a peer written against `frozen`. No issues means it is `frozen`
 * or an addition to it.
 */
export function compatIssues(frozen: ContractSchema, current: ContractSchema): ContractIssue[] {
  const comparison = new Comparison(frozen.$defs, current.$defs);
  const was = (frozen['x-agentic'] ?? {}) as SchemaNode;
  const now = (current['x-agentic'] ?? {}) as SchemaNode;

  if (frozen['$id'] !== current['$id'] || was['schema'] !== now['schema']) {
    comparison.add('/$id', 'is frozen: another id is another contract');
  }

  // One revision is one file. Any difference, a reworded description included, changes the
  // digest a client may have pinned, so it needs a number of its own.
  const wasRevision = was['revision'];
  const nowRevision = now['revision'];
  const changed = !same(canonical(frozen), canonical(current));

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

  // The rules are prose, and they are promises: one may be added, none taken back.
  for (const name of ['profile', 'rules']) {
    const kept = new Set<unknown>(Array.isArray(now[name]) ? now[name] : []);

    for (const [index, line] of (Array.isArray(was[name]) ? was[name] : []).entries()) {
      if (!kept.has(line)) {
        comparison.add(`/x-agentic/${name}/${index}`, 'was removed or reworded');
      }
    }
  }

  for (const [name, node] of Object.entries(frozen.$defs)) {
    const path = `/$defs/${name}`;
    const counterpart = current.$defs[name];

    if (!counterpart) {
      comparison.add(path, 'was removed');
    } else if (isUnpromised(node)) {
      // Never promised: free to change, and free to be promised now.
    } else if (isUnpromised(counterpart)) {
      comparison.add(`${path}/x-agentic-stability`, 'a frozen shape cannot become unpromised');
    } else {
      comparison.node(node, counterpart, path);
    }
  }

  return comparison.issues;
}
