#!/bin/sh
# remote-install.sh -- runs ON THE cRIO. Sent over SSH by Deploy-Crio.ps1 or
# deploy.sh:   ssh user@crio "CRIO_BASE=... sh -s -- install <release>" < remote-install.sh
#
#   install <release>   take the uploaded copy in $CRIO_BASE/incoming/<release>,
#                       make it "current" (the old "current" becomes "previous"),
#                       write the launcher and the boot script, restart the service
#   rollback            swap "current" and "previous", restart
#   status              what is installed and whether it is running
#   uninstall           stop the service and remove the boot script (files are kept)
#
# EVERY assumption about NI Linux RT here is UNVERIFIED (nobody has run this on a
# cRIO): the service manager (sysvinit: /etc/init.d + update-rc.d), the Python
# path, the install location, the account. They all come from crio-deploy.conf
# through the environment, so changing one is a change to that file. POSIX sh
# only (busybox ash is enough); no bashisms.

set -u

: "${CRIO_BASE:?CRIO_BASE is not set}"
: "${CRIO_PYTHON:?CRIO_PYTHON is not set}"
: "${CRIO_SERVICE:?CRIO_SERVICE is not set}"
: "${CRIO_INIT_DIR:?CRIO_INIT_DIR is not set}"
LISTEN_HOST="${CRIO_LISTEN_HOST:-0.0.0.0}"
LISTEN_PORT="${CRIO_LISTEN_PORT:-7400}"
NODE="${CRIO_NODE:-gse}"
STAND_NAME="${CRIO_STAND_NAME:-}"
SCAN_HZ="${CRIO_SCAN_HZ:-100}"
KEEP="${CRIO_KEEP_RELEASES:-5}"

RELEASES="$CRIO_BASE/releases"
STATE="$CRIO_BASE/state"
LOGS="$CRIO_BASE/logs"
INIT="$CRIO_INIT_DIR/$CRIO_SERVICE"
PIDFILE="${CRIO_PIDFILE:-/var/run/$CRIO_SERVICE.pid}"

say() { echo "[remote-install] $*"; }
die() { echo "[remote-install] ERROR: $*" >&2; exit 1; }

service_restart() {
  if [ -x "$INIT" ]; then
    "$INIT" stop >/dev/null 2>&1 || true
    "$INIT" start || die "the service did not start: $INIT start failed"
    sleep 3
    "$INIT" status || say "WARNING: the service is not running; see $LOGS/controller.out"
  else
    say "WARNING: no boot script at $INIT, nothing restarted"
  fi
}

write_launcher() {
  # The command line the boot script runs. Regenerated on every install so a
  # settings change takes effect with the next deploy.
  cat > "$CRIO_BASE/run.sh" <<EOF
#!/bin/sh
# Written by remote-install.sh. Do not edit: change crio-deploy.conf and deploy again.
cd "$CRIO_BASE/current" || exit 1
EXTRA=""
# A wiring file left here by -HardwareFile is the wiring used until GC sends a bundle.
[ -f "$CRIO_BASE/hardware.json" ] && EXTRA="\$EXTRA --hardware $CRIO_BASE/hardware.json"
# A shared secret GC must present, if one was installed (mode 600).
[ -f "$CRIO_BASE/token" ] && EXTRA="\$EXTRA --token \$(cat $CRIO_BASE/token)"
exec "$CRIO_PYTHON" -m controller --io daqmx \\
  --state-dir "$STATE" --log-dir "$LOGS" \\
  --listen-host "$LISTEN_HOST" --listen-port "$LISTEN_PORT" \\
  --node "$NODE" --stand-name "$STAND_NAME" --scan-hz "$SCAN_HZ" \$EXTRA
EOF
  chmod 755 "$CRIO_BASE/run.sh"
}

write_init_script() {
  # A plain sysvinit script: pidfile, nohup, no start-stop-daemon.
  cat > "$INIT" <<EOF
#!/bin/sh
### BEGIN INIT INFO
# Provides:          $CRIO_SERVICE
# Required-Start:    \$network \$local_fs
# Required-Stop:     \$network \$local_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: GC-4 cRIO controller
### END INIT INFO
PIDFILE="$PIDFILE"
RUN="$CRIO_BASE/run.sh"
OUT="$LOGS/controller.out"

running() { [ -f "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; }

case "\$1" in
  start)
    if running; then echo "$CRIO_SERVICE already running"; exit 0; fi
    mkdir -p "$LOGS" "$STATE"
    nohup "\$RUN" >> "\$OUT" 2>&1 &
    echo \$! > "\$PIDFILE"
    echo "$CRIO_SERVICE started"
    ;;
  stop)
    if running; then
      kill "\$(cat "\$PIDFILE")"
      i=0
      while running && [ \$i -lt 50 ]; do sleep 0.1; i=\$((i + 1)); done
      running && kill -9 "\$(cat "\$PIDFILE")"
    fi
    rm -f "\$PIDFILE"
    echo "$CRIO_SERVICE stopped"
    ;;
  restart)
    "\$0" stop; "\$0" start
    ;;
  status)
    if running; then echo "$CRIO_SERVICE running (pid \$(cat "\$PIDFILE"))"; exit 0; fi
    echo "$CRIO_SERVICE not running"; exit 3
    ;;
  *)
    echo "usage: \$0 {start|stop|restart|status}"; exit 2
    ;;
