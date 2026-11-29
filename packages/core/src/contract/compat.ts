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
 * member of an open union; a new method, document or op; a changed description.
 *
 * Not allowed: removing or renaming anything; changing a type, a const, a closed enum, a
 * closed union, a bound, a length, a pattern, a discriminator or an unknown-value reading;
 * making a property required or no longer required; opening or closing an object.
 *
 * Constraints are frozen in both directions on purpose. Loosening one breaks the reader
 * that validates (a newer peer sends what the older one rejects); tightening one breaks the
 * writer. Which side reads depends on whether the shape is in a request or a response, and
 * a rule that needs no such bookkeeping is one nobody gets wrong.
 *
 * A definition marked experimental or unstable in `frozen` was never promised, so its inside
 * is not compared. It still may not vanish, and a promised shape may not become unpromised.
 */

type Nodes = Readonly<Record<string, SchemaNode>>;

const UNPROMISED = new Set(['experimental', 'unstable']);

/** Keywords that must say exactly what they said. */
const FROZEN_KEYWORDS = [
  '$ref',
  'type',
  'const',
  'enum',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'x-agentic-brand',
  'x-agentic-closed',
  'x-agentic-discriminator',
  'x-agentic-unknown',
] as const;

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

  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }

  node(frozen: SchemaNode, current: SchemaNode, path: string): void {
    for (const keyword of FROZEN_KEYWORDS) {
      if (!same(frozen[keyword], current[keyword])) {
        const was = keyword in frozen ? JSON.stringify(frozen[keyword]) : 'absent';

        this.add(`${path}/${keyword}`, `is frozen: it was ${was}`);
      }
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

    // A union chosen by JSON type has no way to mark a member a reader does not know, and a
    // closed one promised never to grow.
    const closed =
      typeof frozen['x-agentic-discriminator'] !== 'string' ||
      typeof frozen['x-agentic-closed'] === 'string';

    if (closed && nowKeys.size > wasKeys.length) {
      this.add(`${path}/oneOf`, 'is closed: it cannot gain a member');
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

    const wasAdditional = frozen['additionalProperties'];
    const nowAdditional = current['additionalProperties'];

    if (isNode(wasAdditional) && isNode(nowAdditional)) {
      this.node(wasAdditional, nowAdditional, `${path}/additionalProperties`);
    } else if (!same(wasAdditional, nowAdditional)) {
      this.add(`${path}/additionalProperties`, 'is frozen: an object stays as open as it was');
    }
  }

  /** A table of `x-agentic`: rows may be added, and no row may change. */
  table(frozen: unknown, current: unknown, path: string): void {
    const now = isNode(current) ? current : {};

    for (const [key, row] of Object.entries(isNode(frozen) ? frozen : {})) {
      if (!Object.hasOwn(now, key)) {
        this.add(`${path}/${key}`, 'was removed');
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
export function compatIssues(frozen: ContractSchema, current: ContractSchema): ContractIssue[] {
  const comparison = new Comparison();
  const was = (frozen['x-agentic'] ?? {}) as SchemaNode;
  const now = (current['x-agentic'] ?? {}) as SchemaNode;

  if (frozen['$id'] !== current['$id'] || was['schema'] !== now['schema']) {
    comparison.add('/$id', 'is frozen: another id is another contract');
  }

  if (Number(now['revision']) < Number(was['revision'])) {
    comparison.add('/x-agentic/revision', `went back from ${String(was['revision'])}`);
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
