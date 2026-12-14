<!-- SPDX-FileCopyrightText: 2026 PNED G.I.E. -->
<!-- SPDX-License-Identifier: CC-BY-4.0 -->

# Configuration reference

The service is configured only through environment variables. Locally they are
read from `.env` (copy [`.env.example`](../.env.example) to start). In Docker
Compose the same file is passed with `env_file`.

All values are checked at startup by
[src/config/config.ts](../src/config/config.ts). An invalid or missing required
value stops the service with an error, rather than starting with a broken
configuration. An empty value (`NAME=`) is treated the same as unset.

For how these settings affect behaviour, see [ARCHITECTURE.md](ARCHITECTURE.md).
Validation is described in detail in [VALIDATION.md](VALIDATION.md).

## Quick start: minimum configuration

```dotenv
DISPATCHER_URL=https://dispatcher.example.org
DISPATCHER_API_KEY=<dispatcher key>
POSTGRES_URL=postgresql://dataset_delivery:change-me@localhost:5432/dataset_delivery
DATASET_CATALOGUE_RDF_URL=https://catalogue.portal.gdi.lu/catalog.rdf
CONTROL_API_TOKEN=<output of: openssl rand -hex 32>
```

This runs a delivery sync (`sync_only`, no validation) every 15 minutes.

## HTTP server

| Variable            | Default   | Description                                                                                                                                                                                                                       |
| ------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`              | `8080`    | Port to listen on (1 to 65535).                                                                                                                                                                                                   |
| `HOST`              | `0.0.0.0` | Interface to bind to.                                                                                                                                                                                                             |
| `CONTROL_API_TOKEN` | unset     | Bearer token required for every non-GET request (starting syncs). Minimum 32 characters. When unset, those requests return 503 and syncs run only on the schedule. It is separate from the dispatcher key and redacted from logs. |

## National Dispatcher

| Variable                             | Default      | Description                                                                                                                                                                                                                           |
| ------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISPATCHER_URL`                     | **required** | Base URL of the National Dispatcher. A trailing `/` is removed. The service calls paths under `/national-dispatcher/`.                                                                                                                |
| `DISPATCHER_API_KEY`                 | **required** | Sent as `X-API-Key` on every dispatcher request. Never sent to any other service.                                                                                                                                                     |
| `DISPATCHER_CONNECTION_TIMEOUT_MS`   | `5000`       | Maximum time to receive response headers from a single dispatcher request.                                                                                                                                                            |
| `DISPATCHER_REQUEST_TIMEOUT_MS`      | `30000`      | Maximum total time for a single dispatcher request.                                                                                                                                                                                   |
| `DISPATCHER_VERIFICATION_TIMEOUT_MS` | `120000`     | How long to keep polling Domibus tracking, and then Central Platform verification, for one dataset. If it runs out while the message is still in flight, the dataset is counted as in flight (not failed) and the next run continues. |
| `DISPATCHER_POLL_INTERVAL_MS`        | `1000`       | Wait between tracking and verification polls.                                                                                                                                                                                         |

**Choosing the verification timeout:** it only needs to cover a normal delivery
(a few seconds for the dispatcher to hand off, then Domibus delivery and
receipt). Domibus retries are picked up by later runs. Because datasets are
processed one at a time, a run can take up to _stuck datasets ×
timeout_. 15 to 30 seconds suits the default 15-minute schedule.

## Database

| Variable               | Default            | Description                                                                                                                          |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `POSTGRES_URL`         | **required**       | PostgreSQL connection string.                                                                                                        |
| `POSTGRES_SCHEMA`      | `dataset_delivery` | Schema for all tables. Created at startup if missing. Must be a lowercase identifier (`a-z`, `0-9`, `_`).                            |
| `COMPOSE_POSTGRES_URL` | unset              | Docker Compose only. Overrides the connection string Compose gives the service; by default it uses the bundled `postgres` container. |

HDAB and GDI deployments should use separate databases or schemas, each with a
database user that can access only its own schema.

## Catalogue and scheduling

