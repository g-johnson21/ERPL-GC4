"""Draco: a worked StandScript example. Checked against config/stand.json.

    cd crio
    python -m controller.script check ../scripts/draco --config ../config/stand.json

EVERY NUMBER BELOW IS A PLACEHOLDER. They show the shape of a trip, a permit, a
rule and a sequence with tags that exist on Draco; they are not a safety review
and not a recommendation. The team sets the real thresholds (MIGRATION_PLAN
3.9) and reviews them like any other change to the stand.
"""
from standscript import *

# --- placeholders ----------------------------------------------------------
TANK_TRIP_PSI = 1150         # PLACEHOLDER: above the regulator's abortAbove (1200 in the config is separate)
TANK_RELIEF_PSI = 1050       # PLACEHOLDER: where the relief rule starts venting the LOX tank
MANIFOLD_MIN_PSI = 250       # PLACEHOLDER: LOX manifold pressure that counts as "ox flowing"
purge_time = param(5.0, min=1, max=30, units="s")      # PLACEHOLDER default; tunable from GC


# --- a trip: always on, only effect is a latched ABORT ---------------------
trip(PT4 > TANK_TRIP_PSI, hold=0.05, message=f"LOX tank {PT4:.0f} psi: above the example trip")
trip(PT14 > TANK_TRIP_PSI, hold=0.05, message=f"Fuel tank {PT14:.0f} psi: above the example trip")

# --- a permit: refuse a command unless -------------------------------------
# The fuel main may only open once the LOX main is open (the hot fire opens
# MV-LOX first). Closing MV-F is never blocked: a permit cannot refuse safe.
permit(MV_F, to="open", when=MV_LOX.is_open,
       message="Fuel main needs the LOX main open first (example permit)")


# --- a rule: true every scan -----------------------------------------------
@rule(armed_only=True)
def lox_tank_relief():
    if ton(PT4 > TANK_RELIEF_PSI, 0.2):          # over for 200 ms, not one noisy sample
        open(SV_LOXV)                            # the vent: opening it is toward safe
        bb_ox.disable()


# --- a sequence ------------------------------------------------------------
@sequence(label="Ox lead check (example)", requires_arm=True, confirm=True, style="danger")
def ox_lead_check():
    """Open the LOX main, see manifold pressure rise, close it again."""
    with guard(PT4 < TANK_TRIP_PSI, message="LOX tank pressure above the example limit"):
        log("Ox lead check: opening the LOX main")
        open(MV_LOX)
        if not wait_until(PT5 > MANIFOLD_MIN_PSI, timeout=2.0, hold=0.1):
            warn("LOX manifold did not come up; closing")
            close(MV_LOX)
            return
        wait(0.5)
        close(MV_LOX)
        run(purge_both)


@sequence(label="Purge both sides (example)", requires_arm=True)
def purge_both():
    open(SV_FPURGE)
    open(SV_LOXPURGE)
    wait(purge_time)
    close(SV_FPURGE)
    close(SV_LOXPURGE)
    log(f"Purged for {purge_time:.1f} s")
