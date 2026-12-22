# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim

# Runtime tools used by the control plane:
# - bash, openssh-client, sshpass: local commands + ssh/scp transports
# - curl: HTTP probes on nodes
# - unzip: detect log4j2/logback inside a WAR
# - tar: fetch/extract log archives
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       bash ca-certificates curl openssh-client sshpass tar unzip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Code is baked into the image. config/, artifacts/, SSH keys and secrets stay mounted
# at runtime so secrets are never baked into an image layer.
# Node 24 runs TypeScript directly; this tool has zero runtime dependencies.
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
COPY contracts ./contracts

ENV HOME=/home/node
USER node

# Default command: MCP stdio server.
# CLI usage (same image):
#   docker run --rm -i <image> /app/src/cli.ts validate
ENTRYPOINT ["node"]
CMD ["/app/src/mcp.ts"]
