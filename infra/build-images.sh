#!/bin/sh
# Build every sedeon image from this checkout — no registry, no host node_modules (images install from bun.lock).
#   sh infra/build-images.sh [tag]                    tag defaults to latest
#   CLAUDE_CODE_VERSION=<version> sh infra/build-images.sh   pick another resident runtime version
#
# Images:
#   sedeon              server and CLI (docker compose runs `serve` and `run-workers` from it)
#   sedeon-worker  →  sedeon-claude-agent  →  sedeon-resident-runner
#                       the resident image chain. Residents run sedeon-resident-runner:<tag> — set
#                       SEDEON_HARNESS_IMAGES='{"claude-cli":"sedeon-resident-runner:<tag>"}' in .env.
# The resident image bundles Claude Code, so it is built on your machine and not pulled from a registry.
set -eu
cd "$(dirname "$0")/.."
tag="${1:-latest}"

step() { printf '\n==> %s\n' "$*"; }

step "sedeon:$tag"
docker build -t "sedeon:$tag" .

step "sedeon-worker:$tag"
docker build -f Dockerfile.worker -t "sedeon-worker:$tag" .

step "sedeon-claude-agent:$tag${CLAUDE_CODE_VERSION:+ (Claude Code $CLAUDE_CODE_VERSION)}"
docker build -f infra/Dockerfile.claude-agent --build-arg "BASE=sedeon-worker:$tag" \
  ${CLAUDE_CODE_VERSION:+--build-arg "CLAUDE_CODE_VERSION=$CLAUDE_CODE_VERSION"} \
  -t "sedeon-claude-agent:$tag" .

step "sedeon-resident-runner:$tag"
docker build -f infra/Dockerfile.resident-runner --build-arg "BASE=sedeon-claude-agent:$tag" -t "sedeon-resident-runner:$tag" .

step "done"
docker run --rm --entrypoint claude "sedeon-resident-runner:$tag" --version
