# SPDX-License-Identifier: MIT
FROM oven/bun:1.5.0-alpine AS bun
FROM rust:1.98.0-alpine
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apk add --no-cache bash build-base git python3
