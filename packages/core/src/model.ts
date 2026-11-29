export const SCHEMA_VERSION = 'agentic/1' as const;

export type SchemaVersion = typeof SCHEMA_VERSION;

export type Harness = 'claude' | 'codex' | 'antigravity';

export type SessionUri = string & { readonly __brand: 'SessionUri' };

export type SlotUri = string & { readonly __brand: 'SlotUri' };

/** An infrastructure stack registered with the node authority: `infra://stack/<id>`. */
export type StackUri = string & { readonly __brand: 'StackUri' };

export interface ItemRef {
  readonly session: SessionUri;
  readonly turnId: string;
  readonly itemId: string;
}

export type Liveness = 'active' | 'abandoned';

export type Evidence = 'native' | 'hook' | 'lsof' | 'argv' | 'parsed' | 'inferred';

export type Lineage =
  | { readonly kind: 'root' }
  | {
      readonly kind: 'subagent';
      /** The harness's id for the subagent, within the session that started it. */
      readonly agentId: string;
      /** The item that started it. Absent when no transcript read so far says which. */
      readonly parent?: ItemRef;
    }
  | {
      readonly kind: 'fork';
      readonly of: SessionUri;
      readonly inheritedThroughItemId?: string;
    }
  | {
      readonly kind: 'continuation';
      readonly of: SessionUri;
      readonly cause: 'clear' | 'resume' | 'handoff';
      readonly evidence: Evidence;
    };

export type BlobPart = 'stdout' | 'stderr' | 'merged' | 'raw' | 'diff' | 'image';

/** Wire-safe opaque content handle. Never carries a filesystem path or byte offset. */
export interface BlobHandle {
  readonly sessionUri: SessionUri;
  readonly itemId: string;
  readonly part: BlobPart;
}

export type CommandOutcome = 'ok' | 'failed' | 'denied' | 'interrupted';

export type ExitEvidence = 'native' | 'parsed' | 'none';

export type CommandPhase =
  | { readonly phase: 'awaiting_approval' }
  | { readonly phase: 'running'; readonly background: boolean | null }
  | {
      readonly phase: 'settled';
      readonly outcome: CommandOutcome;
      readonly exitCode: number | null;
      readonly exitEvidence: ExitEvidence;
      readonly background: boolean;
      readonly note?: string;
      readonly backgroundTaskId?: string;
    }
  | { readonly phase: 'unresolved' };

export type OutputSource = 'transcript' | 'hook_clipped';

/** Immutable output metadata stored in Facts. Carries no preview strings or budgets. */
export interface OutputFact {
  readonly streams: 'split' | 'merged';
  readonly source: OutputSource;
  readonly sourceComplete: boolean;
  readonly stdoutUnits?: number;
  readonly stderrUnits?: number;
  readonly mergedUnits?: number;
  readonly hasAnsi?: boolean;
  readonly hasSpillover?: boolean;
  readonly handle?: BlobHandle;
  readonly stdoutHandle?: BlobHandle;
  readonly stderrHandle?: BlobHandle;
}

export interface CommandFact {
  readonly kind: 'command';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly durationMs: number | null;
  readonly raw: {
    readonly argv?: readonly string[];
    readonly shell?: string;
  };
  readonly command: string;
  readonly cwd: string | null;
  readonly explicitDescription?: string;
  readonly commentaryItemId?: string;
  readonly state: CommandPhase;
  readonly output: OutputFact;
}

export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'mcp'
  | 'other';

export interface FileLocation {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly column?: number;
}

export interface ToolCallFact {
  readonly kind: 'tool_call';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly durationMs: number | null;
  readonly toolName: string;
  readonly toolKind: ToolKind;
  readonly mcp?: {
    readonly server: string;
    readonly tool: string;
    readonly readOnlyHint?: boolean;
  };
  readonly locations: readonly FileLocation[];
  readonly status: 'running' | 'settled' | 'unresolved';
  readonly isError?: boolean;
  readonly output?: OutputFact;
}

export type AssistantPhase = 'commentary' | 'final_answer' | 'away_summary' | 'unknown';

