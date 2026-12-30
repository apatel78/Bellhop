#!/bin/bash
# Turns a fresh Ubuntu server into a Bellhop server. Guide: docs/install.md
#
#   sudo bash setup.sh           install, or update an existing install
#   sudo bash setup.sh tokens    type in new GitHub and Claude tokens
#
# Safe to run again: it keeps your settings, tokens and data.
set -euo pipefail

SOURCE=https://github.com/apatel78/Bellhop.git
CODE=/opt/bellhop
SETTINGS=/etc/bellhop
DATA=/var/lib/bellhop
NODE=/opt/node24
IMAGE=bellhop-job
MACHINE_NAME=bellhop

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a COREPACK_ENABLE_DOWNLOAD_PROMPT=0
umask 022
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

step() { printf '\n== %s\n' "$*"; }
stop() {
  printf '\nStopped: %s\n' "$*" >&2
  exit 1
}
apt() { apt-get -o DPkg::Lock::Timeout=600 -o Dpkg::Use-Pty=0 -qq "$@"; }

# Asks until there is an answer. ask <variable> <question> [default]
ask() {
  local reply=
  while [ -z "$reply" ]; do
    read -r -p "$2${3:+ [$3]}: " reply || stop "no more input"
    reply=${reply:-${3:-}}
  done
  printf -v "$1" %s "$reply"
}

ask_secret() {
  local reply=
  while [ -z "$reply" ]; do
    read -r -s -p "$2 (nothing shows as you paste): " reply || stop "no more input"
    echo
    reply=${reply//[[:space:]]/}
  done
  printf -v "$1" %s "$reply"
}

# The token goes in through a file only root can read, so it never shows in the process list.
github() {
  (umask 077 && printf 'header = "Authorization: Bearer %s"\n' "$github_token" >"$tmp/github")
  curl -fsS -K "$tmp/github" -H "Accept: application/vnd.github+json" "https://api.github.com$1" 2>"$tmp/error"
}

# Ubuntu inside Windows (WSL). Guide: docs/windows.md
in_windows() { [ "$(systemd-detect-virt --container 2>/dev/null)" = wsl ]; }

# Adds a setting to /etc/wsl.conf under its section, unless the section already has it.
wsl_setting() { # section key value
  local file=/etc/wsl.conf now
  touch "$file"
  now=$(awk -v s="[$1]" -v k="$2" '/^\[/ {on = ($1 == s)} on {split($0, p, "="); gsub(/[ \t]/, "", p[1]); gsub(/[ \t]/, "", p[2]); if (p[1] == k) print p[2]}' "$file" | tail -1)
  [ "$now" != "$3" ] || return 0
  awk -v s="[$1]" -v k="$2" -v v="$3" '
    /^\[/ {on = ($1 == s)}
    on {split($0, p, "="); gsub(/[ \t]/, "", p[1]); if (p[1] == k) next}
    {print}
    $1 == s && !done {print k "=" v; done = 1}
    END {if (!done) print s "\n" k "=" v}
  ' "$file" >"$tmp/wsl.conf"
  cat "$tmp/wsl.conf" >"$file"
  wsl_changed=1
}

prepare_windows() {
  local wsl_changed=
  wsl_setting boot systemd true
  # Claude must not reach the files or programs of Windows from here.
  wsl_setting automount enabled false
  wsl_setting interop enabled false
  if [ -n "$wsl_changed" ] || [ ! -d /run/systemd/system ]; then
    echo "Ubuntu is now closed off from your Windows files. It has to restart for that:"
    echo "in PowerShell, run: wsl --shutdown"
    echo "Then open it again and run this script once more."
    exit 0
  fi
  # Windows answers name lookups at an address jobs may not reach, so containers ask public servers.
  if [ ! -e /etc/docker/daemon.json ]; then
    install -d -m 755 /etc/docker
    echo '{ "dns": ["1.1.1.1", "8.8.8.8"] }' >/etc/docker/daemon.json
  fi
}

check_server() {
  [ "$(id -u)" = 0 ] || stop "run this with sudo"
  [ -r /etc/os-release ] && . /etc/os-release
  [ "${ID:-}" = ubuntu ] || stop "this script is for Ubuntu"
  case $(uname -m) in
    aarch64) node_arch=arm64 ;;
    x86_64) node_arch=x64 ;;
    *) stop "Bellhop needs a 64-bit Arm or Intel/AMD server" ;;
  esac
  [ "$(awk '/MemTotal/ {print int($2 / 1000)}' /proc/meminfo)" -ge 3700 ] || stop "Bellhop needs 4 GB of memory or more"
  [ "$(df --output=avail -BG / | tail -1 | tr -dc 0-9)" -ge 12 ] || [ -d "$CODE" ] || stop "Bellhop needs 12 GB of free disk or more"
}

