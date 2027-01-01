# syntax=docker/dockerfile:1
# What a sandbox runs. Build from the repository root:
#   docker build -f deploy/homelab/sandbox-provisioner/sandbox/Dockerfile -t cabricode-sandbox .
FROM ghcr.io/pnpm/pnpm:12.26.0 AS pnpm

FROM node:26.15.1-trixie-slim AS build
# node-pty has no build for Linux to download.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++
COPY --from=pnpm /opt/pnpm /opt/pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches patches
COPY apps/server/package.json apps/server/
COPY apps/cloud/package.json apps/cloud/
COPY packages packages
# Most patches belong to packages this image leaves out, which pnpm otherwise treats as an error.
RUN --mount=type=cache,id=pnpm-debian,target=/var/cache/pnpm \
    --mount=type=cache,id=pnpm-metadata,target=/root/.cache/pnpm \
    /opt/pnpm/pnpm install --store-dir /var/cache/pnpm --package-import-method copy \
    --frozen-lockfile --ignore-scripts --config.allowUnusedPatches=true --filter t3...
COPY . .
RUN cd apps/server && node_modules/.bin/vp pack
# The server finds these beside the web client, which a sandbox does not need.
RUN cd apps/server && mkdir -p dist/client/assets && find dist -name '*.map' -delete && \
    for engine in docx/dist/generated/edit/docx_edit pptx/dist/generated/pptx_wasm \
      xlsx/dist/generated/xlsx_wasm; do \
      cp "node_modules/@betteroffice/${engine}_bg.wasm" \
        "dist/client/assets/$(basename "$engine")_bg-0.wasm"; \
    done
# Again, with only what the bundle loads from disk.
RUN --mount=type=cache,id=pnpm-debian,target=/var/cache/pnpm \
    --mount=type=cache,id=pnpm-metadata,target=/root/.cache/pnpm \
    node -e ' \
      const { selectCliRuntimeExternalDependencies: select } = require("./scripts/lib/cli-external-packages.ts"); \
      const path = "apps/server/package.json"; \
      const { devDependencies, dependencies, ...manifest } = require("./" + path); \
      fs.writeFileSync(path, JSON.stringify({ ...manifest, dependencies: select(dependencies) }));' && \
    rm -rf node_modules apps/*/node_modules apps/cloud packages && \
    /opt/pnpm/pnpm install --store-dir /var/cache/pnpm --package-import-method copy \
    --prod --no-frozen-lockfile --ignore-scripts --config.allowUnusedPatches=true --filter t3 && \
    /opt/pnpm/pnpm --filter t3 rebuild node-pty

FROM node:26.15.1-trixie-slim
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl git less openssh-client procps ripgrep && \
    rm -rf /var/lib/apt/lists/*
COPY --from=pnpm /opt/pnpm /opt/pnpm
# The agents' own command line tools, outside the home, which a volume covers. Raise the versions
# before a release, to ones that are at least a week old: docs/operations/03_release.md.
ENV PATH=/opt/agents/bin:$PATH
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm && \
    PNPM_HOME=/opt/agents pnpm add --global --config.minimumReleaseAge=10080 \
    --allow-build=@anthropic-ai/claude-code --allow-build=@opencode/cli \
    @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 @github/copilot@1.0.129 @opencode/cli@2.6.7
COPY --from=build /app/node_modules /opt/cabricode/node_modules
COPY --from=build /app/apps/server /opt/cabricode/apps/server
COPY deploy/homelab/sandbox-provisioner/sandbox/entrypoint.sh /usr/local/bin/cabricode-sandbox
COPY deploy/homelab/sandbox-provisioner/sandbox/git-credential-cabricode /usr/local/bin/
RUN git config --system credential.helper cabricode && \
    ln -s /opt/cabricode/apps/server/dist/bin.mjs /usr/local/bin/cabricode && \
    chmod +x /opt/cabricode/apps/server/dist/bin.mjs && \
    usermod --login sandbox --home /home/sandbox --move-home node && groupmod --new-name sandbox node && \
    install -d -o sandbox -g sandbox /var/lib/cabricode
USER sandbox
ENV HOME=/home/sandbox T3CODE_TELEMETRY_ENABLED=false
WORKDIR /home/sandbox
CMD ["cabricode-sandbox"]
