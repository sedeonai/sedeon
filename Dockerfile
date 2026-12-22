# sedeon server and CLI. `docker compose` runs the server (`serve`) and the resident supervisor (`run-workers`) from this image;
# one-off commands run the same way: `docker compose run --rm server <command>`.
#   build: docker build -t sedeon:latest .        (infra/build-images.sh builds every image)
#   Base = the bun the release candidate's server ran on (1.3.11), pinned by digest. Dependencies come from bun.lock.
#   The two web screens are built in a first stage and served by the server at /console/ (admin console) and /app/ (app).
FROM oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7 AS screens
WORKDIR /build
COPY web/package.json web/bun.lock ./web/
COPY agent-web/package.json agent-web/bun.lock ./agent-web/
RUN cd web && bun install --frozen-lockfile && cd ../agent-web && bun install --frozen-lockfile
COPY web/index.html web/tsconfig.json web/vite.config.ts ./web/
COPY web/src ./web/src
COPY agent-web/index.html agent-web/tsconfig.json agent-web/vite.config.ts ./agent-web/
COPY agent-web/src ./agent-web/src
RUN cd web && bun run build && cd ../agent-web && bun run build

FROM oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
COPY --from=screens /build/web/dist ./web/dist
COPY --from=screens /build/agent-web/dist ./agent-web/dist
# The supervisor starts every resident with the docker CLI (static binary, pinned by digest).
COPY --from=docker:29.4.0-cli@sha256:2efe7c8e806b35050def6ba1ba0ddad67b521a0a6d37f4910b3d88f11b495d03 /usr/local/bin/docker /usr/local/bin/docker
USER bun
EXPOSE 8787
ENTRYPOINT ["bun", "/app/src/cli.ts"]
CMD ["serve"]