install_packages() {
  step "Installing Docker, Tailscale and tools"
  apt update
  apt install ca-certificates curl git iptables jq xz-utils >/dev/null
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$VERSION_CODENAME.noarmor.gpg" -o /etc/apt/keyrings/tailscale.gpg
  chmod 644 /etc/apt/keyrings/docker.asc /etc/apt/keyrings/tailscale.gpg
  echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
    >/etc/apt/sources.list.d/docker.list
  echo "deb [signed-by=/etc/apt/keyrings/tailscale.gpg] https://pkgs.tailscale.com/stable/ubuntu $VERSION_CODENAME main" \
    >/etc/apt/sources.list.d/tailscale.list
  apt update
  apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin tailscale >/dev/null
  systemctl enable -q --now docker tailscaled
}

install_node() {
  local site=https://nodejs.org/dist/latest-v24.x file version
  curl -fsSL "$site/SHASUMS256.txt" -o "$tmp/sums"
  file=$(awk -v end="-linux-$node_arch.tar.xz" 'substr($2, length($2) - length(end) + 1) == end {print $2}' "$tmp/sums")
  version=${file#node-}
  version=${version%%-*}
  [ -n "$version" ] || stop "cannot find Node 24 at $site"
  if [ "$("$NODE/bin/node" --version 2>/dev/null || true)" != "$version" ]; then
    step "Installing Node $version"
    curl -fsSL "$site/$file" -o "$tmp/$file"
    (cd "$tmp" && grep -F "  $file" sums | sha256sum --check --quiet) || stop "the Node download is damaged"
    rm -rf "$NODE.new"
    mkdir "$NODE.new"
    tar -xJf "$tmp/$file" -C "$NODE.new" --strip-components=1 --no-same-owner
    rm -rf "$NODE"
    mv "$NODE.new" "$NODE"
  fi
  export PATH="$NODE/bin:$PATH"
}

get_code() {
  [ -n "${BELLHOP_SETUP_CURRENT:-}" ] && return
  step "Getting Bellhop"
  if [ -d "$CODE/.git" ]; then
    git -C "$CODE" pull -q --ff-only || stop "cannot update $CODE. Was something in it changed by hand?"
  else
    git clone -q "$SOURCE" "$CODE"
  fi
  # Carry on with the version of this script that belongs to the code.
  rm -rf "$tmp"
  BELLHOP_SETUP_CURRENT=1 exec bash "$CODE/deploy/setup.sh" "$@"
}

join_tailscale() {
  if [ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" != Running ]; then
    step "Joining your Tailscale network"
    echo "Open the link below on any device and sign in."
    tailscale up --ssh --hostname="$MACHINE_NAME"
  fi
  tailscale status --json >"$tmp/tailscale"
  app_host=$(jq -r '.Self.DNSName // "" | rtrimstr(".")' "$tmp/tailscale")
  app_login=$(jq -r '.User[.Self.UserID | tostring].LoginName // ""' "$tmp/tailscale")
  [ -n "$app_host" ] && [ -n "$app_login" ] || stop "Tailscale did not say what this server is called"
  [ "$app_login" != tagged-devices ] || stop "this server joined Tailscale with a tag. Join it with your own login instead"
}

ask_tokens() {
  step "Your tokens"
  echo "docs/install.md says how to make both. They are kept in $SETTINGS/env, which only root can read."
  while true; do
    ask_secret github_token "GitHub token"
    if owner=$(github /user | jq -er .login); then break; fi
    echo "GitHub did not accept that token: $(cat "$tmp/error")"
  done
  echo "Hello, $owner."
  while true; do
    ask_secret claude_token "Claude token"
    case $claude_token in
      sk-ant-oat*) break ;;
      sk-ant-api*) echo "That is an API key, which costs money for every use. Bellhop needs the token from: claude setup-token" ;;
      *) echo "That does not look right. It is the long text starting with sk-ant-oat, from: claude setup-token" ;;
    esac
  done
  (umask 077 && {
    printf 'GITHUB_TOKEN=%s\nCLAUDE_CODE_OAUTH_TOKEN=%s\n' "$github_token" "$claude_token"
    sed -n '/^PUSH_/p' "$SETTINGS/env" 2>/dev/null || true
  } >"$SETTINGS/env.new")
  mv "$SETTINGS/env.new" "$SETTINGS/env"
}