export interface AssistantMessageFact {
  readonly kind: 'assistant_message';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly messageId: string;
  readonly blockIndex: number;
  readonly text: string;
  readonly phase: AssistantPhase;
}

export interface ReasoningFact {
  readonly kind: 'reasoning';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly messageId: string;
  readonly blockIndex: number;
  readonly summary?: string;
  readonly durationMs?: number;
  readonly redacted?: boolean;
}

export interface ApprovalOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ApprovalFact {
  readonly kind: 'approval';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly promptKind: 'permission' | 'question' | 'auth';
  readonly question: string;
  readonly options?: readonly ApprovalOption[];
  readonly resolution?:
    'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'answered';
  readonly promptHash?: string;
}

export interface SubagentFact {
  readonly kind: 'subagent';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly childSessionUri?: SessionUri;
  readonly agentId?: string;
  readonly role?: string;
  readonly description: string;
  readonly status: 'running' | 'settled' | 'unresolved';
  readonly model?: string;
}

export interface CompactionFact {
  readonly kind: 'compaction';
  readonly ref: ItemRef;
  readonly liveness: Liveness;
  readonly atMs: number;
  readonly logicalParentId?: string;
  readonly trigger?: string;
  readonly preTokens?: number;
  readonly summaryPreview?: string;
}

export type TurnItemFact =
  | CommandFact
  | ToolCallFact
  | AssistantMessageFact
  | ReasoningFact
  | ApprovalFact
  | SubagentFact
  | CompactionFact;

/** A count is null when the harness does not report it, which is not zero. */
export interface TokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
  readonly model?: string;
  readonly messageId?: string;
}

export interface HumanPromptFact {
  readonly id: string;
  readonly text: string;
  readonly source: 'typed' | 'queued' | 'suggestion_accepted' | 'unknown';
  readonly atMs: number;
}

export type TurnEdge = 'chain' | 'logical' | 'adopted';

export interface TurnFact {
  readonly id: string;
  readonly session: SessionUri;
  readonly parentTurnId: string | null;
  readonly edge: TurnEdge;
  readonly liveness: Liveness;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly prompt?: HumanPromptFact;
  readonly finalAnswerItemId?: string;
  readonly itemIds: readonly string[];
  readonly usage?: TokenUsage;
}

export type TitleSource =
  'custom' | 'agent_name' | 'ai' | 'first_prompt' | 'last_prompt' | 'fallback';

export interface SessionTitle {
  readonly text: string;
  readonly source: TitleSource;
}

export interface SessionFact {
  readonly uri: SessionUri;
  readonly harness: Harness;
  readonly nativeId: string;
  readonly title: SessionTitle;
  readonly cwd: string | null;
  readonly gitBranch?: string;
  readonly version?: string;
  readonly lineage: Lineage;
  readonly startedAtMs: number | null;
  readonly lastActivityAtMs: number | null;
  /** Absent when the harness reports no usage at all. */
  readonly usage?: TokenUsage;
  readonly turnCount: number;
  readonly activeTurnCount: number;
}

export interface Clock {
  readonly ms: number;
  readonly evidence: 'hook' | 'transcript' | 'observed';
  readonly errorMs: number;
}

export type Attention =
  | {
      readonly state: 'working' | 'idle' | 'done' | 'error' | 'ended';
      readonly since: Clock;
    }
  | {
      readonly state: 'blocked';
      readonly since: Clock;
      readonly kind: 'permission' | 'question' | 'auth';
      readonly prompt?: string;
    };

export interface Binding {
  readonly slot: SlotUri;
  readonly session: SessionUri;
  readonly epoch: number;
  readonly fromMs: number;
  readonly toMs?: number;
  readonly evidence: Evidence;
}

export type ArtifactFidelity = 'exact' | 'glance';

export interface InfraPlanChange {
  readonly address: string;
  readonly action: 'create' | 'update' | 'delete' | 'replace' | 'adopt';
  readonly summary?: string;
}

/**
 * Declarative Infrastructure-as-Code plan artifact (Invariant #13: never mutate infra
 * willy-nilly). Produced by the node authority, never by a client.
 */
