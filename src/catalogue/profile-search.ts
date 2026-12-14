// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import type { MetadataDataset } from "../domain/metadata-dataset.js";

/** Rows per package_search page; CKAN's default ckan.search.rows_max. */
export const PROFILE_SEARCH_PAGE_SIZE = 1000;
/** Datasets looked up per index check request, to keep the URL short. */
export const INDEX_CHECK_BATCH_SIZE = 50;

/** The CKAN field the harvester records a dataset's metadata profile in. */
const PROFILE_FIELD = "metadata_profile";

export type ProfileSearchErrorKind =
  "timeout" | "network" | "http" | "protocol";

export class ProfileSearchError extends Error {
  constructor(
    message: string,
    public readonly kind: ProfileSearchErrorKind,
    public readonly statusCode = 502,
  ) {
    super(message);
  }
}

type SearchedDataset = { id: string; uri?: string };

export type SearchOptions = {
  apiUrl: string;
  profiles: readonly string[];
  requestTimeoutMs: number;
  fetchImpl: typeof fetch;
};

/** Why a deletion the profile filter asked for was put off to a later run. */
export type DeferredDeletion = { datasetId: string; reason: string };

/**
 * The CKAN datasets harvested with one of the profiles, from
 * `package_search?fq=metadata_profile:(...)`, every page.
 */
export function searchProfileDatasets(
  options: SearchOptions,
): Promise<SearchedDataset[]> {
  return searchAll(options, profileQuery(options.profiles));
}

/**
 * Of `datasetIds`, which are present in the RDF but were left out by the
 * profile search, the ones to delete now: those the CKAN index holds with
 * another profile. The others are put off: one the index does not hold yet
 * (it lags behind the RDF after a harvest), or one it holds with a listed
 * profile (the search missed it), must not be deleted on that evidence.
 */
export async function confirmProfileExclusions(
  options: SearchOptions,
  datasetIds: readonly string[],
): Promise<{ confirmed: string[]; deferred: DeferredDeletion[] }> {
  const confirmed: string[] = [];
  const deferred: DeferredDeletion[] = [];
  for (let i = 0; i < datasetIds.length; i += INDEX_CHECK_BATCH_SIZE) {
    const batch = datasetIds.slice(i, i + INDEX_CHECK_BATCH_SIZE);
    const lookup = `(${batch.map(indexTerm).join(" OR ")})`;
    const indexed = matchedIds(batch, await searchAll(options, lookup));
    const withProfile = matchedIds(
      batch,
      await searchAll(
        options,
        `${lookup} AND ${profileQuery(options.profiles)}`,
      ),
    );
    for (const datasetId of batch)
      if (withProfile.has(datasetId))
        deferred.push({
          datasetId,
          reason:
            "Deletion deferred: the CKAN index lists this dataset with a configured metadata profile, but the profile search missed it.",
        });
      else if (!indexed.has(datasetId))
        deferred.push({
          datasetId,
          reason:
            "Deletion deferred: the dataset is in the catalogue RDF but not yet in the CKAN search index, so its metadata profile is unknown.",
        });
      else confirmed.push(datasetId);
  }
  return { confirmed, deferred };
}

/**
 * Keep the catalogue datasets that the search found. A dataset is matched by
 * its `uri` (the RDF subject of a harvested dataset); a dataset without one is
 * matched by the `/dataset/{id}` URI CKAN gives it instead.
 */
export function keepProfileDatasets(
  datasets: MetadataDataset[],
  searched: SearchedDataset[],
): MetadataDataset[] {
  const kept = matchedIds(
    datasets.map((dataset) => dataset.datasetId),
    searched,
  );
  return datasets.filter(({ datasetId }) => kept.has(datasetId));
}

function matchedIds(
  datasetIds: readonly string[],
  searched: SearchedDataset[],
): Set<string> {
  const uris = new Set<string>();
  const ids = new Set<string>();
  for (const dataset of searched)
    if (dataset.uri) uris.add(dataset.uri);
    else ids.add(dataset.id);
  return new Set(
    datasetIds.filter(
      (datasetId) =>
        uris.has(datasetId) ||
        (ids.size > 0 && ids.has(ckanIdOf(datasetId) ?? "")),
    ),
  );
}

