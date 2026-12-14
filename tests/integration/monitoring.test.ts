// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { Script } from "node:vm";
import { buildApp } from "../../src/app.js";
import { dashboardJs } from "../../src/api/dashboard-page.js";

const token = "operator-test-token-at-least-32-characters";
const config: any = {
  controlApiToken: token,
  dispatcher: {
    baseUrl: "https://dispatcher.example",
    apiKey: "private-dispatcher-key",
  },
  catalogue: { url: "https://catalogue.example/catalog.rdf" },
  sync: { enabled: false },
};
function setup() {
  const states: any = {
    listRecent: vi.fn(async () => [
      {
        datasetId: "<script>bad</script>",
        sourceSystem: "catalogue",
        status: "delivered",
      },
    ]),
    statusCounts: vi.fn(async () => ({ delivered: 1 })),
    listByStatuses: vi.fn(async () => []),
    get: vi.fn(async () => null),
    withDatasetLock: vi.fn(),
  };
  const runs: any = {
    latestValidationReports: vi.fn(async () => []),
    listRecent: vi.fn(async () => [
      {
        runId: "run-1",
        status: "completed",
        datasetsFailed: 1,
        reports: [{ datasetId: "broken", error: "Rejected" }],
      },
    ]),
    create: vi.fn(),
    healthSnapshot: vi.fn(async () => ({
      active: null,
      lastCompleted: null,
      latest: null,
    })),
  };
  const fetchImpl = vi.fn();
  return { states, runs, fetchImpl };
}

