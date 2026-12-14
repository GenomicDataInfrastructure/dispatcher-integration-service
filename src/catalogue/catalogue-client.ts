// SPDX-FileCopyrightText: 2026 PNED G.I.E.
// SPDX-License-Identifier: Apache-2.0

import { RdfXmlParser } from "rdfxml-streaming-parser";
import type { CatalogueConfig } from "../config/config.js";
import type { MetadataDataset } from "../domain/metadata-dataset.js";
import {
  confirmProfileExclusions,
  type DeferredDeletion,
  describe,
  keepProfileDatasets,
  ProfileSearchError,
  searchProfileDatasets,
  type SearchOptions,
} from "./profile-search.js";
import { parseCatalogue } from "./rdf-catalogue.js";

export class CatalogueError extends Error {
  constructor(
    message: string,
    public readonly kind: "timeout" | "network" | "http" | "protocol",
    public readonly statusCode = 502,
  ) {
    super(message);
  }
}

type CatalogueRead = {
  datasets: MetadataDataset[];
  /** The datasets of the RDF before the profile filter. */
  rdfDatasetIds: Set<string>;
};

export class CatalogueClient {
  private lastRead: CatalogueRead | undefined;
  /**
   * The deletions the last `listDeletedDatasetIds` put off, with the reason;
   * the orchestrator reports them on the run.
   */
  deferredDeletions: DeferredDeletion[] = [];

  constructor(
    private readonly config: CatalogueConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async listDatasets(): Promise<MetadataDataset[]> {
    this.lastRead = await this.readCatalogue();
    return this.lastRead.datasets;
  }

  async getDataset(datasetId: string): Promise<MetadataDataset> {
    const dataset = (await this.readCatalogue()).datasets.find(
      (item) => item.datasetId === datasetId,
    );
    if (!dataset)
      throw new CatalogueError(
        `Dataset ${datasetId} is absent from the catalogue`,
        "protocol",
        404,
      );
    return dataset;
  }

  /**
   * The known datasets to delete: those the catalogue no longer lists. One
   * that is still in the RDF and was only left out by the profile filter is
   * deleted once the CKAN index confirms its profile; otherwise the deletion
   * is put off (see `deferredDeletions`).
   */
  async listDeletedDatasetIds(knownDatasetIds: string[]): Promise<string[]> {
    this.deferredDeletions = [];
    if (knownDatasetIds.length === 0) return [];
    const { datasets, rdfDatasetIds } =
      this.lastRead ?? (await this.readCatalogue());
    this.lastRead = undefined;
    const current = new Set(datasets.map((dataset) => dataset.datasetId));
    const missing = knownDatasetIds.filter((id) => !current.has(id));
    const search = this.searchOptions();
    const excludedByProfile = missing.filter((id) => rdfDatasetIds.has(id));
    if (!search || !excludedByProfile.length) return missing;
    const { deferred } = await this.profileSearch(() =>
      confirmProfileExclusions(search, excludedByProfile),
    );
    this.deferredDeletions = deferred;
    const kept = new Set(deferred.map((item) => item.datasetId));
    return missing.filter((id) => !kept.has(id));
  }

  private searchOptions(): SearchOptions | undefined {
    const { metadataProfiles, apiUrl, requestTimeoutMs } = this.config;
    return metadataProfiles?.length && apiUrl
      ? {
          apiUrl,
          profiles: metadataProfiles,
          requestTimeoutMs,
          fetchImpl: this.fetchImpl,
        }
      : undefined;
  }

  private async readCatalogue(): Promise<CatalogueRead> {
    const rdf = await this.readRdf();
    const rdfDatasetIds = new Set(rdf.map((dataset) => dataset.datasetId));
    const search = this.searchOptions();
    if (!search) return { datasets: rdf, rdfDatasetIds };
    const searched = await this.profileSearch(() =>
      searchProfileDatasets(search),
    );
    return { datasets: keepProfileDatasets(rdf, searched), rdfDatasetIds };
  }

  private async profileSearch<T>(search: () => Promise<T>): Promise<T> {
    try {
      return await search();
    } catch (error) {
      if (error instanceof ProfileSearchError)
        throw new CatalogueError(error.message, error.kind, error.statusCode);
      throw new CatalogueError(
        `Profile search failed unexpectedly: ${describe(error)}`,
        "protocol",
      );
    }
  }

  private async readRdf(): Promise<MetadataDataset[]> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.config.requestTimeoutMs,
    );
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(new URL(this.config.url), {
          headers: {
            Accept: "application/rdf+xml",
            "Accept-Language": this.config.acceptLanguage,
          },
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError")
          throw new CatalogueError(
            "Catalogue request timed out",
            "timeout",
            504,
          );
        throw new CatalogueError("Catalogue request failed", "network");
      }
      if (!response.ok)
        throw new CatalogueError(
          `Catalogue returned HTTP ${response.status}`,
          "http",
          response.status === 429 ? 503 : 502,
        );
      const contentType = response.headers.get("content-type")?.toLowerCase();
      if (contentType && !contentType.includes("application/rdf+xml"))
        throw new CatalogueError(
          `Catalogue returned unexpected RDF content type ${contentType}`,
          "protocol",
        );
      const rdf = await response.text();
      if (!rdf.trim())
        throw new CatalogueError("Catalogue returned empty RDF", "protocol");
      try {
        const parser = new RdfXmlParser({
          baseIRI: this.config.url,
          validateUri: false,
        });
        parser.end(rdf);
        return await parseCatalogue(parser, {
          conformsTo: this.config.conformsTo ?? [],
        });
      } catch (error) {
        throw new CatalogueError(
          `Invalid RDF catalogue: ${error instanceof Error ? error.message : String(error)}`,
          "protocol",
        );
      }
    } catch (error) {
      if (error instanceof CatalogueError) throw error;
      throw new CatalogueError(
        "Catalogue response could not be read",
        "network",
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
