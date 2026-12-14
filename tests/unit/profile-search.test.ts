// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import {
  confirmProfileExclusions,
  INDEX_CHECK_BATCH_SIZE,
  keepProfileDatasets,
  PROFILE_SEARCH_PAGE_SIZE,
  searchProfileDatasets,
} from "../../src/catalogue/profile-search.js";

const apiUrl = "https://ckan.example";
const page = (count: number, results: unknown[]) =>
  Response.json({ success: true, result: { count, results } });
const options = (fetchImpl: typeof fetch, extra = {}) => ({
  apiUrl,
  profiles: ["healthdcat_r8"],
  requestTimeoutMs: 100,
  fetchImpl,
  ...extra,
});
const fq = (call: unknown[]) => (call[0] as URL).searchParams.get("fq");

describe("searchProfileDatasets", () => {
  it("filters package_search on the profiles and reads id and uri", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      page(2, [
        { id: "1", uri: "https://source.example/dataset/a" },
        { id: "2" },
      ]),
    );
    expect(
      await searchProfileDatasets(
        options(fetchImpl, { profiles: ["healthdcat_r8", "healthdcat_r9"] }),
      ),
    ).toEqual([
      { id: "1", uri: "https://source.example/dataset/a" },
      { id: "2" },
    ]);
    const url = fetchImpl.mock.calls[0]![0] as URL;
    expect(url.origin + url.pathname).toBe(
      "https://ckan.example/api/3/action/package_search",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      fq: 'metadata_profile:("healthdcat_r8" OR "healthdcat_r9")',
      fl: "id,uri",
      sort: "id asc",
      rows: String(PROFILE_SEARCH_PAGE_SIZE),
      start: "0",
    });
  });

  it("keeps a path in the base URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page(0, []));
    await searchProfileDatasets(
      options(fetchImpl, { apiUrl: "https://host.example/ckan" }),
    );
    expect((fetchImpl.mock.calls[0]![0] as URL).pathname).toBe(
      "/ckan/api/3/action/package_search",
    );
  });

  it("reads every page until the count is reached", async () => {
    const first = Array.from({ length: PROFILE_SEARCH_PAGE_SIZE }, (_, i) => ({
      id: `d${i}`,
    }));
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(PROFILE_SEARCH_PAGE_SIZE + 1, first))
      .mockResolvedValueOnce(
        page(PROFILE_SEARCH_PAGE_SIZE + 1, [{ id: "last" }]),
      );
    const found = await searchProfileDatasets(options(fetchImpl));
    expect(found).toHaveLength(PROFILE_SEARCH_PAGE_SIZE + 1);
    expect((fetchImpl.mock.calls[1]![0] as URL).searchParams.get("start")).toBe(
      String(PROFILE_SEARCH_PAGE_SIZE),
    );
  });

  it("fails when the pages end before the count", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(3, [{ id: "a" }]))
      .mockResolvedValueOnce(page(3, []));
    await expect(
      searchProfileDatasets(options(fetchImpl)),
    ).rejects.toMatchObject({ kind: "protocol" });
  });

  it("fails when the count changes between pages", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(2, [{ id: "a" }]))
      .mockResolvedValueOnce(page(3, [{ id: "b" }]));
    await expect(searchProfileDatasets(options(fetchImpl))).rejects.toThrow(
      /index changed during the profile search/,
    );
  });

  it("fails when a shifted page repeats a dataset instead of listing a new one", async () => {
    // A dataset indexed between the pages pushes "b" onto page 2 again, so
    // "c" is never returned although the count is unchanged.
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(3, [{ id: "a" }, { id: "b" }]))
      .mockResolvedValueOnce(page(3, [{ id: "b" }]));
    await expect(searchProfileDatasets(options(fetchImpl))).rejects.toThrow(
      /2 distinct datasets but CKAN counted 3/,
    );
  });

  it.each([
    ["an HTTP error", new Response("down", { status: 500 }), "http", 502],
    ["rate limiting", new Response("slow down", { status: 429 }), "http", 503],
    ["invalid JSON", new Response("<html>"), "protocol", 502],
    [
      "success false",
      Response.json({ success: false, error: {} }),
      "protocol",
      502,
    ],
    [
      "a result without an id",
      Response.json({ success: true, result: { count: 1, results: [{}] } }),
      "protocol",
      502,
    ],
  ])("rejects %s", async (_, response, kind, statusCode) => {
    await expect(
      searchProfileDatasets(options(async () => response)),
    ).rejects.toMatchObject({ kind, statusCode });
  });

  it("reports network failures with their cause, and timeouts", async () => {
    await expect(
      searchProfileDatasets(
        options(async () => {
          throw new TypeError("fetch failed", {
            cause: new Error("getaddrinfo ENOTFOUND ckan.example"),
          });
        }),
      ),
    ).rejects.toMatchObject({
      kind: "network",
      statusCode: 502,
      message:
        "Profile search failed: fetch failed (getaddrinfo ENOTFOUND ckan.example)",
    });
    await expect(
      searchProfileDatasets(
        options(
          (_: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) =>
              init!.signal!.addEventListener("abort", () =>
                reject(
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
                ),
              ),
            ),
          { requestTimeoutMs: 5 },
        ),
      ),
    ).rejects.toMatchObject({ kind: "timeout", statusCode: 504 });
  });
});

