// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end reconciliation: real catalogue parsing, orchestrator and delivery
 * service against an in-memory state store and a stub dispatcher.
 */
import { describe, expect, it, vi } from "vitest";
import { CatalogueClient } from "../../src/catalogue/catalogue-client.js";
import { SyncOrchestrator } from "../../src/application/sync-orchestrator.js";
import { InvalidRunOptionsError } from "../../src/application/run-options.js";
import type { RunOptions } from "../../src/application/run-options.js";
import type { CatalogueConfig } from "../../src/config/config.js";

const CATALOGUE_URL = "https://catalogue.example/catalogue";
const head = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcat="http://www.w3.org/ns/dcat#" xmlns:dct="http://purl.org/dc/terms/">`;

type Dataset = {
  id: string;
  title: string;
  reversed?: boolean;
  conformsTo?: string[];
};
function catalogueRdf(datasets: Dataset[], catalogue = "https://ex.lu/cat") {
  const links = datasets
    .map((d) => `<dcat:dataset rdf:resource="${d.id}"/>`)
    .join("");
  const bodies = datasets
    .map(({ id, title, reversed, conformsTo = [] }) => {
      const props = [
        `<dct:title>${title}</dct:title>`,
        `<dct:publisher><dct:Agent><dct:identifier>pub</dct:identifier></dct:Agent></dct:publisher>`,
        ...conformsTo.map((uri) => `<dct:conformsTo rdf:resource="${uri}"/>`),
      ];
      if (reversed) props.reverse();
      return `<dcat:Dataset rdf:about="${id}">${props.join("")}</dcat:Dataset>`;
    })
    .join("");
  return `${head}<dcat:Catalog rdf:about="${catalogue}">${links}</dcat:Catalog>${bodies}</rdf:RDF>`;
}

function harness() {
  let body = "";
  // Mutable so a test can change DATASET_CONFORMS_TO between runs while the
  // stored delivery state is kept, as on a restart with new configuration.
  const catalogueConfig: CatalogueConfig = {
    url: CATALOGUE_URL,
    acceptLanguage: "en-GB",
    requestTimeoutMs: 1000,
  };
  const fetchImpl = vi.fn(
    async () =>
      new Response(body, {
        headers: { "content-type": "application/rdf+xml" },
      }),
  ) as unknown as typeof fetch;
  const rows = new Map<string, any>();
  const repository: any = {
    forSource: () => repository,
    withDatasetLock: async (_id: string, work: (repo: any) => unknown) =>
      work(repository),
    get: async (id: string) => rows.get(id) ?? null,
    save: async (id: string, update: any) => {
      const fields = { ...update };
      delete fields.incrementRetry;
      delete fields.successful;
      const row = { datasetId: id, ...rows.get(id), ...fields };
      rows.set(id, row);
      return row;
    },
    remove: async (id: string) => void rows.delete(id),
    listDatasetIds: async () => [...rows.keys()],
  };
  let objectIds = 0;
  const dispatcher: any = {
    create: vi.fn(async () => "db-create"),
    update: vi.fn(async () => "db-update"),
    delete: vi.fn(async () => ({
      databaseId: "db-delete",
      alreadyGone: false,
    })),
    track: vi.fn(async (id: string) => `corr-${id}`),
    verify: vi.fn(async () => `central-${++objectIds}`),
  };
  const runs: any = {
    create: vi.fn(async (runId: string) => ({ runId, status: "queued" })),
    setRunning: vi.fn(),
    withSyncLock: async (work: () => Promise<void>) => {
      await work();
      return true;
    },
    finish: vi.fn(),
  };
  const orchestrator = new SyncOrchestrator(
    new CatalogueClient(catalogueConfig, fetchImpl),
    repository,
    runs,
    dispatcher,
  );
  const sync = async (catalogue: string, options: RunOptions = {}) => {
    body = catalogue;
    runs.finish.mockClear();
    for (const fn of Object.values(dispatcher) as any[]) fn.mockClear();
    await orchestrator.trigger(undefined, options);
    await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());
    const [, status, counts, error] = runs.finish.mock.calls[0];
    return { status, counts, error };
  };
  return { sync, rows, dispatcher, orchestrator, catalogueConfig };
}

const A = { id: "https://ex.lu/ds/a", title: "A" };
const B = { id: "https://ex.lu/ds/b", title: "B" };

async function withTwoDelivered() {
  const h = harness();
  const first = await h.sync(catalogueRdf([A, B]));
  expect(first).toMatchObject({
    status: "completed",
    counts: { datasetsCreated: 2 },
  });
  return h;
}

describe("catalogue reconciliation", () => {
  it("blocks a wrong link that returns an empty catalogue before touching anything", async () => {
    const { sync, rows, dispatcher } = await withTwoDelivered();

    const run = await sync(catalogueRdf([], "https://other.example/cat"));

    expect(run.status).toBe("failed");
    expect(run.error).toContain("lists no datasets");
    expect(dispatcher.delete).not.toHaveBeenCalled();
    expect([...rows.keys()]).toEqual([A.id, B.id]);
  });

  it("blocks a wrong link to another catalogue before creating its datasets", async () => {
    const { sync, rows, dispatcher } = await withTwoDelivered();

    const run = await sync(
      catalogueRdf(
        [{ id: "https://other.example/ds/x", title: "X" }],
        "https://other.example/cat",
      ),
    );

    expect(run.status).toBe("failed");
    expect(run.error).toContain("Refusing to delete 2 of 2");
    expect(dispatcher.create).not.toHaveBeenCalled();
    expect(dispatcher.delete).not.toHaveBeenCalled();
    expect(rows.size).toBe(2);
  });

  it("deletes everything when the run explicitly allows it", async () => {
    const { sync, rows, dispatcher } = await withTwoDelivered();

    const run = await sync(catalogueRdf([]), { allowMassDelete: true });

    expect(run).toMatchObject({
      status: "completed",
      counts: { datasetsDeleted: 2 },
    });
    expect(dispatcher.delete).toHaveBeenCalledTimes(2);
    expect(rows.size).toBe(0);
  });

  it("rejects allowMassDelete outside a full synchronization", async () => {
    const { orchestrator } = harness();
    await expect(
      orchestrator.trigger(undefined, {
        operationMode: "validate_only",
        allowMassDelete: true,
      }),
    ).rejects.toBeInstanceOf(InvalidRunOptionsError);
    await expect(
      orchestrator.trigger(A.id, { allowMassDelete: true }),
    ).rejects.toBeInstanceOf(InvalidRunOptionsError);
  });

  it("deletes only the dataset removed from the catalogue (1 of 2)", async () => {
    const { sync, rows, dispatcher } = await withTwoDelivered();
    const centralB = rows.get(B.id).centralPlatformObjectId;

    const run = await sync(catalogueRdf([A]));

    expect(run).toMatchObject({
      status: "completed",
      counts: { datasetsDeleted: 1, datasetsSkipped: 1, datasetsUpdated: 0 },
    });
    expect(dispatcher.delete).toHaveBeenCalledExactlyOnceWith(centralB);
    expect(dispatcher.verify).toHaveBeenCalledWith("corr-db-delete", "delete");
    expect([...rows.keys()]).toEqual([A.id]);
  });

  it("updates only the changed dataset (1 of 2)", async () => {
    const { sync, rows, dispatcher } = await withTwoDelivered();
    const centralB = rows.get(B.id).centralPlatformObjectId;

    const run = await sync(catalogueRdf([A, { ...B, title: "B changed" }]));

    expect(run).toMatchObject({
      status: "completed",
      counts: { datasetsUpdated: 1, datasetsSkipped: 1, datasetsDeleted: 0 },
    });
    expect(dispatcher.update).toHaveBeenCalledExactlyOnceWith(
      centralB,
      expect.stringContaining("B changed"),
    );
  });

  it("does not resend a dataset whose triples only changed order", async () => {
    const { sync, dispatcher } = await withTwoDelivered();

    const run = await sync(catalogueRdf([{ ...A, reversed: true }, B]));

    expect(run.counts).toMatchObject({ datasetsSkipped: 2 });
    expect(dispatcher.update).not.toHaveBeenCalled();
  });
});

describe("DATASET_CONFORMS_TO filter", () => {
  const COMPLIANT = "http://data.gdi.eu/core/p2/1MGCompliant";
  const COHORT = "http://data.gdi.eu/core/p2/1MGCohort";
  const C = { id: "https://ex.lu/ds/c", title: "C" };
  const D = { id: "https://ex.lu/ds/d", title: "D" };

  it("delivers only datasets that conform to at least one standard", async () => {
    const { sync, rows, dispatcher, catalogueConfig } = harness();
    catalogueConfig.conformsTo = [COMPLIANT, COHORT];

    const run = await sync(
      catalogueRdf([
        { ...A, conformsTo: [COMPLIANT] },
        { ...B, conformsTo: [COHORT] },
        { ...C, conformsTo: [COMPLIANT, COHORT] },
        D,
      ]),
    );

    expect(run).toMatchObject({
      status: "completed",
      counts: { datasetsCreated: 3 },
    });
    expect(dispatcher.create).toHaveBeenCalledTimes(3);
    expect([...rows.keys()]).toEqual([A.id, B.id, C.id]);
  });

  it("deletes a delivered dataset that no longer passes the filter", async () => {
    const { sync, rows, dispatcher, catalogueConfig } = harness();
    catalogueConfig.conformsTo = [COMPLIANT, COHORT];
    await sync(
      catalogueRdf([
        { ...A, conformsTo: [COMPLIANT] },
        { ...B, conformsTo: [COHORT] },
      ]),
    );
    const centralB = rows.get(B.id).centralPlatformObjectId;

    const run = await sync(
      catalogueRdf([{ ...A, conformsTo: [COMPLIANT] }, B]),
    );

    expect(run).toMatchObject({
      status: "completed",
      counts: { datasetsDeleted: 1, datasetsSkipped: 1 },
    });
    expect(dispatcher.delete).toHaveBeenCalledExactlyOnceWith(centralB);
    expect([...rows.keys()]).toEqual([A.id]);
  });

  it("applies the delete limit when the filter is first turned on, until allowMassDelete", async () => {
    const { sync, rows, dispatcher, catalogueConfig } = harness();
    const catalogue = catalogueRdf([{ ...A, conformsTo: [COMPLIANT] }, B, C]);
    expect((await sync(catalogue)).counts).toMatchObject({
      datasetsCreated: 3,
    });

    catalogueConfig.conformsTo = [COMPLIANT, COHORT];
    const blocked = await sync(catalogue);

    expect(blocked.status).toBe("failed");
    expect(blocked.error).toContain("Refusing to delete 2 of 3");
    expect(blocked.error).toContain("DATASET_CONFORMS_TO");
    expect(dispatcher.create).not.toHaveBeenCalled();
    expect(dispatcher.update).not.toHaveBeenCalled();
    expect(dispatcher.delete).not.toHaveBeenCalled();
    expect(rows.size).toBe(3);

    const cleanup = await sync(catalogue, { allowMassDelete: true });

    expect(cleanup).toMatchObject({
      status: "completed",
      counts: { datasetsDeleted: 2, datasetsSkipped: 1 },
    });
    expect([...rows.keys()]).toEqual([A.id]);
  });
});
