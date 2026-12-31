#!/bin/sh
# Runs deploy/setup.sh for real on a fresh Ubuntu 24.04, inside a throwaway container with its own systemd and
# Docker. Tailscale and GitHub are pretend, and so are the tokens. Downloads about 1 GB, so it takes minutes.
# With "windows" after it, the box says it is Ubuntu inside Windows. Both can run side by side.
set -eu
cd "$(dirname "$0")/.."

BOX=bellhop-setup-check-$$
WINDOWS=${1:-}
TMP=$(mktemp -d)
trap 'docker rm -fv "$BOX" >/dev/null 2>&1; rm -rf "$TMP"' EXIT
in_box() { docker exec -i "$BOX" "$@"; }

# The code as it is now, committed or not, as the repo the script clones.
mkdir "$TMP/code"
git ls-files -co --exclude-standard | while read -r file; do [ ! -f "$file" ] || echo "$file"; done | tar -cf - -T - | tar -xf - -C "$TMP/code"
git -C "$TMP/code" init -q --object-format=sha256 -b main
git -C "$TMP/code" add -A
git -C "$TMP/code" -c user.name=check -c user.email=check@example.com -c commit.gpgsign=false commit -qm check

docker build -q -t bellhop-setup-check - >/dev/null <<'IMAGE'
FROM ubuntu:24.04
RUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv dbus dbus-user-session libpam-systemd iproute2 iptables curl git >/dev/null
CMD ["/sbin/init"]
IMAGE
docker run -d --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock -v /var/lib/docker -v /var/lib/containerd \
  --add-host api.github.com:127.0.0.1 --name "$BOX" bellhop-setup-check >/dev/null
docker cp -q "$TMP/code" "$BOX:/src"
in_box chown -R root:root /src

in_box sh -eu <<'BOX'
git config --system url./src.insteadOf https://github.com/apatel78/Bellhop.git
# The kind of rules Oracle's Ubuntu images come with
iptables -A INPUT -m state --state RELATED,ESTABLISHED -j ACCEPT
iptables -A INPUT -i lo -j ACCEPT
iptables -A INPUT -p tcp --dport 22 -j ACCEPT
iptables -A INPUT -j REJECT --reject-with icmp-host-prohibited
iptables -A FORWARD -j REJECT --reject-with icmp-host-prohibited

# Tailscale's own address, which has to come back after a reboot, and late
cat >/etc/systemd/system/pretend-tailnet.service <<'UNIT'
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'sleep 3; ip link add tailnet0 type dummy; ip address add 100.64.0.9/32 dev tailnet0; ip link set tailnet0 up'
[Install]
WantedBy=multi-user.target
UNIT
systemctl enable -q --now pretend-tailnet

cat >/usr/local/bin/tailscale <<'FAKE'
#!/bin/sh
echo "$*" >>/var/log/fake-tailscale
case "$1 ${2:-}" in
  "up "*) touch /var/lib/fake-joined ;;
  "funnel status") echo '{}' ;;
  "ip -4") echo 100.64.0.9 ;;
  "status "*)
    if [ -e /var/lib/fake-joined ]; then
      echo '{"BackendState":"Running","Self":{"DNSName":"bellhop.pretend.ts.net.","UserID":7},"User":{"7":{"LoginName":"me@example.com"}}}'
    else
      echo '{"BackendState":"NeedsLogin"}'
    fi ;;
esac
FAKE
cat >/usr/local/bin/curl <<'FAKE'
#!/bin/sh
for last; do :; done
case $last in
  https://api.github.com/user) echo '{"login":"octocat"}' ;;
  https://api.github.com/repos/octocat/hello) echo '{"full_name":"octocat/Hello","default_branch":"trunk","permissions":{"push":true}}' ;;
  https://api.github.com/*) echo "404" >&2; exit 22 ;;
  *) exec /usr/bin/curl "$@" ;;
esac
FAKE
chmod +x /usr/local/bin/tailscale /usr/local/bin/curl
BOX

if [ "$WINDOWS" = windows ]; then
  in_box sh -c 'printf "#!/bin/sh\necho wsl\n" >/usr/local/bin/systemd-detect-virt && chmod +x /usr/local/bin/systemd-detect-virt
    printf "[user]\ndefault=sam\n[automount]\nenabled = true\n" >/etc/wsl.conf'
  echo "--- in Windows, the first run only closes off Windows"
  in_box bash /src/deploy/setup.sh </dev/null | grep "wsl --shutdown"
  in_box cat /etc/wsl.conf
  in_box sh -c '! command -v docker' # nothing was installed yet
fi

