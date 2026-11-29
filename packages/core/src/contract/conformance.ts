import type * as Hand from '../index.js';
import type * as Contract from './types.gen.js';

/**
 * Holds the types the code is written in to the types generated from the schema file, at
 * compile time. The tests validate what the server happens to write while they run; this
 * catches what they never exercise, such as an optional property that only one of the two
 * knows about. A mismatch is a build error on the line that names the shape.
 *
 * Nothing here exists at run time.
 */

/** A brand is how TypeScript tells two strings apart. On the wire both are strings. */
type Unbranded<T> = T extends { readonly __brand: unknown } ? string : T;

/** `T` with brands removed and every object flattened, so only its shape is compared. */
export type Plain<T> = T extends string
  ? Unbranded<T>
  : T extends readonly (infer Item)[]
    ? readonly Plain<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: Plain<T[Key]> }
      : T;

/** `Plain<T>` with every property required, so a property only one side has cannot hide. */
export type Full<T> = T extends string
  ? Unbranded<T>
  : T extends readonly (infer Item)[]
    ? readonly Full<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]-?: Full<T[Key]> }
      : T;

/** `any` is assignable both ways to everything, so it would pass every comparison. */
type IsAny<T> = 0 extends 1 & T ? true : false;

type Mutual<A, B> =
  IsAny<A> extends true
    ? false
    : IsAny<B> extends true
      ? false
      : [A] extends [B]
        ? [B] extends [A]
          ? true
          : false
        : false;

/**
 * True when the two describe the same JSON. Two checks, because either alone has a hole:
 * as written, a property that is optional on one side and missing on the other passes; with
 * everything required, a property that is optional on one side and required on the other
 * passes.
 */
export type Same<A, B> = Mutual<Plain<A>, Plain<B>> extends true ? Mutual<Full<A>, Full<B>> : false;

/** True when everything the code can write as `Written` is something `Published` describes. */
export type Within<Written, Published> =
  IsAny<Written> extends true
    ? false
    : IsAny<Published> extends true
      ? false
      : [Plain<Written>] extends [Plain<Published>]
        ? true
        : false;

export type Assert<T extends true> = T;

type Not<T extends boolean> = T extends true ? false : true;

/** The comparison itself, held to cases where the answer is known. */
export type ComparatorChecks = [
  Assert<Same<{ a: string; b?: number }, { readonly a: string; readonly b?: number }>>,
  Assert<Same<{ id: string & { readonly __brand: 'X' } }, { id: string }>>,
  Assert<Same<'a' | 'b', 'b' | 'a'>>,

  // A type that failed to resolve must not pass for whatever it is compared with.
  Assert<Not<Same<any, { a: string }>>>,
  Assert<Not<Within<any, { a: string }>>>,
  Assert<Within<{ a: string; b: number }, { a: string }>>,
  Assert<Not<Within<{ a: string }, { a: string; b: number }>>>,

  // A property only one side has, optional or not.
  Assert<Not<Same<{ a: string }, { a: string; b?: number }>>>,
  Assert<Not<Same<{ a: string }, { a: string; b: number }>>>,

  // Optional on one side, required on the other.
  Assert<Not<Same<{ a?: string }, { a: string }>>>,

  // Nullable on one side only, a wider or narrower value, a missing union member.
  Assert<Not<Same<{ a: string | null }, { a: string }>>>,
  Assert<Not<Same<{ a: 'x' }, { a: string }>>>,
  Assert<Not<Same<{ a: 'x' | 'y' }, { a: 'x' }>>>,
  Assert<Not<Same<{ k: 'a' } | { k: 'b' }, { k: 'a' }>>>,

  // The same differences, nested in an array and in a union member.
  Assert<Not<Same<{ list: readonly { a: string }[] }, { list: readonly { a: string; b?: 1 }[] }>>>,
  Assert<Not<Same<{ k: 'a' } | { k: 'b'; x?: 1 }, { k: 'a' } | { k: 'b' }>>>,
];

