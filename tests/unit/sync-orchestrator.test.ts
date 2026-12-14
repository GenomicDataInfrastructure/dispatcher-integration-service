// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { MetadataValidator } from "../../src/validation/metadata-validator.js";
import { DatasetDeliveryService } from "../../src/application/dataset-delivery-service.js";
import { describe, expect, it, vi } from "vitest";
import { DispatcherError } from "../../src/dispatcher/national-dispatcher-client.js";
import {
  SyncAlreadyRunningError,
  SyncOrchestrator,
} from "../../src/application/sync-orchestrator.js";

describe("SyncOrchestrator", () => {
  it("does not delete stored datasets when the catalogue RDF endpoint fails", async () => {
    const runs: any = {
      create: vi.fn(async (runId: string) => ({ runId, status: "queued" })),
      setRunning: vi.fn(),
      withSyncLock: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      finish: vi.fn(),
    };
    const repository = { listDatasetIds: vi.fn(async () => ["kept"]) };
    const catalogue = {
      listDatasets: vi.fn(async () => {
        throw new Error("Catalogue returned HTTP 503");
      }),
      listDeletedDatasetIds: vi.fn(async () => ["kept"]),
    };
    const dispatcher = { create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    const orchestrator = new SyncOrchestrator(
      catalogue as any,
      { forSource: vi.fn(() => repository) } as any,
      runs,
      dispatcher as any,
    );

    await orchestrator.trigger();
    await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());

    expect(catalogue.listDeletedDatasetIds).not.toHaveBeenCalled();
    expect(dispatcher.delete).not.toHaveBeenCalled();
    expect(runs.finish).toHaveBeenCalledWith(
      expect.any(String),
      "failed",
      expect.objectContaining({ datasetsDeleted: 0 }),
      "Catalogue returned HTTP 503",
      [],
    );
  });

  it("deletes only the dataset removed from a complete catalogue and updates changed RDF", async () => {
    const runs: any = {
      create: vi.fn(async (runId: string) => ({ runId, status: "queued" })),
      setRunning: vi.fn(),
      withSyncLock: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      finish: vi.fn(),
    };
    const state = { listDatasetIds: vi.fn(async () => ["kept", "removed"]) };
    const catalogue = {
      listDatasets: vi.fn(async () => [
        { datasetId: "kept", rdf: "<dataset>changed</dataset>" },
      ]),
      listDeletedDatasetIds: vi.fn(async (knownIds: string[]) =>
        knownIds.filter((id) => id === "removed"),
      ),
    };
    const dispatcher = { create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    const remove = vi
      .spyOn(DatasetDeliveryService.prototype, "delete")
      .mockResolvedValue({ deleted: true });
    const repository = {
      listDatasetIds: state.listDatasetIds,
      withDatasetLock: async (_id: string, work: (repo: any) => unknown) =>
        work(repository),
      get: vi.fn(async (id: string) =>
        id === "kept"
          ? {
              datasetId: "kept",
              checksum: "previous-checksum",
              status: "delivered",
              centralPlatformObjectId: "central-kept",
            }
          : {
              datasetId: id,
              status: "delivered",
              centralPlatformObjectId: "central-removed",
            },
      ),
      save: vi.fn(async (_id: string, update: any) => ({
        datasetId: "kept",
        retryCount: 0,
        ...update,
      })),
      remove: vi.fn(async () => undefined),
    };
    dispatcher.update = vi.fn(async () => "db-update");
    dispatcher.delete = vi.fn(async () => ({
      databaseId: "db-delete",
      alreadyGone: false,
    }));
    (dispatcher as any).track = vi.fn(async () => "corr");
    (dispatcher as any).verify = vi.fn(async () => "central-kept");
    const states = { forSource: vi.fn(() => repository) };

    try {
      await new SyncOrchestrator(
        catalogue as any,
        states as any,
        runs,
        dispatcher as any,
      ).trigger();
      await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());

      expect(dispatcher.update).toHaveBeenCalledWith(
        "central-kept",
        "<dataset>changed</dataset>",
      );
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith("removed");
      expect(runs.finish).toHaveBeenCalledWith(
        expect.any(String),
        "completed",
        expect.objectContaining({ datasetsUpdated: 1, datasetsDeleted: 1 }),
        null,
        [],
      );
    } finally {
      remove.mockRestore();
    }
  });

  it("prevents overlapping catalogue runs", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const catalogue = { listDatasets: vi.fn(() => blocked.then(() => [])) };
    const runs: any = {
      create: vi.fn(async (runId: string) => ({ runId, status: "queued" })),
      withSyncLock: vi.fn(async () => blocked),
      finish: vi.fn(async () => undefined),
    };
    const orchestrator = new SyncOrchestrator(
      catalogue as any,
      {} as any,
      runs,
      {} as any,
    );

    await orchestrator.trigger();
    await expect(orchestrator.trigger()).rejects.toBeInstanceOf(
      SyncAlreadyRunningError,
    );
    release();
  });
});