| Variable                       | Default                             | Description                                                                                                                                                               |
| ------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASET_CATALOGUE_RDF_URL`    | unset, but **required in practice** | URL of the complete catalogue RDF export. The service fails to start without it. It must be a single, non-paginated export that contains a `dcat:Catalog`.                |
| `SYNC_ENABLED`                 | `true`                              | Run syncs on a schedule. Accepts `true`, `false`, `1`, `0`. Manual syncs through the API work either way.                                                                 |
| `SYNC_SCHEDULE`                | `*/15 * * * *`                      | Five-field cron expression (minute, hour, day of month, month, day of week), evaluated in the server's local time.                                                        |
| `DATASET_CATALOGUE_TIMEOUT_MS` | `30000`                             | Maximum time to download the catalogue export.                                                                                                                            |
| `DATASET_CONFORMS_TO`          | unset (no filter)                   | Comma-separated standard URIs. Only datasets that conform to at least one are delivered. See [Conformance filter](#conformance-filter).                                   |
| `DATASET_METADATA_PROFILES`    | unset (no filter)                   | Comma-separated CKAN metadata profiles, such as `healthdcat_r8`. Only datasets harvested with one are delivered. See [Metadata profile filter](#metadata-profile-filter). |
| `DATASET_CATALOGUE_API_URL`    | unset                               | CKAN base URL for the profile search, for example `https://catalogue.portal.gdi.lu`. Required when `DATASET_METADATA_PROFILES` is set.                                    |
| `SYNC_MAX_DELETE_RATIO`        | `0.5`                               | Largest share (0 to 1) of stored datasets one sync may delete. See [Delete limit](#delete-limit).                                                                         |

The scheduler supports a limited cron syntax per field: `*`, `*/n`, a single
number, or a comma-separated list of those (for example `0,30 * * * *`).
Ranges such as `1-5` are **not** supported.

### Conformance filter

`DATASET_CONFORMS_TO` limits delivery to datasets that declare conformance to
at least one listed standard with `dct:conformsTo` on the `dcat:Dataset`
itself, for example:

```xml
<dct:conformsTo rdf:resource="http://data.gdi.eu/core/p2/1MGCompliant"/>
```

```dotenv
DATASET_CONFORMS_TO=http://data.gdi.eu/core/p2/1MGCompliant,http://data.gdi.eu/core/p2/1MGCohort
```

URIs are matched exactly. Blank entries are ignored; any other entry that is
not a valid absolute URI stops the service at startup. Empty or unset means no
filter: every catalogue dataset is delivered.

A dataset that does not pass the filter is treated as **absent from the
catalogue**:

- a full sync neither creates nor updates it;
- `POST /api/v1/sync/dataset/:datasetId` returns `404` and sends nothing;
- if it was delivered earlier, the next full sync deletes it, subject to the
  [delete limit](#delete-limit).

Turning the filter on for a catalogue that was synced without it can remove
many datasets at once. If that exceeds `SYNC_MAX_DELETE_RATIO`, the sync fails
before changing anything; once the filter is confirmed, run one sync with
`{"allowMassDelete": true}` to perform the cleanup.

### Metadata profile filter

`DATASET_METADATA_PROFILES` limits delivery to datasets that CKAN recorded as
harvested with one of the listed metadata profiles, for example HealthDCAT-AP
Release 8:

```dotenv
DATASET_METADATA_PROFILES=healthdcat_r8
DATASET_CATALOGUE_API_URL=https://catalogue.portal.gdi.lu
```

The catalogue RDF does not carry the profile, so on every catalogue read the
service also calls CKAN, without credentials:

```text
GET {DATASET_CATALOGUE_API_URL}/api/3/action/package_search
    ?fq=metadata_profile:("healthdcat_r8")&fl=id,uri&rows=1000&start=...
```

It reads every page and keeps the RDF datasets whose URI equals a result's
`uri`; a result without one is matched to the RDF dataset
`.../dataset/{id}`. Several profiles are combined with OR. The filter applies
on top of `DATASET_CONFORMS_TO`: a dataset must pass both. Filtered-out
datasets are treated as absent from the catalogue, as described under
[Conformance filter](#conformance-filter), and turning the filter on can
trigger the [delete limit](#delete-limit) the same way.

Profile names may contain only letters, digits, `_`, `.` and `-`; anything
else, or a profile list without `DATASET_CATALOGUE_API_URL` (when
`DATASET_CATALOGUE_RDF_URL` is set), stops the service at startup. Empty or
unset means no profile filter. The search uses `DATASET_CATALOGUE_TIMEOUT_MS`
per page. If it fails, times out or returns an unexpected response, the run
fails before creating, updating or deleting anything; a single-dataset request
returns `502` or `504`. The error names the cause, for example a DNS failure.

The pages must form one consistent snapshot: if CKAN's count changes between
pages, or the pages return fewer distinct datasets than the count (because the
index changed while it was read), the run fails and the next run reads it
again. A partial list is never used, since it would look like datasets that
lost their profile.

**Deleting a filtered-out dataset is double-checked.** The RDF and the search
index are read separately, and CKAN updates its index after the RDF, so a
freshly harvested dataset can be in the RDF but not yet in the search. Before
deleting a stored dataset that is still in the RDF but was left out by the
profile filter, the service looks it up in the CKAN index by its URI:

- indexed with another profile (or none): deleted;
- not in the index yet, or indexed with a listed profile after all: **not
  deleted** this run. The run lists it with a note starting "Deletion
  deferred", and the next run checks again.

A stored dataset that is no longer in the RDF at all is deleted as before,
without this check.

Things to know:

- **Harvested with, not checked against.** `metadata_profile` is the profile
  the CKAN harvester recorded (gdi-userportal-ckanext-gdi-userportal v1.15 or
  later). It is not a check that the dataset has every property the profile
  requires.
- **Datasets without the field never match**: those harvested before CKAN
  recorded profiles, and those not created by a harvester. Re-harvest the
  sources with the profile set before turning the filter on, or every
  dataset is filtered out.

### Delete limit

A sync deletes every stored dataset that is missing from the catalogue,
including datasets left out by the [conformance filter](#conformance-filter)
or the [metadata profile filter](#metadata-profile-filter).
To stop a wrong `DATASET_CATALOGUE_RDF_URL`, an overly strict
`DATASET_CONFORMS_TO` or `DATASET_METADATA_PROFILES`, or a truncated export from removing
everything, a full sync fails **before it creates, updates or deletes anything**
when:

- the catalogue lists no datasets (after filtering) while datasets are stored, or
- it would delete more than `SYNC_MAX_DELETE_RATIO` of the stored datasets
  (default: more than half; removing 1 of 2 is allowed, 2 of 2 is not).

Responses that are not a usable catalogue (HTTP errors, timeouts, HTML pages,
RDF without a `dcat:Catalog`, paginated exports) already fail the run before
any change. When the removals are intended, run one sync with
`{"allowMassDelete": true}`.

## Operation mode

| Variable         | Default     | Description                                                         |
| ---------------- | ----------- | ------------------------------------------------------------------- |
| `OPERATION_MODE` | `sync_only` | What scheduled runs and API runs without an override do. See below. |

- `sync_only`: deliver changes without validating metadata. The dispatcher's
  own RDF validation is also turned off (`disableValidation=true`).
- `validate_and_sync`: validate each dataset first; only passing datasets are
  delivered. Deletes still go through.
- `validate_only`: validate and store reports; nothing is sent to the
  dispatcher.

Any mode other than `sync_only` needs a working validator configuration
(below); otherwise the service refuses to start.

A single run can use a different mode through the API request body
(`{"operationMode": "validate_only"}`, or the shortcut `?mode=validate_only`).
That does not change the configured default.

## Metadata validation

| Variable                             | Default                                          | Description                                                                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_MODE`                    | `shacl`                                          | `shacl`: run the bundled pySHACL engine locally. `itb`: call an external ITB validator API.                                                                                                                      |
| `METADATA_VALIDATOR_SHAPES_FILE`     | unset                                            | `shacl` mode: path to a trusted, self-contained Turtle file of SHACL rules. Required when `VALIDATION_MODE=shacl` and the mode validates.                                                                        |
| `METADATA_VALIDATOR_PYTHON`          | `python3`; `/opt/validator/bin/python` in Docker | `shacl` mode: Python interpreter that has `validator/requirements.txt` installed. Locally use `.venv/bin/python`. Leave unset in Docker.                                                                         |
| `METADATA_VALIDATOR_URL`             | unset                                            | `itb` mode: validator endpoint, e.g. `https://health-data-itb-rdf-validator.data.health.europa.eu/shacl/ehds/api/validate`.                                                                                      |
| `VALIDATION_VERSION`                 | unset                                            | Replaces `{version}` in the shapes path or validator URL, e.g. `release-8` with `validator/shapes/{version}/shapes.ttl`. When set, the path or URL **must** contain `{version}`. Letters, digits, `.`, `_`, `-`. |
| `METADATA_VALIDATOR_VALIDATION_TYPE` | `auto`                                           | Access level whose rules apply: `auto` (read from the dataset's `dct:accessRights`), `public`, `non-public`, or `restricted`. With `auto`, missing or unknown access rights is a validation error.               |
| `METADATA_VALIDATOR_PROFILE`         | generated                                        | Label stored with each report to identify the ruleset. When unset, it is generated from a SHA-256 hash of the shapes file (`shacl`) or endpoint (`itb`). Set it only to name a verified ruleset.                 |
| `METADATA_VALIDATOR_TIMEOUT_MS`      | `120000`                                         | Maximum time for one validation. The local worker is killed when it runs out.                                                                                                                                    |
| `RELEASE8_VALIDATION_PROFILE`        | unset                                            | Exact profile label that counts as a Health DCAT-AP Release 8 assessment on the dashboard. Leave unset until you run the complete, verified Release 8 rules; while unset, the dashboard shows "Not assessed".    |
| `RELEASE_VALIDATION_VERSION`         | `release-8`                                      | Release used by the `release8-local` per-run validator, and built into the Docker image (`--build-arg RELEASE_VALIDATION_VERSION=…`). Letters, digits, `.`, `_`, `-`.                                            |
| `RELEASE_VALIDATION_SHAPES_FILE`     | `validator/{version}/{accessLevel}.trig`         | Bundle path for `release8-local`. Must contain `{version}`; independent of `METADATA_VALIDATOR_SHAPES_FILE`.                                                                                                     |

### Local SHACL setup

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r validator/requirements.txt
```

```dotenv
OPERATION_MODE=validate_and_sync
VALIDATION_MODE=shacl
METADATA_VALIDATOR_PYTHON=.venv/bin/python
METADATA_VALIDATOR_SHAPES_FILE=/absolute/path/to/approved-shapes.ttl
```

`validator/example-shapes.ttl` only checks for a title. It is for smoke tests
and is not Release 8 validation. The offline Release 8 bundles in
[validator/release-8](../validator/release-8/README.md) are built with
`npm run test:release8`.

In Docker, mount the shapes file into the container and set its container path
in `METADATA_VALIDATOR_SHAPES_FILE`.

### External ITB validator setup

```dotenv
VALIDATION_MODE=itb
METADATA_VALIDATOR_URL=https://health-data-itb-rdf-validator.data.health.europa.eu/shacl/ehds/api/validate
METADATA_VALIDATOR_VALIDATION_TYPE=auto
```

Metadata (not dataset files) is sent to this service. No dispatcher key or
control token is sent.

## Per-run options

`POST /api/v1/sync` and `POST /api/v1/sync/dataset/:datasetId` accept an
optional JSON body that applies to that run only:

| Field               | Values                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `operationMode`     | `validate_only`, `validate_and_sync`, `sync_only`                                                                      |
| `validator`         | `configured` (default), `local-shacl`, `release8-local`, `ehds-api`                                                    |
| `validationVersion` | Version for the `{version}` template; `release8-local` accepts only `RELEASE_VALIDATION_VERSION`                       |
| `validationType`    | `auto`, `public`, `non-public`, `restricted`                                                                           |
| `language`          | Language tag sent to the catalogue; defaults to `en-GB`. Changing it changes the metadata text, so datasets are resent |
| `allowMassDelete`   | `true` lifts the [delete limit](#delete-limit) for one full sync                                                       |

Validation fields are rejected together with `sync_only`. URLs, file paths,
credentials and limits can never be set per request. `?mode=validate_only` is a
shortcut for `{"operationMode": "validate_only"}` and cannot be combined with a
body.

## Fixed limits (not configurable)

| Limit                       | Value                             |
| --------------------------- | --------------------------------- |
| Request body size           | 1 MB                              |
| Local validator report size | 10 MB                             |
| Catalogue `Accept-Language` | `en-GB` unless overridden per run |
| PostgreSQL connection pool  | 10 connections                    |

## Startup checks

The service refuses to start when:

- `DISPATCHER_URL`, `DISPATCHER_API_KEY` or `POSTGRES_URL` is missing, or any
  value has the wrong format.
- `CONTROL_API_TOKEN` is set but shorter than 32 characters.
- `DATASET_CATALOGUE_RDF_URL` is missing.
- `DATASET_CONFORMS_TO` contains an entry that is not a valid URI.
- `DATASET_METADATA_PROFILES` contains an invalid profile name, or is set
  without `DATASET_CATALOGUE_API_URL`.
- `OPERATION_MODE` validates, but there is no validator: `VALIDATION_MODE=shacl`
  without `METADATA_VALIDATOR_SHAPES_FILE`, or `itb` without
  `METADATA_VALIDATOR_URL`.
- `SYNC_ENABLED` is on and `SYNC_SCHEDULE` is not a five-field cron expression.
- PostgreSQL is unreachable or a migration fails.
