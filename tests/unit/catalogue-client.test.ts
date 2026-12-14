// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { CatalogueClient } from "../../src/catalogue/catalogue-client.js";

const catalogue = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcat="http://www.w3.org/ns/dcat#"><dcat:Catalog rdf:about="https://example/catalog"><dcat:dataset rdf:resource="https://example/a"/></dcat:Catalog><dcat:Dataset rdf:about="https://example/a"/></rdf:RDF>`;
const config = {
  url: "https://example/catalog.rdf",
  acceptLanguage: "en-GB",
  requestTimeoutMs: 100,
};

it("reads the complete catalogue for list and single-dataset operations", async () => {
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(catalogue, {
        headers: { "Content-Type": "application/rdf+xml" },
      }),
  );
  const client = new CatalogueClient(config, fetchImpl);
  expect(await client.listDatasets()).toMatchObject([
    { datasetId: "https://example/a" },
  ]);
  expect(
    await client.listDeletedDatasetIds([
      "https://example/a",
      "https://example/removed",
    ]),
  ).toEqual(["https://example/removed"]);
  expect(await client.getDataset("https://example/a")).toMatchObject({
    datasetId: "https://example/a",
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(fetchImpl).toHaveBeenCalledWith(
    new URL(config.url),
    expect.objectContaining({
      headers: {
        Accept: "application/rdf+xml",
        "Accept-Language": "en-GB",
      },
    }),
  );
});

it("rejects invalid or incomplete catalogues before deletion reconciliation", async () => {
  const invalid = new CatalogueClient(
    config,
    vi.fn(
      async () =>
        new Response("<broken>", {
          headers: { "Content-Type": "application/rdf+xml" },
        }),
    ),
  );
  await expect(
    invalid.listDeletedDatasetIds(["https://example/known"]),
  ).rejects.toThrow("Invalid RDF catalogue");

  const referenceOnly = new CatalogueClient(
    config,
    vi.fn(
      async () =>
        new Response(
          `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcat="http://www.w3.org/ns/dcat#"><dcat:Catalog rdf:about="https://example/catalog"><dcat:dataset rdf:resource="https://example/missing"/></dcat:Catalog></rdf:RDF>`,
          { headers: { "Content-Type": "application/rdf+xml" } },
        ),
    ),
  );
  await expect(referenceOnly.listDatasets()).rejects.toThrow(
    "no embedded dataset metadata",
  );
});

it("reports missing datasets and rejects unsuccessful requests", async () => {
  const missing = new CatalogueClient(
    config,
    vi.fn(
      async () =>
        new Response(catalogue, {
          headers: { "Content-Type": "application/rdf+xml" },
        }),
    ),
  );
  await expect(
    missing.getDataset("https://example/missing"),
  ).rejects.toMatchObject({
    statusCode: 404,
  });

  const unavailable = new CatalogueClient(
    config,
    vi.fn(async () => new Response("unavailable", { status: 503 })),
  );
  await expect(unavailable.listDatasets()).rejects.toMatchObject({
    kind: "http",
    statusCode: 502,
  });
});

describe("metadata profile filter", () => {
  const twoDatasets = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcat="http://www.w3.org/ns/dcat#"><dcat:Catalog rdf:about="https://example/catalog"><dcat:dataset rdf:resource="https://example/a"/><dcat:dataset rdf:resource="https://example/b"/></dcat:Catalog><dcat:Dataset rdf:about="https://example/a"/><dcat:Dataset rdf:about="https://example/b"/></rdf:RDF>`;
  const profileConfig = {
    ...config,
    metadataProfiles: ["healthdcat_r8"],
    apiUrl: "https://ckan.example",
  };
  const rdf = () =>
    new Response(twoDatasets, {
      headers: { "Content-Type": "application/rdf+xml" },
    });

  /** CKAN: "b" has the profile; "a" is indexed with another one, if at all. */
  const ckan = (aIndexed: boolean) =>
    vi.fn<typeof fetch>(async (url) => {
      if (!String(url).includes("package_search")) return rdf();
      const fq = (url as URL).searchParams.get("fq")!;
      const results = fq.startsWith("metadata_profile")
        ? [{ id: "2", uri: "https://example/b" }]
        : fq.includes("metadata_profile") || !aIndexed
          ? []
          : [{ id: "1", uri: "https://example/a" }];
      return Response.json({
        success: true,
        result: { count: results.length, results },
      });
    });

  it("keeps only the datasets the profile search finds", async () => {
    const client = new CatalogueClient(profileConfig, ckan(true));
    expect(
      (await client.listDatasets()).map((dataset) => dataset.datasetId),
    ).toEqual(["https://example/b"]);
    expect(await client.listDeletedDatasetIds(["https://example/a"])).toEqual([
      "https://example/a",
    ]);
    expect(client.deferredDeletions).toEqual([]);
    await expect(client.getDataset("https://example/a")).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("puts off deleting a dataset the CKAN index does not hold yet", async () => {
    const client = new CatalogueClient(profileConfig, ckan(false));
    await client.listDatasets();
    expect(
      await client.listDeletedDatasetIds([
        "https://example/a",
        "https://example/gone",
      ]),
    ).toEqual(["https://example/gone"]);
    expect(client.deferredDeletions).toEqual([
      {
        datasetId: "https://example/a",
        reason: expect.stringContaining("not yet in the CKAN search index"),
      },
    ]);
  });

  it("deletes a dataset absent from the RDF without asking CKAN", async () => {
    const fetchImpl = ckan(true);
    const client = new CatalogueClient(profileConfig, fetchImpl);
    await client.listDatasets();
    const calls = fetchImpl.mock.calls.length;
    expect(
      await client.listDeletedDatasetIds(["https://example/gone"]),
    ).toEqual(["https://example/gone"]);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it("keeps the cause of an unexpected search failure", async () => {
    const client = new CatalogueClient(
      { ...profileConfig, apiUrl: "not a url" },
      ckan(true),
    );
    await expect(client.listDatasets()).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(
        /^Profile search failed unexpectedly: .*URL/,
      ),
    });
  });

  it("fails instead of treating a failed search as no matches", async () => {
    const client = new CatalogueClient(
      profileConfig,
      vi.fn<typeof fetch>(async (url) =>
        String(url).includes("package_search")
          ? new Response("down", { status: 503 })
          : rdf(),
      ),
    );
    await expect(
      client.listDeletedDatasetIds(["https://example/a"]),
    ).rejects.toMatchObject({ kind: "http", statusCode: 502 });
  });

  it("does not search when no profile is set", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => rdf());
    await new CatalogueClient(
      { ...config, apiUrl: "https://ckan.example" },
      fetchImpl,
    ).listDatasets();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
