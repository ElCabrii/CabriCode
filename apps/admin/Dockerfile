# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/admin/Dockerfile .
# What this builds runs on any processor, so building for another one needs no emulation.
FROM --platform=$BUILDPLATFORM ghcr.io/pnpm/pnpm:12.26.0-alpine AS pnpm
FROM --platform=$BUILDPLATFORM node:26.15.1-alpine AS build
COPY --from=pnpm /opt/pnpm /opt/pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches patches
COPY apps/admin/package.json apps/admin/
COPY packages/contracts/package.json packages/contracts/
COPY packages/shared/package.json packages/shared/
# Most patches belong to packages this image leaves out, which pnpm otherwise treats as an error.
RUN --mount=type=cache,id=pnpm,target=/var/cache/pnpm \
    --mount=type=cache,id=pnpm-metadata,target=/root/.cache/pnpm \
    /opt/pnpm/pnpm install --store-dir /var/cache/pnpm --package-import-method copy \
    --frozen-lockfile --ignore-scripts --config.allowUnusedPatches=true \
    --filter @cabricode/admin... --filter @t3tools/shared...
COPY tsconfig.base.json tsconfig.effect.json ./
COPY packages/contracts packages/contracts
COPY packages/shared packages/shared
COPY apps/admin apps/admin
WORKDIR /app/apps/admin
# It asks everything of the dashboard's own origin, so one image serves any hostname.
RUN ["node_modules/.bin/vp", "build"]

# Runs as an unprivileged user, on 8080. The reverse proxy in front sends /api/auth and /v1 to cloud.
FROM nginxinc/nginx-unprivileged:stable-alpine
COPY apps/admin/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/admin/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --start-interval=1s \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