export interface InfraPlanArtifact {
  readonly kind: 'infra_plan';
  readonly id: string;
  /** Absent when the plan came from `ae infra plan` and no transcript item produced it. */
  readonly producedBy?: ItemRef;
  readonly fidelity: ArtifactFidelity;
  readonly provider: 'opentofu' | 'terraform' | 'cockpit-svc' | (string & {});
  readonly stack: string;
  /** Display only. The authority resolves the spec root from its own registry. */
  readonly specPath: string;
  /** Binds an apply to exactly this spec and this change set. */
  readonly planHash: string;
  /** Ledger sequence of the stack when the plan was made; an apply binds it too. */
  readonly stateVersion: number;
  readonly summary: {
    readonly add: number;
    readonly change: number;
    readonly destroy: number;
  };
  readonly changes: readonly InfraPlanChange[];
  /**
   * Spec-reversible: a prior ledger revision exists and nothing is deleted or replaced.
   * It says nothing about data held by a deleted resource.
   */
  readonly reversible: boolean;
  /** Addresses whose delete or replace makes this plan not reversible. */
  readonly irreversible: readonly string[];
}

/** What `infra_drift` reports. `pending` means the spec has edits that were never applied. */
export interface InfraDriftReport {
  readonly kind: 'infra_drift';
  readonly stack: string;
  readonly status: 'in_sync' | 'drifted' | 'pending';
  readonly plan: InfraPlanArtifact;
}

export type Artifact =
  | {
      readonly kind: 'file_change';
      readonly id: string;
      readonly producedBy: ItemRef;
      readonly fidelity: ArtifactFidelity;
      readonly path: string;
      readonly changeKind: 'create' | 'modify' | 'delete' | 'rename';
      readonly oldPath?: string;
      readonly unifiedDiff?: string;
      readonly diffHandle?: BlobHandle;
      readonly additions?: number;
      readonly deletions?: number;
    }
  | {
      readonly kind: 'file_touch';
      readonly id: string;
      readonly producedBy: ItemRef;
      readonly fidelity: ArtifactFidelity;
      readonly location: FileLocation;
      readonly access: 'read' | 'write' | 'search_hit';
    }
  | {
      readonly kind: 'image';
      readonly id: string;
      readonly producedBy: ItemRef;
      readonly fidelity: ArtifactFidelity;
      readonly mimeType: string;
      readonly caption?: string;
      readonly handle: BlobHandle;
    }
  | InfraPlanArtifact;

export interface FoldDiagnostics {
  lines: number;
  consumed: number;
  ignoredKnown: number;
  unknown: number;
  malformed: number;
  pendingPartial: number;
  adoptedParents: number;
  oversizedEnvelopeOnly: number;
  rewinds: number;
  unknownByType: Record<string, number>;
  ignoredByType: Record<string, number>;
}

/** Usage from a harness that reports all four counts, so they can be summed. */
export interface CountedTokenUsage extends TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export function createEmptyUsage(): CountedTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

export function createEmptyDiagnostics(): FoldDiagnostics {
  return {
    lines: 0,
    consumed: 0,
    ignoredKnown: 0,
    unknown: 0,
    malformed: 0,
    pendingPartial: 0,
    adoptedParents: 0,
    oversizedEnvelopeOnly: 0,
    rewinds: 0,
    unknownByType: {},
    ignoredByType: {},
  };
}

/** Conservation invariant: every input line is accounted for in exactly one bucket. */
export function checkConservation(diag: FoldDiagnostics): boolean {
  const sum =
    diag.consumed + diag.ignoredKnown + diag.unknown + diag.malformed + diag.pendingPartial;

  return sum === diag.lines;
}

export function cloneDiagnostics(diag: FoldDiagnostics): FoldDiagnostics {
  return {
    lines: diag.lines,
    consumed: diag.consumed,
    ignoredKnown: diag.ignoredKnown,
    unknown: diag.unknown,
    malformed: diag.malformed,
    pendingPartial: diag.pendingPartial,
    adoptedParents: diag.adoptedParents,
    oversizedEnvelopeOnly: diag.oversizedEnvelopeOnly,
    rewinds: diag.rewinds,
    unknownByType: { ...diag.unknownByType },
    ignoredByType: { ...diag.ignoredByType },
  };
}
