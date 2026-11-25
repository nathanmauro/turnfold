import type { FoldDiagnostics, SessionFact, TurnFact, TurnItemFact } from '../model.js';

export interface LinePos {
  readonly offset: number;
  readonly length: number;
}

export type FoldEvent =
  | { readonly t: 'session'; readonly session: SessionFact }
  | { readonly t: 'turn'; readonly turn: TurnFact }
  | { readonly t: 'item'; readonly item: TurnItemFact }
  | { readonly t: 'diag'; readonly diag: FoldDiagnostics };

export interface Fold<S> {
  readonly version: number;
  init(): S;
  push(state: S, line: string, pos: LinePos): FoldEvent[];
  snapshot(state: S): string;
  restore(json: string): S;
}