describe("Read-only monitoring", () => {
  it("serves a self-contained dashboard with scripts restricted to the same origin", async () => {
    const { states, runs, fetchImpl } = setup();
    const app = await buildApp(config, states, fetchImpl as any, runs);
    try {
      const response = await app.inject("/");
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-security-policy"]).toContain(
        "script-src 'self'",
      );
      expect(response.body).toContain("Read-only access");
      expect(response.body).not.toContain(token);
      expect(response.body).not.toContain("private-dispatcher-key");
      expect(
        (await app.inject("/dashboard.js")).headers["content-type"],
      ).toContain("application/javascript");
      expect((await app.inject("/dashboard.css")).statusCode).toBe(200);
      expect(() => new Script(dashboardJs)).not.toThrow();
      expect(dashboardJs).not.toMatch(/innerHTML|localStorage|method\s*:/);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("reads paginated states and history without side effects", async () => {
    const { states, runs, fetchImpl } = setup();
    states.listRecent.mockResolvedValue(
      Array.from({ length: 26 }, (_, i) => ({
        datasetId: String(i),
        sourceSystem: "catalogue",
      })),
    );
    runs.listRecent.mockResolvedValue(
      Array.from({ length: 11 }, (_, i) => ({ runId: String(i) })),
    );
    const app = await buildApp(config, states, fetchImpl as any, runs);
    try {
      const response = await app.inject(
        "/api/v1/monitoring?stateOffset=25&runOffset=10&status=failed",
      );
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json();
      expect(body.deliveries).toHaveLength(25);
      expect(body.runs).toHaveLength(10);
      expect(body.hasMoreDeliveries).toBe(true);
      expect(body.hasMoreRuns).toBe(true);
      expect(body.counts).toEqual({ delivered: 1 });
      expect(states.listRecent).toHaveBeenCalledWith(26, 25, "failed");
      expect(runs.listRecent).toHaveBeenCalledWith(11, 10);
      expect(states.withDatasetLock).not.toHaveBeenCalled();
      expect(runs.create).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(
        (await app.inject("/api/v1/monitoring?stateOffset=-1")).statusCode,
      ).toBe(400);
      expect(
        (await app.inject("/api/v1/monitoring?status=invalid")).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["POST", "/api/v1/sync"],
    ["POST", "/api/v1/sync/dataset/dataset-1?mode=validate"],
  ])(
    "rejects unauthenticated %s %s before any side effects",
    async (method, url) => {
      const { states, runs, fetchImpl } = setup();
      const app = await buildApp(config, states, fetchImpl as any, runs);
      try {
        for (const headers of [{}, { authorization: "Bearer wrong" }]) {
          const response = await app.inject({
            method: method as any,
            url,
            headers,
          });
          expect(response.statusCode).toBe(401);
        }
        expect(states.withDatasetLock).not.toHaveBeenCalled();
        expect(runs.create).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it("allows authorized operator requests and disables controls when no token is configured", async () => {
    const { states, runs, fetchImpl } = setup();
    const app = await buildApp(config, states, fetchImpl as any, runs);
    const disabled = await buildApp(
      { ...config, controlApiToken: undefined },
      states,
      fetchImpl as any,
      runs,
    );
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/sync?mode=invalid",
        headers: { authorization: "Bearer " + token },
      });
      expect(response.statusCode).toBe(400); // Passed auth; rejected by query validation.
      expect(runs.create).not.toHaveBeenCalled();
      expect(
        (await disabled.inject({ method: "POST", url: "/api/v1/sync" }))
          .statusCode,
      ).toBe(503);
      expect((await disabled.inject("/api/v1/monitoring")).statusCode).toBe(
        200,
      );
    } finally {
      await app.close();
      await disabled.close();
    }
  });
});

it("groups delivery counts, reports sync health and lists deliveries needing attention", async () => {
  const { states, runs, fetchImpl } = setup();
  states.statusCounts.mockResolvedValue({
    delivered: 5,
    pending: 1,
    WAITING_FOR_RETRY: 2,
    ACKNOWLEDGED: 1,
    updating: 1,
    failed: 1,
    uncertain: 1,
    SEND_FAILURE: 1,
  });
  states.listByStatuses.mockResolvedValue([
    {
      datasetId: "https://example.org/d1",
      sourceSystem: "catalogue",
      status: "uncertain",
      operation: "create",
      retryCount: 1,
      lastError: "National Dispatcher request timed out",
      lastAttemptedAt: new Date(),
      checksum: "secret-checksum",
    },
  ]);
  const completedAt = new Date(Date.now() - 5 * 60000);
  runs.healthSnapshot.mockResolvedValue({
    active: null,
    lastCompleted: {
      runId: "done",
      status: "completed",
      mode: "sync_only",
      startedAt: completedAt,
      completedAt,
      datasetsFailed: 0,
      datasetsInFlight: 2,
      error: null,
      reports: [],
    },
    latest: null,
  });
  const app = await buildApp(
    { ...config, sync: { enabled: false, schedule: "*/15 * * * *" } },
    states,
    fetchImpl as any,
    runs,
  );
  try {
    const body = (await app.inject("/api/v1/monitoring")).json();
    expect(body.summary).toEqual({
      total: 13,
      delivered: 5,
      inProgress: 5,
      awaitingDomibus: 3,
      attention: 3,
    });
    expect(states.listByStatuses).toHaveBeenCalledWith(
      ["uncertain", "failed", "SEND_FAILURE", "NOT_FOUND", "DELETED"],
      10,
    );
    expect(body.attention.total).toBe(3);
    expect(body.attention.items).toEqual([
      expect.objectContaining({
        datasetId: "https://example.org/d1",
        sourceSystem: "catalogue",
        status: "uncertain",
        action: expect.stringContaining("not retried automatically"),
      }),
    ]);
    expect(body.attention.items[0]).not.toHaveProperty("checksum");
    expect(body.health).toMatchObject({
      scheduling: { enabled: false, nextRunAt: null },
      activeRun: null,
      lastCompletedRun: { runId: "done", datasetsInFlight: 2 },
      overdue: false,
    });
    expect(body.health.lastCompletedRun).not.toHaveProperty("reports");
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("looks up one catalogue dataset's delivery state without side effects", async () => {
  const { states, runs, fetchImpl } = setup();
  const catalogue = {
    get: vi.fn(async (id: string) =>
      id === "https://catalogue.example/dataset/1"
        ? {
            datasetId: id,
            sourceSystem: "catalogue",
            status: "delivered",
            centralPlatformObjectId: "central-1",
          }
        : null,
    ),
  };
  states.forSource = vi.fn(() => catalogue);
  const app = await buildApp(config, states, fetchImpl as any, runs);
  try {
    const found = await app.inject(
      `/api/v1/datasets/${encodeURIComponent("https://catalogue.example/dataset/1")}/status`,
    );
    expect(found.statusCode).toBe(200);
    expect(found.headers["cache-control"]).toBe("no-store");
    expect(found.json()).toMatchObject({
      datasetId: "https://catalogue.example/dataset/1",
      sourceSystem: "catalogue",
      status: "delivered",
      centralPlatformObjectId: "central-1",
    });
    expect(states.forSource).toHaveBeenCalledWith("catalogue");

    const missing = await app.inject("/api/v1/datasets/unknown/status");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "not_found" });

    expect(states.withDatasetLock).not.toHaveBeenCalled();
    expect(runs.create).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("reports the configured catalogue filters for the dashboard", async () => {
  const { states, runs, fetchImpl } = setup();
  const compliant = "http://data.gdi.eu/core/p2/1MGCompliant";
  const filtered = await buildApp(
    {
      ...config,
      catalogue: {
        ...config.catalogue,
        conformsTo: [compliant],
        metadataProfiles: ["healthdcat_r8"],
        apiUrl: "https://catalogue.example",
      },
    },
    states,
    fetchImpl as any,
    runs,
  );
  const unfiltered = await buildApp(config, states, fetchImpl as any, runs);
  try {
    expect(
      (await filtered.inject("/api/v1/monitoring")).json().catalogueFilters,
    ).toEqual({ conformsTo: [compliant], metadataProfiles: ["healthdcat_r8"] });
    expect(
      (await unfiltered.inject("/api/v1/monitoring")).json().catalogueFilters,
    ).toEqual({ conformsTo: [], metadataProfiles: [] });
  } finally {
    await filtered.close();
    await unfiltered.close();
  }
});
