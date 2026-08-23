# syntax=docker/dockerfile:1.7
ARG NODE_VERSION=24.19.0

FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

RUN groupadd --system --gid 1001 acalys && useradd --system --uid 1001 --gid acalys acalys
COPY --from=build --chown=acalys:acalys /app/public ./public
COPY --from=build --chown=acalys:acalys /app/.next/standalone ./
COPY --from=build --chown=acalys:acalys /app/.next/static ./.next/static
USER acalys
EXPOSE 3000
CMD ["node", "server.js"]