describe("confirmProfileExclusions", () => {
  const notIndexed = "https://source.example/ds/new";
  const otherProfile = "https://source.example/ds/r7";
  const missedByPaging = "https://source.example/ds/r8";

  it("confirms only datasets the index holds with another profile", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      (url as URL).searchParams.get("fq")!.includes("metadata_profile")
        ? page(1, [{ id: "3", uri: missedByPaging }])
        : page(2, [
            { id: "2", uri: otherProfile },
            { id: "3", uri: missedByPaging },
          ]),
    );
    const { confirmed, deferred } = await confirmProfileExclusions(
      options(fetchImpl),
      [notIndexed, otherProfile, missedByPaging],
    );
    expect(confirmed).toEqual([otherProfile]);
    expect(deferred).toEqual([
      {
        datasetId: notIndexed,
        reason: expect.stringContaining("not yet in the CKAN search index"),
      },
      {
        datasetId: missedByPaging,
        reason: expect.stringContaining("the profile search missed it"),
      },
    ]);
    expect(fetchImpl.mock.calls.map(fq)).toEqual([
      `(uri:"${notIndexed}" OR uri:"${otherProfile}" OR uri:"${missedByPaging}")`,
      `(uri:"${notIndexed}" OR uri:"${otherProfile}" OR uri:"${missedByPaging}") AND metadata_profile:("healthdcat_r8")`,
    ]);
  });

  it("looks up a CKAN /dataset/{id} URI by id too, and escapes quotes", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page(0, []));
    await confirmProfileExclusions(options(fetchImpl), [
      "https://ckan.example/dataset/abc",
      'https://source.example/x"y',
    ]);
    expect(fq(fetchImpl.mock.calls[0]!)).toBe(
      '((uri:"https://ckan.example/dataset/abc" OR id:"abc") OR uri:"https://source.example/x\\"y")',
    );
  });

  it("checks datasets in batches", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page(0, []));
    const ids = Array.from(
      { length: INDEX_CHECK_BATCH_SIZE + 1 },
      (_, i) => `https://source.example/d${i}`,
    );
    const { deferred } = await confirmProfileExclusions(
      options(fetchImpl),
      ids,
    );
    expect(deferred).toHaveLength(ids.length);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

describe("keepProfileDatasets", () => {
  const dataset = (datasetId: string) => ({ datasetId, rdf: "" });

  it("matches by uri, or by the CKAN /dataset/{id} URI without one", () => {
    const kept = keepProfileDatasets(
      [
        dataset("https://source.example/dataset/harvested"),
        dataset("https://ckan.example/dataset/local-id"),
        dataset("https://source.example/dataset/other"),
      ],
      [
        { id: "x", uri: "https://source.example/dataset/harvested" },
        { id: "local-id" },
      ],
    );
    expect(kept.map((d) => d.datasetId)).toEqual([
      "https://source.example/dataset/harvested",
      "https://ckan.example/dataset/local-id",
    ]);
  });

  it("does not match a harvested dataset by its CKAN id", () => {
    expect(
      keepProfileDatasets(
        [dataset("https://ckan.example/dataset/x")],
        [{ id: "x", uri: "https://source.example/dataset/harvested" }],
      ),
    ).toEqual([]);
  });
});
