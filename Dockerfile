# SPDX-FileCopyrightText: 2026 PNED G.I.E.
# SPDX-License-Identifier: Apache-2.0

ARG RELEASE_VALIDATION_VERSION=release-8

FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Generate the offline release bundles from the pinned upstream resources.
FROM node:24-alpine AS rules
ARG RELEASE_VALIDATION_VERSION
WORKDIR /app
RUN apk add --no-cache python3 py3-pip
COPY validator/requirements.txt ./validator/
RUN python3 -m venv /opt/validator && /opt/validator/bin/pip install --no-cache-dir -r validator/requirements.txt
COPY validator ./validator
RUN /opt/validator/bin/python validator/build_release8.py "$RELEASE_VALIDATION_VERSION"
# pip is only needed to build the environment; drop it so it does not ship.
RUN /opt/validator/bin/python -m pip uninstall -y pip

FROM node:24-alpine
ARG RELEASE_VALIDATION_VERSION
WORKDIR /app
RUN apk upgrade --no-cache && apk add --no-cache python3
COPY --from=rules /opt/validator /opt/validator
# Runtime needs only the worker and the generated bundles, not the upstream sources.
COPY validator/validate.py validator/requirements.txt validator/example-shapes.ttl ./validator/
COPY --from=rules /app/validator/${RELEASE_VALIDATION_VERSION}/*.trig ./validator/${RELEASE_VALIDATION_VERSION}/
ENV METADATA_VALIDATOR_PYTHON=/opt/validator/bin/python
ENV RELEASE_VALIDATION_VERSION=${RELEASE_VALIDATION_VERSION}
ENV NODE_ENV=production
COPY package*.json ./
# npm is only needed to install dependencies; remove it from the runtime image.
RUN npm ci --omit=dev \
  && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/src/server.js"]
