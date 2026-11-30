// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

declare module "rdf-canonize" {
  type Term = {
    termType: string;
    value: string;
    language?: string;
    datatype?: { termType?: string; value: string };
  };
  export type CanonicalQuad = {
    subject: Term;
    predicate: Term;
    object: Term;
    graph: Term;
  };
  export function canonize(
    input: CanonicalQuad[],
    options: { algorithm: "RDFC-1.0"; maxWorkFactor?: number },
  ): Promise<string>;
  export const NQuads: { parse(input: string): CanonicalQuad[] };
}