echo "--- first run: a wrong Claude token, a repo that is not there, then the right ones"
printf '%s\n' pretend-github sk-ant-api-wrong sk-ant-oat-pretend 'Sam "S"' octocat/gone octocat/hello '' 'npm ci' 'npm test' n '' |
  in_box bash /src/deploy/setup.sh
in_box sh -c 'sha256sum </etc/bellhop/env >/tmp/env-before'
echo "--- second run: nothing to ask"
in_box bash /src/deploy/setup.sh </dev/null

failed=0
expect() { # what command...
  what=$1
  shift
  if in_box "$@" >/dev/null 2>&1; then echo "ok    $what"; else echo "WRONG $what"; failed=1; fi
}
echo "--- after"
in_box cat /etc/bellhop/config.yaml
expect "the token file is for root only" sh -c '[ "$(stat -c "%a %U" /etc/bellhop/env)" = "600 root" ]'
expect "it has keys for notifications, which a second run keeps" sh -c '[ "$(grep -cE "^PUSH_(PUBLIC|PRIVATE)_KEY=[A-Za-z0-9_-]{43,}$" /etc/bellhop/env)" = 2 ] && [ "$(sha256sum </etc/bellhop/env)" = "$(cat /tmp/env-before)" ]'
expect "other users cannot read the data or settings" sh -c '! setpriv --reuid nobody --clear-groups ls /var/lib/bellhop && ! setpriv --reuid nobody --clear-groups cat /etc/bellhop/config.yaml'
expect "no token in the logs" sh -c '! journalctl | grep -qE "pretend-github|sk-ant-oat-pretend"'
expect "the app listens on this server only" sh -c 'ss -ltnH "sport = :8787" | grep -q 127.0.0.1 && ! ss -ltnH "sport = :8787" | grep -qv 127.0.0.1'
expect "Tailscale was joined once" sh -c '[ "$(grep -c "^up" /var/log/fake-tailscale)" = 1 ]'
expect "a job image user matches bellhop" sh -c '[ "$(docker run --rm bellhop-job id -u)" = "$(id -u bellhop)" ]'
expect "Claude Code is in the job image" docker run --rm bellhop-job claude --version

if [ "$WINDOWS" = windows ]; then
  expect "Windows files and programs are closed off, and the rest is kept" sh -c '[ "$(tr -d "\n" </etc/wsl.conf)" = "[user]default=sam[automount]enabled=false[boot]systemd=true[interop]enabled=false" ]'
  expect "jobs look names up at public servers" sh -c 'docker run --rm --network bellhop-jobs bellhop-job cat /etc/resolv.conf | grep -q "1.1.1.1"'
fi

as_bellhop='runuser -u bellhop -- env HOME=/var/lib/bellhop/orca ORCA_USER_DATA_PATH=/var/lib/bellhop/orca'
expect "Orca listens on the Tailscale address only" sh -c 'ss -ltnH "sport = :6768" | grep -qF "100.64.0.9:6768" && ! ss -ltnH "sport = :6768" | grep -qvF "100.64.0.9:6768"'
expect "Bellhop can use Orca" sh -c "$as_bellhop orca-ide worktree list --environment=home --json | jq -e .ok"
expect "Orca's user cannot read Bellhop's files" sh -c '! runuser -u orca -- ls /var/lib/bellhop && ! runuser -u orca -- ls /etc/bellhop && ! runuser -u orca -- touch /srv/bellhop/x /srv/bellhop/repos/x && runuser -u orca -- ls /srv/bellhop/repos'
expect "nor use Docker, sudo or the app" sh -c '! runuser -u orca -- docker ps && ! runuser -u orca -- sudo -n true && ! runuser -u orca -- curl -fsS -m 3 http://127.0.0.1:8787/'
expect "its token is its own" sh -c '[ "$(stat -c "%a %U" /home/orca/.config/bellhop.env)" = "600 orca" ] && ! runuser -u bellhop -- cat /home/orca/.config/bellhop.env'
expect "Orca has its token and sends no telemetry" sh -c 'tr "\0" "\n" </proc/$(pgrep -u orca -f "serve --supervise" | head -1)/environ >/tmp/e; grep -q ^CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-pretend /tmp/e && grep -q ^DO_NOT_TRACK=1 /tmp/e && ! grep -q pretend-github /tmp/e'
expect "Claude Code is there for it" sh -c 'runuser -u orca -- claude --version | grep -qF "$(sed -n "s/^ARG CLAUDE_CODE_VERSION=//p" /opt/bellhop/docker/job/Dockerfile)"'
expect "no pairing link in the logs" sh -c '! journalctl | grep -q "orca://pair"'
expect "a pairing link on request" sh -c 'bash /opt/bellhop/deploy/setup.sh pair | grep -q "orca://pair"'
# A second device connects, is found in the list and is cut off. Bellhop's own way in stays.
in_box tee /tmp/lost.sh >/dev/null <<'LOST'
setup="bash /opt/bellhop/deploy/setup.sh pair"
lost="env HOME=/tmp/lost ORCA_USER_DATA_PATH=/tmp/lost orca-ide"
mkdir -p /tmp/lost
link=$($setup | grep -oE 'orca://pair[^[:space:]]+' | head -1)
$lost environment add --name lost --pairing-code "$link" --json >/dev/null
$lost worktree list --environment=lost --json | jq -e .ok >/dev/null || exit 1
$setup list
$setup remove "$($setup list | sed -n 's/  Bellhop itself$//p')" && exit 1
$setup remove "$($setup list | sed -n 's/  computer, .*//p')" || exit 1
! $lost worktree list --environment=lost --json | jq -e .ok
LOST
echo "--- a lost device"
in_box bash /tmp/lost.sh && echo "ok    a lost device can be cut off" || { echo "WRONG a lost device can be cut off"; failed=1; }
expect "and Bellhop still gets in" sh -c "$as_bellhop orca-ide worktree list --environment=home --json | jq -e .ok"
printf '%s\n' pretend-push | in_box bash /opt/bellhop/deploy/setup.sh push >/dev/null
expect "Orca can be given a token to push with" sh -c '[ "$(cat /home/orca/.git-credentials)" = "https://octocat:pretend-push@github.com" ] && [ "$(stat -c "%a %U" /home/orca/.git-credentials)" = "600 orca" ]'

