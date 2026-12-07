# Deploying the controller to a cRIO

Copies `crio/controller` to a cRIO over SSH, installs it to start at boot, and
can roll back to the previous copy.

**The install scripts have not been run against a real cRIO.** The assumptions
about NI Linux RT below are UNVERIFIED unless the text says otherwise. Check each
one on the bench (Phase 0.3 of `docs/crio/MIGRATION_PLAN.md`) before trusting an
install, and fix it in `crio-deploy.conf`, which is the only place they live.

## Use

From a club Windows laptop (needs the OpenSSH client that ships with Windows 10/11,
and an SSH key the cRIO accepts: the scripts never ask for a password):

    cd crio\deploy
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action install
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action status
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action rollback
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action uninstall
    .\Deploy-Crio.ps1 -Action install -DryRun         # print every command, run none

Options for `install`: `-HardwareFile config\hardware-crio.json` leaves a wiring
file on the cRIO to be used until GC sends a bundle (the bundle's wiring replaces
it); `-Token <secret>` installs a shared secret GC must present (give GC the same
one with `--crio-token` or `GC_CRIO_TOKEN`).

`deploy.sh <host> install|rollback|status|uninstall` does the same from a POSIX
shell. It is a thin twin and equally untested.

## What `install` does

1. Stages a clean copy of `crio/controller` (no `__pycache__`), stamped with a
   `RELEASE` file (time and git revision).
2. `scp`s it to `<CRIO_BASE>/incoming/<release>/controller` on the cRIO.
3. Runs `remote-install.sh` there (sent over SSH, nothing is left on the cRIO):
   moves it to `<CRIO_BASE>/releases/<release>`, points `current` at it and
   `previous` at what `current` was, writes `<CRIO_BASE>/run.sh` and the init
   script, enables it at boot, restarts the service, and prunes old releases.

The service runs:

    python3 -m controller --io daqmx --state-dir <CRIO_BASE>/state --log-dir <CRIO_BASE>/logs \
        --listen-host 0.0.0.0 --listen-port 7400 --node gse --stand-name Draco --scan-hz 100

`state/` holds the activated bundle, so the controller boots into the last
configuration without GC. `logs/` holds the black box and `controller.out`
(stdout and stderr of the service).

`rollback` swaps `current` and `previous` and restarts. It does not touch
`state/`: the configuration the controller was given stays as it was.

## Assumptions to verify

Measured on the club's cRIO-9047 (NI Linux RT 11.6): the SSH user `admin` and
`/usr/bin/python3` (3.12.13) are correct. The assumption about DAQmx device
names (`cRIO1Mod3`) was WRONG: the chassis is `cRIO1` and the modules are
`Mod1`..`Mod7`, and the controller now takes names from DAQmx enumeration. The
`nidaqmx` Python package is not installed (and there is no internet); the
controller uses the C library through ctypes (`controller/io/daqmx_c.py`), so
nothing has to be installed. Everything else below is still UNVERIFIED. Before
relying on an install, run the hardware smoke test from a copy of `crio/` on the
cRIO: `python3 -m tools.daqmx_smoke` (read-only; see its docstring).

| Assumption | Where it is set | Check on the bench |
|---|---|---|
| SSH as `admin` works with a key, and `admin` can write `/etc/init.d` and run `update-rc.d` | `CRIO_USER` | `ssh admin@<crio> id` and `ls -ld /etc/init.d` |
| The service manager is sysvinit (`/etc/init.d` scripts, `update-rc.d`) | `CRIO_INIT_DIR`, `remote-install.sh` (`write_init_script`, `enable_at_boot`) | `ls /etc/init.d`, `which update-rc.d systemctl` |
| Python 3 is at `/usr/bin/python3` and can load the NI-DAQmx C library through ctypes (there is no `nidaqmx` Python package on the cRIO and none is needed) | `CRIO_PYTHON` | `/usr/bin/python3 -c "import ctypes; ctypes.CDLL('libnidaqmx.so.1')"` (install records a warning if this fails) |
| Install location `/home/admin/gc4` is persistent and has room for logs | `CRIO_BASE` | `df -h /home/admin` |
| `/var/run` is writable by the service account for the pid file | `CRIO_PIDFILE` | `touch /var/run/x` |
| `nohup`, `readlink`, `ln -sfn`, `tail` exist (busybox is enough) | `remote-install.sh` | run the script's `status` |
| The cRIO's firewall lets TCP 7400 in from the laptop | `CRIO_LISTEN_PORT` | `Test-NetConnection <crio> -Port 7400` |

The script was exercised only as far as a laptop can: the PowerShell script's
`-DryRun` output, a POSIX syntax check of both shell scripts, and a run of
`remote-install.sh` against a scratch directory with a stand-in for Python
(install, status, uninstall; the symlink-based rollback could not be exercised
because the Windows shell used does not make real symlinks).

## Not done

- A systemd unit (if the target uses systemd, the init script has to become one).
- Installing Python or NI-DAQmx on the cRIO: both are already there (Phase 0.3).
- Any firewall, user or time-sync setup on the cRIO.
