# The image every job runs in. Build it with "pnpm build-image".
FROM node:24-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 build-essential \
  && rm -rf /var/lib/apt/lists/*

# Pinned on purpose. A later release will make --bare the default for -p, which ignores the
# subscription token. Before raising this, read the changelog and rerun one real job.
ARG CLAUDE_CODE_VERSION=2.1.352
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}
ENV DISABLE_UPDATES=1 TZ=UTC

# Same uid as the user running Bellhop, so both can use the mounted work folder.
ARG BELLHOP_UID=1000
RUN usermod -o -u ${BELLHOP_UID} node && chown -R node /home/node && mkdir /work && chown node /work

LABEL bellhop.image=job
USER node
WORKDIR /work