export type CoreConformance = [
  // Names and small shapes.
  Assert<Same<Contract.SchemaVersion, Hand.SchemaVersion>>,
  Assert<Same<Contract.WireId, Hand.WireId>>,
  Assert<Same<Contract.Harness, Hand.Harness>>,
  Assert<Same<Contract.Evidence, Hand.Evidence>>,
  Assert<Same<Contract.Liveness, Hand.Liveness>>,
  Assert<Same<Contract.ItemRef, Hand.ItemRef>>,
  Assert<Same<Contract.BlobHandle, Hand.BlobHandle>>,
  Assert<Same<Contract.Lineage, Hand.Lineage>>,
  Assert<Same<Contract.TokenUsage, Hand.TokenUsage>>,
  Assert<Same<Contract.SessionTitle, Hand.SessionTitle>>,
  Assert<Same<Contract.SessionFact, Hand.SessionFact>>,

  // Commands and their output.
  Assert<Same<Contract.CommandPhase, Hand.CommandPhase>>,
  Assert<Same<Contract.OutputFact, Hand.OutputFact>>,
  Assert<Same<Contract.WhatItIs, Hand.WhatItIs>>,
  Assert<Same<Contract.CommandView, Hand.CommandView>>,
  Assert<Same<Contract.OutputView, Hand.OutputView>>,

  // Actions.
  Assert<Same<Contract.ActionId, Hand.ActionId>>,
  Assert<Same<Contract.RefusalCode, Hand.RefusalCode>>,
  Assert<Same<Contract.Safety, Hand.Safety>>,
  Assert<Same<Contract.Op, Hand.Op>>,
  Assert<Same<Contract.InvokeTarget, Hand.InvokeTarget>>,
  Assert<Same<Contract.ActionSubject, Hand.ActionSubject>>,
  Assert<Same<Contract.ActionRef, Hand.ActionRef>>,
  Assert<Same<Contract.ActionEffect, Hand.ActionEffect>>,
  Assert<Same<Contract.ActionAvailability, Hand.ActionAvailability>>,
  Assert<Same<Contract.ActionDescriptor, Hand.ActionDescriptor>>,

  // Execution.
  Assert<Same<Contract.InfraPlanChange, Hand.InfraPlanChange>>,
  Assert<Same<Contract.InfraPlan, Hand.InfraPlanArtifact>>,
  Assert<Same<Contract.InfraDrift, Hand.InfraDriftReport>>,
  Assert<Same<Contract.ExecuteData, Hand.ExecuteData>>,
  Assert<Same<Contract.SendReceipt, Hand.SendReceipt>>,
  Assert<Same<Contract.InfraReceipt, Hand.InfraReceipt>>,
  Assert<Same<Contract.Receipt, Hand.Receipt>>,
  Assert<Same<Contract.ExecuteDone, Hand.ExecuteDone>>,
  Assert<Same<Contract.ExecuteRefused, Hand.ExecuteRefusal>>,
  Assert<Same<Contract.ExecuteFailed, Hand.ExecuteFailure>>,
  Assert<Same<Contract.ExecuteResult, Hand.ExecuteResult>>,
  Assert<Same<Contract.ExecuteParams, Hand.WireExecuteParams>>,

  // The envelope and the infra views.
  Assert<Same<Contract.WireErrorCode, Hand.WireErrorCode>>,
  Assert<Same<Contract.WireError, Hand.WireError>>,
  Assert<Same<Contract.ResponseError, Hand.WireFailure>>,
  Assert<Same<Contract.ResponseOk, Hand.WireSuccess<Readonly<Record<string, unknown>>>>>,
  Assert<Same<Contract.WireLimits, Hand.WireLimits>>,
  Assert<Same<Contract.WireContract, Hand.WireContract>>,
  Assert<Same<Contract.Hello, Hand.WireHello>>,
  Assert<Same<Contract.HeadStatus, Hand.HeadStatus>>,
  Assert<Same<Contract.InfraStackRecord, Hand.InfraStackRecord>>,
  Assert<Same<Contract.InfraRevision, Hand.InfraRevision>>,
  Assert<Same<Contract.InfraStackStatus, Hand.InfraStackStatus>>,
  Assert<Same<Contract.InfraStatusResult, Hand.InfraStatusResult>>,

  // Deliberately opaque: the contract promises only that these are counters.
  Assert<Within<Hand.FoldDiagnostics, Contract.Diagnostics>>,
];
