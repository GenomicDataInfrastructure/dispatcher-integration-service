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

describe("DATASET_METADATA_PROFILES", () => {
  const catalogueEnv = {
    ...env,
    DATASET_CATALOGUE_RDF_URL: "https://catalogue.example/catalog.rdf",
    DATASET_CATALOGUE_API_URL: "https://catalogue.example",
  };

  it.each([undefined, "", " , "])(
    "applies no filter when the setting is %j",
    (value) => {
      const config = loadConfig({
        ...catalogueEnv,
        ...(value === undefined ? {} : { DATASET_METADATA_PROFILES: value }),
      });
      expect(config.catalogue).not.toHaveProperty("metadataProfiles");
      expect(config.catalogue).not.toHaveProperty("apiUrl");
    },
  );

  it("parses a comma-separated list of profile names", () => {
    const config = loadConfig({
      ...catalogueEnv,
      DATASET_METADATA_PROFILES: " healthdcat_r8 , healthdcat_r9,",
    });
    expect(config.catalogue).toMatchObject({
      metadataProfiles: ["healthdcat_r8", "healthdcat_r9"],
      apiUrl: "https://catalogue.example",
    });
  });

  it("rejects a name that is not a plain profile name", () => {
    expect(() =>
      loadConfig({
        ...catalogueEnv,
        DATASET_METADATA_PROFILES: 'healthdcat_r8,x" OR *:*',
      }),
    ).toThrow(
      /DATASET_METADATA_PROFILES[\s\S]*not a valid metadata profile name/,
    );
  });

  it("requires the CKAN API URL when profiles are set", () => {
    expect(() =>
      loadConfig({
        ...env,
        DATASET_CATALOGUE_RDF_URL: "https://catalogue.example/catalog.rdf",
        DATASET_METADATA_PROFILES: "healthdcat_r8",
      }),
    ).toThrow(/DATASET_CATALOGUE_API_URL[\s\S]*is required/);
  });

  it("does not require the CKAN API URL when no catalogue is configured", () => {
    expect(
      loadConfig({ ...env, DATASET_METADATA_PROFILES: "healthdcat_r8" })
        .catalogue,
    ).toBeUndefined();
  });
});
