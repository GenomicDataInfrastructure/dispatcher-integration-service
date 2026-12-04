// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";

const env = {
  DISPATCHER_URL: "https://dispatcher.example",
  DISPATCHER_API_KEY: "key",
  POSTGRES_URL: "postgres://localhost/test",
};

it("registers the RDF catalogue as the metadata source", () => {
  const config = loadConfig({
    ...env,
    DATASET_CATALOGUE_RDF_URL: "https://catalogue.example/catalog.rdf",
  });
  expect(config.catalogue).toEqual({
    url: "https://catalogue.example/catalog.rdf",
    acceptLanguage: "en-GB",
    requestTimeoutMs: 30000,
  });
});

it("rejects a malformed catalogue URL", () => {
  expect(() =>
    loadConfig({ ...env, DATASET_CATALOGUE_RDF_URL: "invalid" }),
  ).toThrow();
});

describe("DATASET_CONFORMS_TO", () => {
  const catalogueEnv = {
    ...env,
    DATASET_CATALOGUE_RDF_URL: "https://catalogue.example/catalog.rdf",
  };
  const compliant = "http://data.gdi.eu/core/p2/1MGCompliant";
  const cohort = "http://data.gdi.eu/core/p2/1MGCohort";

  it.each([undefined, "", " , "])(
    "applies no filter when the setting is %j",
    (value) => {
      const config = loadConfig({
        ...catalogueEnv,
        ...(value === undefined ? {} : { DATASET_CONFORMS_TO: value }),
      });
      expect(config.catalogue).not.toHaveProperty("conformsTo");
    },
  );

  it("parses a comma-separated list of URIs, trimming blanks", () => {
    const config = loadConfig({
      ...catalogueEnv,
      DATASET_CONFORMS_TO: ` ${compliant} ,${cohort},`,
    });
    expect(config.catalogue?.conformsTo).toEqual([compliant, cohort]);
  });

  it("rejects an invalid URI with an error naming the entry", () => {
    expect(() =>
      loadConfig({
        ...catalogueEnv,
        DATASET_CONFORMS_TO: `${compliant},1MGCohort`,
      }),
    ).toThrow(/DATASET_CONFORMS_TO[\s\S]*1MGCohort is not a valid URI/);
  });
});
