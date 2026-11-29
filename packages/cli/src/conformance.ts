import type { Assert, Contract, Same, Within } from '@nathanmauro/agentic-sdk-core/contract';
import type { DoctorFileReport, SessionListItem, StackRecord } from '@nathanmauro/agentic-sdk-node';
import type {
  CommandParams,
  CommandRow,
  CommandsBody,
  CommandsParams,
  DoctorBody,
  DoctorParams,
  ExplainBody,
  OutputBody,
  OutputParams,
  SessionsBody,
  SessionsParams,
} from './queries.js';

/**
 * Holds what the read verbs take and return to the published contract, at compile time (see
 * `conformance.ts` in core). Nothing here exists at run time.
 *
 * Results are compared exactly: what a verb returns is what the contract describes, no more
 * and no less. Params are compared one way: the server has already checked a request against
 * the schema, so what matters is that everything the schema admits is something the handler
 * takes. A handler may take more, for the command line (`doctor <path>`).
 */

/** The parts of a body the contract leaves opaque are compared on their own. */
type Without<T, Key extends keyof T> = Omit<T, Key>;

export type CliConformance = [
  Assert<Within<Contract.SessionsParams, SessionsParams>>,
  Assert<Within<Contract.CommandsParams, CommandsParams>>,
  Assert<Within<Contract.ExplainParams, CommandParams>>,
  Assert<Within<Contract.OutputParams, OutputParams>>,
  Assert<Within<Contract.DoctorParams, DoctorParams>>,

  Assert<Same<Contract.SessionListItem, SessionListItem>>,
  Assert<Same<Contract.SessionsResult, SessionsBody>>,
  Assert<Same<Contract.CommandRow, CommandRow>>,
  Assert<Same<Contract.ExplainResult, ExplainBody>>,
  Assert<Same<Contract.OutputResult, OutputBody>>,
  Assert<Same<Contract.InfraInitResult, { readonly stack: StackRecord }>>,

  // `diagnostics` and `aggregate` are counters the contract does not enumerate.
  Assert<
    Same<Without<Contract.CommandsResult, 'diagnostics'>, Without<CommandsBody, 'diagnostics'>>
  >,
  Assert<Within<CommandsBody, Contract.CommandsResult>>,
  Assert<
    Same<Without<Contract.DoctorFile, 'diagnostics'>, Without<DoctorFileReport, 'diagnostics'>>
  >,
  Assert<Within<DoctorFileReport, Contract.DoctorFile>>,
  Assert<
    Same<
      Without<Contract.DoctorResult, 'aggregate' | 'files'>,
      Without<DoctorBody, 'aggregate' | 'files'>
    >
  >,
  Assert<Within<DoctorBody, Contract.DoctorResult>>,
];