# Notifications are signed with these. New ones would silence every device, so they are made once.
make_push_keys() {
  grep -q '^PUSH_PRIVATE_KEY=' "$SETTINGS/env" && return
  (umask 077 && {
    cat "$SETTINGS/env"
    node -e '
      const pair = require("node:crypto").createECDH("prime256v1");
      pair.generateKeys();
      const text = (key, size) => Buffer.concat([Buffer.alloc(size - key.length), key]).toString("base64url");
      console.log(`PUSH_PUBLIC_KEY=${text(pair.getPublicKey(), 65)}\nPUSH_PRIVATE_KEY=${text(pair.getPrivateKey(), 32)}`);
    '
  } >"$SETTINGS/env.new")
  mv "$SETTINGS/env.new" "$SETTINGS/env"
}

quote() { jq -n --arg text "$1" '$text'; } # a JSON string is also a YAML one

ask_settings() {
  local name repo base setup check more=y repos=
  if [ -z "${github_token:-}" ]; then
    github_token=$(sed -n 's/^GITHUB_TOKEN=//p' "$SETTINGS/env")
    owner=$(github /user | jq -er .login) || stop "GitHub does not accept the saved token. Run: sudo bash $CODE/deploy/setup.sh tokens"
  fi
  step "Your settings"
  ask name "What should Bellhop call you?" "$owner"
  while [ "$more" = y ]; do
    ask repo "A repo Bellhop may work on, as owner/name"
    if ! github "/repos/$repo" >"$tmp/repo"; then
      echo "The token cannot see $repo. Check the name, and that the token covers it."
      continue
    fi
    if [ "$(jq -r .permissions.push "$tmp/repo")" != true ]; then
      echo "The token may read $repo but not change it. Pick another repo, or fix the token."
      continue
    fi
    repo=$(jq -r .full_name "$tmp/repo")
    case $repos in *"$(quote "$repo")"*)
      echo "$repo is already on the list."
      continue
      ;;
    esac
    ask base "Its main branch" "$(jq -r .default_branch "$tmp/repo")"
    read -r -p "The command that installs what it needs, such as npm ci (Enter for none): " setup
    read -r -p "The command that tests it, such as npm test (Enter for none): " check
    repos+="  - full_name: $(quote "$repo")
    base: $(quote "$base")
    setup: $(quote "$setup")
    check: $(quote "$check")
"
    read -r -p "Add another repo? [y/N]: " more
    more=${more,,}
    more=${more:0:1}
  done
  cat >"$SETTINGS/config.yaml" <<YAML
# Bellhop's settings. Every option is in $CODE/config.example.yaml.
# After a change, run: sudo systemctl restart bellhop
owner_login: $(quote "$owner")
repos: # nothing else is touched
${repos}ui:
  host: $(quote "$app_host")
  tailscale_login: $(quote "$app_login")
  display_name: $(quote "$name")
YAML
}

settings() {
  id bellhop >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin bellhop
  usermod -aG docker bellhop # the same as root on this server, which does nothing else
  install -d -m 750 -g bellhop "$SETTINGS"
  if [ ! -s "$SETTINGS/env" ] || [ "${1:-}" = tokens ]; then ask_tokens; fi
  make_push_keys
  [ -s "$SETTINGS/config.yaml" ] || ask_settings
  chgrp bellhop "$SETTINGS/config.yaml"
  chmod 640 "$SETTINGS/config.yaml"
  chmod 600 "$SETTINGS/env"
  if ! grep -qF "$app_host" "$SETTINGS/config.yaml"; then
    stop "this server is now called $app_host. Put that after \"host:\" in $SETTINGS/config.yaml, then run this again"
  fi
}

# Whether a container can look up names and reach the internet. containers_online <image> [docker options]
containers_online() {
  local image=$1
  shift
  docker run --rm "$@" "$image" node -e \
    'fetch("https://registry.npmjs.org/", { signal: AbortSignal.timeout(15000) }).then(() => process.exit(0), () => process.exit(1))'
}

check_containers() {
  local base
  base=$(awk '/^FROM/ {print $2; exit}' "$CODE/docker/job/Dockerfile")
  docker image inspect "$base" >/dev/null 2>&1 || docker pull -q "$base" >/dev/null
  containers_online "$base" && return
  # Oracle's images come with rules that refuse passing traffic. Docker puts its own ahead of them when it starts.
  echo "Containers cannot reach the internet yet. Restarting Docker to put its firewall rules first."
  systemctl restart docker
  containers_online "$base" || stop "containers cannot reach the internet. \"iptables -S FORWARD\" shows the rules in the way"
}