describe("validation-only sync", () => {
  it("stores per-dataset results without reading or writing delivery state or calling dispatcher", async () => {
    const catalogue = {
      listDatasets: vi.fn(async () => [
        { datasetId: "valid", rdf: "<valid />" },
        { datasetId: "invalid", rdf: "<invalid />" },
        { datasetId: "unavailable", rdf: "<error />" },
      ]),
    };
    const states = { forSource: vi.fn() };
    const dispatcher = { create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    const runs: any = {
      create: vi.fn(async (runId: string) => ({ runId, status: "queued" })),
      setRunning: vi.fn(),
      withSyncLock: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      finish: vi.fn(),
    };
    const validator = {
      validate: vi.fn(async (datasetId: string) => {
        if (datasetId === "unavailable") throw new Error("Validator offline");
        return {
          datasetId,
          conforms: datasetId === "valid",
          profile: "test",
          report: "report",
        };
      }),
    };
    const orchestrator = new SyncOrchestrator(
      catalogue as any,
      states as any,
      runs,
      dispatcher as any,
      validator as any,
    );
    await orchestrator.trigger(undefined, { operationMode: "validate_only" });
    await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());
    expect(runs.create).toHaveBeenCalledWith(
      expect.any(String),
      "validate_only",
      "catalogue",
    );
    expect(runs.finish).toHaveBeenCalledWith(
      expect.any(String),
      "completed",
      expect.objectContaining({
        datasetsSeen: 3,
        datasetsFailed: 2,
        datasetsCreated: 0,
        datasetsUpdated: 0,
        datasetsDeleted: 0,
      }),
      null,
      [
        {
          datasetId: "valid",
          checksum: expect.any(String),
          sourceSystem: "catalogue",
          conforms: true,
          profile: "test",
          report: "report",
        },
        {
          datasetId: "invalid",
          checksum: expect.any(String),
          sourceSystem: "catalogue",
          conforms: false,
          profile: "test",
          report: "report",
        },
        {
          datasetId: "unavailable",
          checksum: expect.any(String),
          sourceSystem: "catalogue",
          error: "Validator offline",
        },
      ],
    );
    expect(states.forSource).not.toHaveBeenCalled();
    for (const call of Object.values(dispatcher))
      expect(call).not.toHaveBeenCalled();
  });

  it("rejects missing validator before creating a run", async () => {
    const runs = { create: vi.fn() };
    const orchestrator = new SyncOrchestrator(
      {} as any,
      {} as any,
      runs as any,
      {} as any,
    );
    await expect(
      orchestrator.trigger(undefined, { operationMode: "validate_only" }),
    ).rejects.toThrow("METADATA_VALIDATOR_URL");
    expect(runs.create).not.toHaveBeenCalled();
  });
});

it("delivers warnings-only datasets without counting validation failures", async () => {
  const synchronize = vi
    .spyOn(DatasetDeliveryService.prototype, "synchronize")
    .mockResolvedValue({
      state: { status: "delivered" } as any,
      operation: "created",
    });
  const runs: any = {
    create: vi.fn(async (runId: string) => ({ runId })),
    setRunning: vi.fn(),
    withSyncLock: vi.fn(async (work: () => Promise<void>) => {
      await work();
      return true;
    }),
    finish: vi.fn(),
  };
  const body = {
    "@context": { sh: "http://www.w3.org/ns/shacl#" },
    "@graph": [
      { "@type": "sh:ValidationReport", "sh:conforms": false },
      {
        "@type": "sh:ValidationResult",
        "sh:resultSeverity": { "@id": "sh:Warning" },
        "sh:resultMessage": "Recommended property missing",
      },
    ],
  };
  const validator = new MetadataValidator(
    "https://validator.example",
    vi.fn(async () => Response.json(body)) as any,
    { mode: "itb", validationType: "public" },
  );
  const catalogue: any = {
    listDatasets: vi.fn(async () => [{ datasetId: "warning", rdf: "<rdf/>" }]),
    listDeletedDatasetIds: vi.fn(async () => []),
  };
  const states: any = {
    forSource: vi.fn(() => ({
      get: vi.fn(async () => null),
      listDatasetIds: vi.fn(async () => []),
    })),
  };
  try {
    await new SyncOrchestrator(
      catalogue,
      states,
      runs,
      {} as any,
      validator,
      "validate_and_sync",
    ).trigger();
    await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());
    expect(synchronize).toHaveBeenCalledWith("warning", "<rdf/>");
    expect(runs.finish).toHaveBeenCalledWith(
      expect.any(String),
      "completed",
      expect.objectContaining({ datasetsCreated: 1, datasetsFailed: 0 }),
      null,
      [expect.objectContaining({ conforms: true, validatorConforms: false })],
    );
  } finally {
    synchronize.mockRestore();
  }
});