function ckanIdOf(datasetId: string): string | undefined {
  return /\/dataset\/([^/?#]+)$/.exec(datasetId)?.[1];
}

/** A Solr phrase: the value in double quotes, with `"` and `\` escaped. */
const phrase = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

const profileQuery = (profiles: readonly string[]) =>
  `${PROFILE_FIELD}:(${profiles.map(phrase).join(" OR ")})`;

function indexTerm(datasetId: string): string {
  const ckanId = ckanIdOf(datasetId);
  return ckanId
    ? `(uri:${phrase(datasetId)} OR id:${phrase(ckanId)})`
    : `uri:${phrase(datasetId)}`;
}

/**
 * Every result of `package_search?fq=...`, read a page at a time. The pages
 * are one consistent snapshot or the search fails: if the index changes while
 * it is read (the count moves, or a dataset is skipped or listed twice), an
 * incomplete list would look like datasets that lost their profile.
 */
async function searchAll(
  { apiUrl, requestTimeoutMs, fetchImpl }: SearchOptions,
  fq: string,
): Promise<SearchedDataset[]> {
  const found = new Map<string, SearchedDataset>();
  let expected: number | undefined;
  let start = 0;
  for (;;) {
    const url = new URL(
      "api/3/action/package_search",
      apiUrl.endsWith("/") ? apiUrl : `${apiUrl}/`,
    );
    url.search = new URLSearchParams({
      fq,
      fl: "id,uri",
      sort: "id asc",
      rows: String(PROFILE_SEARCH_PAGE_SIZE),
      start: String(start),
    }).toString();
    const { count, results } = await searchPage(
      url,
      requestTimeoutMs,
      fetchImpl,
    );
    expected ??= count;
    if (count !== expected)
      throw new ProfileSearchError(
        `The CKAN index changed during the profile search (${expected} then ${count} datasets); the next run reads it again`,
        "protocol",
      );
    for (const result of results) found.set(result.id, result);
    start += results.length;
    if (!results.length || start >= count) break;
  }
  if (found.size !== expected)
    throw new ProfileSearchError(
      `The profile search returned ${found.size} distinct datasets but CKAN counted ${expected}; the next run reads it again`,
      "protocol",
    );
  return [...found.values()];
}

async function searchPage(
  url: URL,
  requestTimeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ count: number; results: SearchedDataset[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError")
        throw new ProfileSearchError(
          "Profile search timed out",
          "timeout",
          504,
        );
      throw new ProfileSearchError(
        `Profile search failed: ${describe(error)}`,
        "network",
      );
    }
    if (!response.ok)
      throw new ProfileSearchError(
        `Profile search returned HTTP ${response.status}`,
        "http",
        response.status === 429 ? 503 : 502,
      );
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ProfileSearchError(
        "Profile search returned invalid JSON",
        "protocol",
      );
    }
    return parsePage(body);
  } finally {
    clearTimeout(timeout);
  }
}

export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return cause && cause !== error.message
    ? `${error.message} (${cause})`
    : error.message;
}

function parsePage(body: unknown): {
  count: number;
  results: SearchedDataset[];
} {
  const result =
    (body as { success?: unknown; result?: unknown } | null)?.success === true
      ? (body as { result: unknown }).result
      : undefined;
  const { count, results } = (result ?? {}) as {
    count?: unknown;
    results?: unknown;
  };
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 0 ||
    !Array.isArray(results)
  )
    throw new ProfileSearchError(
      "Profile search returned an unexpected response",
      "protocol",
    );
  return {
    count,
    results: results.map((item) => {
      const { id, uri } = (item ?? {}) as { id?: unknown; uri?: unknown };
      if (typeof id !== "string" || !id)
        throw new ProfileSearchError(
          "Profile search returned a dataset without an id",
          "protocol",
        );
      return typeof uri === "string" && uri.trim()
        ? { id, uri: uri.trim() }
        : { id };
    }),
  };
}
