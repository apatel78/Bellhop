#!/bin/sh
# Checks deploy/firewall.sh with real rules, inside a throwaway Docker-in-Docker container.
# This computer's own firewall is not touched. Needs Docker.
set -eu
cd "$(dirname "$0")/.."

BOX=bellhop-firewall-check-$$
trap 'docker rm -fv "$BOX" >/dev/null 2>&1' EXIT
docker pull -q alpine:3 >/dev/null &
docker pull -q docker:29-dind >/dev/null &
wait
docker run -d --privileged --name "$BOX" -v "$PWD/deploy:/deploy:ro" docker:29-dind >/dev/null
in_box() { docker exec -i "$BOX" "$@"; }
until in_box docker info >/dev/null 2>&1; do sleep 0.3; done
docker save alpine:3 | in_box docker load -q >/dev/null

in_box apk add -q iproute2

# A pretend neighbour with a Tailscale address and the metadata address, serving ports 80 and 53.
in_box sh -eu <<'BOX'
ip netns add far
ip link add near0 type veth peer name far0 netns far
ip addr add 192.0.2.1/24 dev near0
ip link set near0 up
ip -n far addr add 192.0.2.2/24 dev far0
ip -n far addr add 100.64.0.5/32 dev far0
ip -n far addr add 169.254.169.254/32 dev far0
ip -n far addr add 192.168.77.5/32 dev far0
ip -n far addr add 10.77.0.5/32 dev far0
ip -n far link set far0 up
ip -n far link set lo up
ip -n far route add default via 192.0.2.1
ip route add 100.64.0.5/32 via 192.0.2.2
ip route add 169.254.169.254/32 via 192.0.2.2
ip route add 192.168.77.5/32 via 192.0.2.2
ip route add 10.77.0.5/32 via 192.0.2.2
for port in 80 53; do ip netns exec far nc -lk -p $port -e echo hi & done >/dev/null 2>&1
nc -lk -p 8787 -e echo hi >/dev/null 2>&1 &
docker network create -o com.docker.network.bridge.name=bellhop0 bellhop-jobs >/dev/null
docker run -d --name job --network bellhop-jobs alpine:3 sleep 600 >/dev/null
BOX
GATEWAY=$(in_box docker network inspect bellhop-jobs --format '{{(index .IPAM.Config 0).Gateway}}')

failed=0
expect() { # yes|no address port what
  if in_box docker exec job nc -w 2 "$2" "$3" </dev/null 2>/dev/null | grep -q hi; then got=yes; else got=no; fi
  if [ "$got" = "$1" ]; then echo "ok    $4: $got"; else echo "WRONG $4: $got, expected $1"; failed=1; fi
}

echo "Before the rules, a job can reach:"
expect yes 100.64.0.5 80 "a Tailscale device"
expect yes 169.254.169.254 80 "cloud metadata"
expect yes "$GATEWAY" 8787 "this server"
expect yes 192.168.77.5 80 "a device at home"
expect yes 10.77.0.5 80 "a device in an office"
in_box sh /deploy/firewall.sh
in_box sh /deploy/firewall.sh # running it twice must be fine
echo "After:"
expect no 100.64.0.5 80 "a Tailscale device"
expect no 169.254.169.254 80 "cloud metadata"
expect no "$GATEWAY" 8787 "this server"
expect no 192.168.77.5 80 "a device at home"
expect no 10.77.0.5 80 "a device in an office"
expect yes 169.254.169.254 53 "DNS at the metadata address"
expect yes 192.0.2.2 80 "the internet"
local_app() { in_box su -s /bin/sh "$1" -c 'nc -w 2 127.0.0.1 8787 </dev/null' 2>/dev/null | grep -q hi; }
if local_app root; then echo "ok    root on this server can open the app"; else echo "WRONG root cannot open the app"; failed=1; fi
if local_app nobody; then echo "WRONG another user can open the app"; failed=1; else echo "ok    other users on this server cannot"; fi
[ "$(in_box iptables -S DOCKER-USER | grep -c BELLHOP-JOBS)" = 1 ] || { echo "WRONG rules were added twice"; failed=1; }
exit $failed
