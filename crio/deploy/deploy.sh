#!/bin/sh
# deploy.sh -- the POSIX twin of Deploy-Crio.ps1, for a Linux or macOS laptop.
#
#   ./deploy.sh <crio-host> install [wiring-file]
#   ./deploy.sh <crio-host> rollback | status | uninstall
#
# Settings come from crio-deploy.conf beside this script. EVERY assumption about
# NI Linux RT is UNVERIFIED (see that file and README.md). Not tested against a
# real cRIO.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
host="${1:?usage: deploy.sh <crio-host> {install [wiring-file]|rollback|status|uninstall}}"
action="${2:-status}"
hardware="${3:-}"

# shellcheck disable=SC1091
. "$here/crio-deploy.conf"
user="${CRIO_USER:-admin}"
target="$user@$host"
ssh_opts="-o BatchMode=yes -o ConnectTimeout=10"
envs="CRIO_BASE=$CRIO_BASE CRIO_PYTHON=$CRIO_PYTHON CRIO_SERVICE=$CRIO_SERVICE CRIO_INIT_DIR=$CRIO_INIT_DIR \
CRIO_PIDFILE=$CRIO_PIDFILE CRIO_LISTEN_HOST=$CRIO_LISTEN_HOST CRIO_LISTEN_PORT=$CRIO_LISTEN_PORT CRIO_NODE=$CRIO_NODE \
CRIO_STAND_NAME=$CRIO_STAND_NAME CRIO_SCAN_HZ=$CRIO_SCAN_HZ CRIO_KEEP_RELEASES=$CRIO_KEEP_RELEASES"

remote() { # shellcheck disable=SC2086
  tr -d '\r' < "$here/remote-install.sh" | ssh $ssh_opts "$target" "$envs sh -s -- $*"; }

case "$action" in
  status|rollback|uninstall) remote "$action" ;;
  install)
    repo="$(cd "$here/../.." && pwd)"
    stamp="$(date +%Y%m%d-%H%M%S)"
    rev="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || true)"
    release="$stamp${rev:+-$rev}"
    stage="$(mktemp -d)"
    trap 'rm -rf "$stage"' EXIT
    cp -R "$repo/crio/controller" "$stage/controller"
    find "$stage" -name __pycache__ -type d -prune -exec rm -rf {} +
    printf '%s\n' "$release" > "$stage/controller/RELEASE"
    incoming="$CRIO_BASE/incoming/$release"
    # shellcheck disable=SC2086
    ssh $ssh_opts "$target" "mkdir -p $incoming && rm -rf $incoming/controller"
    # shellcheck disable=SC2086
    scp $ssh_opts -r "$stage/controller" "$target:$incoming/"
    if [ -n "$hardware" ]; then
      # shellcheck disable=SC2086
      scp $ssh_opts "$hardware" "$target:$CRIO_BASE/hardware.json"
    fi
    remote install "$release"
    ;;
  *) echo "unknown action: $action" >&2; exit 2 ;;
esac
