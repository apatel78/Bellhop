#!/bin/sh
# Checks Bellhop's own Orca client, repo sharing and tab script against the real Orca server that setup.sh installs, in a
# throwaway container with a pretend Claude API. Needs Docker, "pnpm build-image" and "pnpm build". Uses no token.
set -eu
cd "$(dirname "$0")/.."
BOX=bellhop-orca-check-$$
trap 'docker rm -fv "$BOX" >/dev/null 2>&1' EXIT

value() { sed -n "s/^$1=\([^ ]*\).*/\1/p" deploy/setup.sh; }
docker build -q -t bellhop-orca-check --build-arg "VERSION=$(value ORCA_VERSION)" --build-arg "SUM_arm64=$(value ORCA_SHA256_arm64)" \
  --build-arg "SUM_x64=$(value ORCA_SHA256_x64)" - >/dev/null <<'IMAGE'
FROM bellhop-job
ARG VERSION SUM_arm64 SUM_x64
USER root
RUN set -eu; if [ "$(uname -m)" = aarch64 ]; then arch=arm64 sum=$SUM_arm64; else arch=x64 sum=$SUM_x64; fi; \
  curl -fsSL "https://github.com/stablyai/orca/releases/download/v$VERSION/orca-server-linux-$arch.tar.gz" -o /tmp/orca; \
  echo "$sum  /tmp/orca" | sha256sum -c -; mkdir /opt/orca-server; tar -xzf /tmp/orca -C /opt/orca-server --strip-components=1; rm /tmp/orca; \
  ln -s /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide; useradd -m orca; useradd -m bellhop
IMAGE
docker run -d --name "$BOX" bellhop-orca-check sleep 600 >/dev/null
docker exec "$BOX" mkdir -p /opt/bellhop/script
docker cp -q dist "$BOX:/opt/bellhop/dist"
docker cp -q deploy "$BOX:/opt/bellhop/deploy"
docker cp -q script/check-orca.mjs "$BOX:/opt/bellhop/script/check-orca.mjs"
docker exec "$BOX" sh -euc '
  chmod -R a+rX /opt/bellhop
  install -d -o bellhop -g orca -m 750 /srv/bellhop
  install -d -o bellhop -m 755 /srv/bellhop/repos /srv/bellhop/logs'
docker exec -d -u orca -e HOME=/home/orca -e DO_NOT_TRACK=1 -e CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-pretend -e ANTHROPIC_BASE_URL=http://127.0.0.1:9999 -w /home/orca "$BOX" \
  sh -c 'git init -q -b main ~/bellhop && git -C ~/bellhop -c user.name=B -c user.email=b@localhost commit -q --allow-empty -m tabs
    git config --global url.https://github.com/.pushInsteadOf /srv/bellhop/repos/
    exec orca-ide serve --bind 127.0.0.1 --port 6768 --refuse-public --no-pairing'
link=$(docker exec -u orca -e HOME=/home/orca "$BOX" sh -c '
  for i in $(seq 80); do orca-ide status --json 2>/dev/null | grep -q "\"reachable\": true" && break; sleep 0.5; done
  orca-ide pair --address 127.0.0.1 --json | grep -o "orca://pair[^\"]*" | head -1')
docker exec -u bellhop "$BOX" sh -c 'umask 077; mkdir ~/orca; ORCA_USER_DATA_PATH=~/orca orca-ide environment add --name home --pairing-code "$1" --json >/dev/null' sh "$link"
docker exec -u bellhop -w /home/bellhop "$BOX" sh -c 'umask 077; node /opt/bellhop/script/check-orca.mjs'