describe("in-flight Domibus deliveries", () => {
  function deliveryError(message: string, status: string, inFlight: boolean) {
    const error = new DispatcherError(message, "timeout", 504);
    error.deliveryContext = {
      datasetId: "x",
      status,
      dispatcherDatabaseId: "db-1",
      correlationId: null,
      inFlight,
    };
    return error;
  }

  it("counts datasets still retrying in Domibus as in flight, not failed", async () => {
    const synchronize = vi
      .spyOn(DatasetDeliveryService.prototype, "synchronize")
      .mockImplementation(async (datasetId: string) => {
        if (datasetId === "retrying")
          throw deliveryError(
            "Timed out waiting for dispatcher correlation ID",
            "WAITING_FOR_RETRY",
            true,
          );
        if (datasetId === "broken")
          throw deliveryError("Verification rejected", "failed", false);
        return { state: { status: "delivered" } as any, operation: "created" };
      });
    const remove = vi
      .spyOn(DatasetDeliveryService.prototype, "delete")
      .mockRejectedValue(deliveryError("Tracking timed out", "pending", true));
    const runs: any = {
      create: vi.fn(async (runId: string) => ({ runId })),
      setRunning: vi.fn(),
      withSyncLock: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      finish: vi.fn(),
    };
    const catalogue: any = {
      listDatasets: vi.fn(async () => [
        { datasetId: "ok", rdf: "<ok/>" },
        { datasetId: "retrying", rdf: "<retrying/>" },
        { datasetId: "broken", rdf: "<broken/>" },
      ]),
      listDeletedDatasetIds: vi.fn(async () => ["gone"]),
    };
    const states: any = {
      forSource: vi.fn(() => ({
        listDatasetIds: vi.fn(async () => ["ok", "retrying", "broken", "gone"]),
      })),
    };
    try {
      await new SyncOrchestrator(catalogue, states, runs, {} as any).trigger();
      await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());
      expect(runs.finish).toHaveBeenCalledWith(
        expect.any(String),
        "completed",
        expect.objectContaining({
          datasetsSeen: 3,
          datasetsCreated: 1,
          datasetsFailed: 1,
          datasetsInFlight: 2,
        }),
        null,
        [
          {
            datasetId: "retrying",
            sourceSystem: "catalogue",
            deliveryStatus: "WAITING_FOR_RETRY",
            note: expect.stringContaining("tracking resumes on the next run"),
          },
          {
            datasetId: "broken",
            sourceSystem: "catalogue",
            error: "Verification rejected",
          },
          {
            datasetId: "gone",
            sourceSystem: "catalogue",
            deliveryStatus: "pending",
            note: expect.stringContaining("Tracking timed out"),
          },
        ],
      );
    } finally {
      synchronize.mockRestore();
      remove.mockRestore();
    }
  });
});

it("reports deletions the catalogue put off, and does not delete them", async () => {
  const remove = vi
    .spyOn(DatasetDeliveryService.prototype, "delete")
    .mockResolvedValue(undefined as any);
  const runs: any = {
    create: vi.fn(async (runId: string) => ({ runId })),
    setRunning: vi.fn(),
    withSyncLock: vi.fn(async (work: () => Promise<void>) => {
      await work();
      return true;
    }),
    finish: vi.fn(),
  };
  const catalogue: any = {
    listDatasets: vi.fn(async () => []),
    listDeletedDatasetIds: vi.fn(async () => []),
    deferredDeletions: [
      { datasetId: "lagging", reason: "Deletion deferred: not indexed yet." },
    ],
  };
  const states: any = {
    forSource: vi.fn(() => ({
      listDatasetIds: vi.fn(async () => ["lagging"]),
    })),
  };
  try {
    await new SyncOrchestrator(catalogue, states, runs, {} as any).trigger();
    await vi.waitFor(() => expect(runs.finish).toHaveBeenCalled());
    expect(remove).not.toHaveBeenCalled();
    expect(runs.finish).toHaveBeenCalledWith(
      expect.any(String),
      "completed",
      expect.objectContaining({ datasetsDeleted: 0 }),
      null,
      [
        {
          datasetId: "lagging",
          sourceSystem: "catalogue",
          note: "Deletion deferred: not indexed yet.",
        },
      ],
    );
  } finally {
    remove.mockRestore();
  }
});
