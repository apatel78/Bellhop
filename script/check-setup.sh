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
RUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv dbus iptables curl git >/dev/null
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

cat >/usr/local/bin/tailscale <<'FAKE'
#!/bin/sh
echo "$*" >>/var/log/fake-tailscale
case "$1 ${2:-}" in
  "up "*) touch /var/lib/fake-joined ;;
  "funnel status") echo '{}' ;;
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
printf '%s\n' pretend-github sk-ant-api-wrong sk-ant-oat-pretend 'Sam "S"' octocat/gone octocat/hello '' 'npm ci' 'npm test' n |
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

app='curl -fsS -H "Host: bellhop.pretend.ts.net" -H "Tailscale-User-Login: me@example.com" http://127.0.0.1:8787/api/board'
in_box systemctl restart docker
expect "it comes back after Docker restarts" sh -c "for i in \$(seq 30); do $app && exit; sleep 1; done; exit 1"
expect "with its firewall rules" sh -c 'iptables -C DOCKER-USER -i bellhop0 -j BELLHOP-JOBS && iptables -C INPUT -i bellhop0 -j DROP'
docker restart "$BOX" >/dev/null
expect "it comes back after a reboot" sh -c "for i in \$(seq 60); do $app && exit; sleep 1; done; exit 1"
expect "with its firewall rules" sh -c 'iptables -C DOCKER-USER -i bellhop0 -j BELLHOP-JOBS && iptables -C INPUT -i bellhop0 -j DROP'
exit $failed