build() {
  step "Building Bellhop"
  cd "$CODE"
  corepack pnpm install --frozen-lockfile --reporter=silent
  corepack pnpm build >"$tmp/build" 2>&1 || {
    cat "$tmp/build"
    stop "Bellhop did not build"
  }
  step "Building the image jobs run in (a few minutes the first time)"
  docker build -q --build-arg "BELLHOP_UID=$(id -u bellhop)" -t "$IMAGE" docker/job >/dev/null
}

board() {
  curl -fsS -m 5 -H "Host: $app_host" -H "Tailscale-User-Login: $app_login" "http://127.0.0.1:$port/api/board" 2>/dev/null
}

confirm_no_job() {
  local answer
  [ "$(board | jq -r '.running // 0' 2>/dev/null || true)" = 1 ] || return 0
  read -r -p "Bellhop is working on a job, and a restart will stop it. Go on? [y/N]: " answer
  [[ $answer = [yY]* ]] || stop "nothing was restarted. Run this again when the job is done"
}

start() {
  step "Starting Bellhop"
  install -m 644 "$CODE/deploy/bellhop.service" "$CODE/deploy/bellhop-firewall.service" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable -q bellhop-firewall bellhop
  systemctl restart bellhop-firewall
  systemctl restart bellhop
  local tries=0
  until board >"$tmp/board"; do
    tries=$((tries + 1))
    if [ $tries -ge 30 ]; then
      journalctl -u bellhop -n 15 --no-pager -o cat
      stop "Bellhop did not start. Its last messages are above"
    fi
    sleep 1
  done
}

check_jobs() {
  step "Checking what a job can reach"
  containers_online "$IMAGE" --network bellhop-jobs || stop "a job cannot reach the internet"
  echo "The internet: yes"
  local gateway
  gateway=$(docker network inspect bellhop-jobs --format '{{(index .IPAM.Config 0).Gateway}}')
  # Tries this server and Oracle's metadata address. Neither may answer.
  docker run --rm --network bellhop-jobs "$IMAGE" node -e '
    const open = ([host, port]) => new Promise((done) => {
      const socket = require("net").connect({ host, port, timeout: 3000 });
      socket.on("connect", () => done(true)).on("error", () => done(false)).on("timeout", () => done(false));
    });
    const places = process.argv.slice(1).map((place) => place.split(":"));
    Promise.all(places.map(open)).then((found) => process.exit(found.includes(true) ? 1 : 0));
  ' "$gateway:22" "$gateway:$port" 169.254.169.254:80 || stop "a job can reach this server, and it must not"
  echo "This server and its cloud account: no"
}

share() {
  step "Opening the app to your own devices"
  echo "If a link shows, open it and turn on HTTPS. Leave Funnel off: it would make the app public."
  tailscale serve --bg "$port"
  if tailscale funnel status --json | jq -e '[.AllowFunnel // {} | .[]] | any' >/dev/null; then
    stop "Tailscale Funnel is on, which makes this server public. Turn it off with: sudo tailscale funnel reset"
  fi
}

finish() {
  local token problem
  token=$(jq -r '.pause.token // ""' "$tmp/board")
  problem=$(jq -r '.problems[]' "$tmp/board")
  step "Bellhop is running"
  if [ -n "$token" ]; then
    echo "But the $token token was refused. Run: sudo bash $CODE/deploy/setup.sh tokens"
  fi
  if [ -n "$problem" ]; then echo "$problem"; fi
  echo "On your phone, turn on Tailscale and open: https://$app_host"
  echo "The first visit can take a minute, while Tailscale gets a certificate."
}

main() {
  check_server
  if in_windows; then prepare_windows; fi
  if [ -z "${BELLHOP_SETUP_CURRENT:-}" ]; then install_packages; fi
  get_code "$@"
  install_node
  join_tailscale
  settings "$@"
  port=$(sed -n 's/^ *port: *\([0-9]*\).*/\1/p' "$SETTINGS/config.yaml")
  port=${port:-8787}
  check_containers
  build
  confirm_no_job
  start
  check_jobs
  share
  sleep 2
  board >"$tmp/board"
  finish
}

# On one line, so a new version of this file arriving half way changes nothing.
main "$@"; exit