esac
EOF
  chmod 755 "$INIT"
}

enable_at_boot() {
  # UNVERIFIED: update-rc.d exists on NI Linux RT images with sysvinit.
  if command -v update-rc.d >/dev/null 2>&1; then
    update-rc.d "$CRIO_SERVICE" defaults 99 >/dev/null 2>&1 \
      && say "enabled at boot (update-rc.d)" \
      || say "WARNING: update-rc.d failed; the service will NOT start at boot until it is enabled by hand"
  else
    say "WARNING: update-rc.d not found; enable $INIT at boot by hand (service manager is UNVERIFIED)"
  fi
}

prune() {
  cur="$(readlink "$CRIO_BASE/current" 2>/dev/null)"
  prev="$(readlink "$CRIO_BASE/previous" 2>/dev/null)"
  n=0
  for d in $(ls -1d "$RELEASES"/* 2>/dev/null | sort -r); do
    n=$((n + 1))
    [ "$n" -le "$KEEP" ] && continue
    [ "$d" = "$cur" ] && continue
    [ "$d" = "$prev" ] && continue
    rm -rf "$d"
    say "removed old release $d"
  done
}

cmd_install() {
  rel="${1:-}"
  [ -n "$rel" ] || die "install needs a release name"
  src="$CRIO_BASE/incoming/$rel"
  [ -d "$src/controller" ] || die "nothing uploaded at $src/controller"
  command -v "$CRIO_PYTHON" >/dev/null 2>&1 || [ -x "$CRIO_PYTHON" ] || say "WARNING: $CRIO_PYTHON not found on this cRIO (CRIO_PYTHON is UNVERIFIED)"
  "$CRIO_PYTHON" -c "import ctypes; ctypes.CDLL('libnidaqmx.so.1')" 2>/dev/null || say "WARNING: $CRIO_PYTHON cannot load libnidaqmx.so.1; the controller will exit naming Phase 0.3"
  mkdir -p "$RELEASES" "$STATE" "$LOGS"
  [ -e "$RELEASES/$rel" ] && die "release $rel already exists"
  mv "$src" "$RELEASES/$rel" || die "could not move the upload into place"
  if [ -L "$CRIO_BASE/current" ]; then
    ln -sfn "$(readlink "$CRIO_BASE/current")" "$CRIO_BASE/previous"
  fi
  ln -sfn "$RELEASES/$rel" "$CRIO_BASE/current"
  write_launcher
  write_init_script
  enable_at_boot
  service_restart
  prune
  say "installed $rel; previous is $(readlink "$CRIO_BASE/previous" 2>/dev/null || echo none)"
}

cmd_rollback() {
  [ -L "$CRIO_BASE/previous" ] || die "there is no previous copy to roll back to"
  cur="$(readlink "$CRIO_BASE/current")"
  prev="$(readlink "$CRIO_BASE/previous")"
  [ -d "$prev" ] || die "the previous copy ($prev) is gone"
  ln -sfn "$prev" "$CRIO_BASE/current"
  ln -sfn "$cur" "$CRIO_BASE/previous"
  say "rolled back: current is now $prev (was $cur)"
  service_restart
}

cmd_status() {
  say "base:     $CRIO_BASE"
  say "current:  $(readlink "$CRIO_BASE/current" 2>/dev/null || echo none)"
  say "previous: $(readlink "$CRIO_BASE/previous" 2>/dev/null || echo none)"
  [ -x "$INIT" ] && "$INIT" status || say "no boot script at $INIT"
  [ -f "$LOGS/controller.out" ] && { say "last lines of $LOGS/controller.out:"; tail -n 15 "$LOGS/controller.out"; }
  return 0
}

cmd_uninstall() {
  [ -x "$INIT" ] && "$INIT" stop
  command -v update-rc.d >/dev/null 2>&1 && update-rc.d -f "$CRIO_SERVICE" remove >/dev/null 2>&1
  rm -f "$INIT"
  say "boot script removed; files under $CRIO_BASE are kept"
}

case "${1:-}" in
  install)   shift; cmd_install "$@" ;;
  rollback)  cmd_rollback ;;
  status)    cmd_status ;;
  uninstall) cmd_uninstall ;;
  *) die "usage: sh -s -- {install <release>|rollback|status|uninstall}" ;;
esac