# A question of today is gone after going back to yesterday, and is there again after undoing that.
in_box tee /tmp/restore.sh >/dev/null <<'RESTORE'
set -eu
setup="bash /opt/bellhop/deploy/setup.sh restore"
data=/var/lib/bellhop
sql() { (cd $data && runuser -u bellhop -- /opt/node24/bin/node -e 'const D = require("/opt/bellhop/node_modules/better-sqlite3"); const db = new D(process.argv[1]); const q = db.prepare(process.argv[2]); console.log(q.reader ? Object.values(q.get())[0] : q.run().changes)' "$1" "$2"); }
add() { sql "$1" "INSERT INTO jobs (kind, state, title, ask_id, created_at) VALUES ('run', '$2', '$3', 1, '2026-01-01T00:00:00Z')" >/dev/null; }
titles() { sql $data/bellhop.db "SELECT group_concat(title || ' ' || state, ', ') FROM (SELECT * FROM jobs ORDER BY id)"; }
for i in $(seq 60); do ls $data/backups/bellhop-*.db >/dev/null 2>&1 && break; sleep 1; done
backup=$(ls $data/backups/bellhop-*.db)
add "$backup" answered old; add "$backup" queued waiting
systemctl stop bellhop; add $data/bellhop.db answered new; systemctl start bellhop
echo "not a database" >/tmp/bad.db
if echo y | $setup /tmp/bad.db; then exit 1; fi
[ "$(titles)" = "new answered" ]
if printf '%s\n' 1 n | $setup; then exit 1; fi
[ "$(titles)" = "new answered" ]
printf '%s\n' 1 y | $setup
[ "$(titles)" = "old answered, waiting stopped" ]
before=$(ls $data/backups/before-restore-*.db)
echo y | $setup "$before"
[ "$(titles)" = "new answered" ]
[ "$(stat -c "%a %U" $data/bellhop.db)" = "600 bellhop" ] && [ ! -e $data/restore.db ]
RESTORE
echo "--- a restore"
in_box bash /tmp/restore.sh && echo "ok    a backup can be put back, and that can be undone" || { echo "WRONG a backup can be put back, and that can be undone"; failed=1; }

app='curl -fsS -H "Host: bellhop.pretend.ts.net" -H "Tailscale-User-Login: me@example.com" http://127.0.0.1:8787/api/board'
in_box systemctl restart docker
expect "it comes back after Docker restarts" sh -c "for i in \$(seq 30); do $app && exit; sleep 1; done; exit 1"
expect "with its firewall rules" sh -c 'iptables -C DOCKER-USER -i bellhop0 -j BELLHOP-JOBS && iptables -C INPUT -i bellhop0 -j DROP'
docker restart "$BOX" >/dev/null
expect "it comes back after a reboot" sh -c "for i in \$(seq 60); do $app && exit; sleep 1; done; exit 1"
expect "with its firewall rules" sh -c 'iptables -C DOCKER-USER -i bellhop0 -j BELLHOP-JOBS && iptables -C INPUT -i bellhop0 -j DROP'
expect "and Orca" sh -c "for i in \$(seq 60); do $as_bellhop orca-ide worktree list --environment=home --json | jq -e .ok && exit; sleep 1; done; exit 1"
exit $failed
