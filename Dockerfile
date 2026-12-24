# 固定到具体补丁版本：同一 commit 在不同时间重建会拿到不同 Node 补丁版。
# 升级时改这里并跑一次 CI 的 docker-runtime 作业。
FROM node:26.15.0-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++ pkgconfig
COPY package.json package-lock.json ./
COPY scripts/check-install-script-policy.mjs scripts/dependency-installation.mjs scripts/npm-install-policy.mjs scripts/command-center-utils.mjs scripts/node-gyp-local-headers.cjs ./scripts/
COPY vendor/brace-expansion-compat ./vendor/brace-expansion-compat
ENV NODE_OPTIONS=--require=/app/scripts/node-gyp-local-headers.cjs
RUN npm run install-scripts:check && npm run npm-install-policy:check && npm ci --strict-allow-scripts && npm run dependencies:check
ENV NODE_OPTIONS=

FROM deps AS builder
ENV NEXT_TELEMETRY_DISABLED=1
ARG NEXT_PUBLIC_IMAGE_STORAGE_MODE=fs
ENV NEXT_PUBLIC_IMAGE_STORAGE_MODE=${NEXT_PUBLIC_IMAGE_STORAGE_MODE}
COPY . .
RUN npm run build

FROM node:26.15.0-alpine AS runner
WORKDIR /app
ARG NEXT_PUBLIC_IMAGE_STORAGE_MODE=fs
ARG VCS_REF=unknown
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_PUBLIC_IMAGE_STORAGE_MODE=${NEXT_PUBLIC_IMAGE_STORAGE_MODE}
ENV PORT=4783
ENV HOSTNAME=0.0.0.0
LABEL org.opencontainers.image.revision=$VCS_REF

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/node_modules/next/dist/compiled/next-server ./node_modules/next/dist/compiled/next-server
COPY --from=builder --chown=node:node /app/scripts/docker-entrypoint.mjs ./scripts/docker-entrypoint.mjs
COPY --from=builder --chown=node:node /app/scripts/command-center-utils.mjs ./scripts/command-center-utils.mjs

RUN mkdir -p /app/generated-images && chown node:node /app/generated-images
USER node

EXPOSE 4783
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "-e", "const port = process.env.PORT || '4783'; fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(4000) }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));"]
CMD ["node", "scripts/docker-entrypoint.mjs"]
