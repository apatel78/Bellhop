#!/bin/sh
# Keeps job containers away from this server, its private network and the cloud metadata service.
# Run as root, after Docker starts and before Bellhop. Safe to run again.
#
# Jobs sit on the Docker network "bellhop-jobs", whose bridge is always called bellhop0.
set -eu

BRIDGE=bellhop0
STAMP=/run/bellhop-firewall
rm -f "$STAMP"

# Traffic passing through this server. Docker sends all of it to DOCKER-USER first.
iptables -N BELLHOP-JOBS 2>/dev/null || iptables -F BELLHOP-JOBS
for range in 100.64.0.0/10 169.254.0.0/16; do # Tailscale devices, cloud metadata
  iptables -A BELLHOP-JOBS -d "$range" -p udp --dport 53 -j RETURN # DNS still has to work
  iptables -A BELLHOP-JOBS -d "$range" -p tcp --dport 53 -j RETURN
  iptables -A BELLHOP-JOBS -d "$range" -j DROP
done

# Puts a rule first in its chain, once.
first() {
  tables=$1 chain=$2
  shift 2
  while "$tables" -D "$chain" "$@" 2>/dev/null; do :; done
  "$tables" -I "$chain" 1 "$@"
  "$tables" -C "$chain" "$@"
}

first iptables DOCKER-USER -i "$BRIDGE" -j BELLHOP-JOBS
# Traffic to this server itself never reaches DOCKER-USER.
first iptables INPUT -i "$BRIDGE" -j DROP
if ip6tables -L INPUT >/dev/null 2>&1; then
  first ip6tables INPUT -i "$BRIDGE" -j DROP
  first ip6tables FORWARD -i "$BRIDGE" -j DROP
fi

# /run is emptied at boot, so Bellhop cannot start on a server where this has not run.
touch "$STAMP"
echo "Bellhop firewall rules are in place."
