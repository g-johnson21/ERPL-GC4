"""Draco: a worked StandScript example. Checked against config/stand.json.

    cd crio
    python -m controller.script check ../scripts/draco --config ../config/stand.json

EVERY NUMBER BELOW IS A PLACEHOLDER. They show the shape of a trip, a permit, a
rule and a sequence with tags that exist on Draco; they are not a safety review
and not a recommendation. The team sets the real thresholds (MIGRATION_PLAN
3.9) and reviews them like any other change to the stand.
"""
from standscript import *

# %% Placeholders
# --- placeholders ----------------------------------------------------------
TANK_TRIP_PSI = 1150         # PLACEHOLDER: above the regulator's abortAbove (1200 in the config is separate)
TANK_RELIEF_PSI = 1050       # PLACEHOLDER: where the relief rule starts venting the LOX tank
MANIFOLD_MIN_PSI = 100
CHAMBER_MIN_PSI = 300
OX_LEAD = 0.3
FUEL_LAG = 0.3
purge_time = param(5.0, min=1, max=30, units="s")
hotfire_time = param(5.0, min=3, max=15, units="s")


# %% Trips
# --- a trip: always on, only effect is a latched ABORT ---------------------
trip(PT4 > TANK_TRIP_PSI, hold=0.05, message=f"LOX tank {PT4:.0f} psi: above the example trip")
trip(PT14 > TANK_TRIP_PSI, hold=0.05, message=f"Fuel tank {PT14:.0f} psi: above the example trip")

# %% Permit
# --- a permit: refuse a command unless -------------------------------------


# %% Rule
# --- a rule: true every scan -----------------------------------------------
@rule(armed_only=True)
def lox_tank_relief():
    if ton(PT4 > TANK_RELIEF_PSI, 0.2):          # over for 200 ms, not one noisy sample
        open(SV_LOXV)                            # the vent: opening it is toward safe
        bb_ox.disable()


# %% Sequences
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

@sequence(label="Safe Shutdown")
def safe_shutdown():
    close(MV_LOX)
    bb_ox.disable()
    bb_fuel.disable()
    open(SV_LOXPURGE)
    open(SV_FPURGE)
    wait(0.1)
    close(MV_F)
    wait(5.0)
    close(SV_LOXPURGE)
    close(SV_FPURGE)

@sequence(label="Purge both sides (example)", requires_arm=True)
def purge_both():
    open(SV_FPURGE)
    open(SV_LOXPURGE)
    wait(purge_time)
    close(SV_FPURGE)
    close(SV_LOXPURGE)
    log(f"Purged for {purge_time:.1f} s")
    
@sequence(label="Hotfire", requires_arm=True, confirm=True, style="danger")
def hotfire():
    # Guard constantly checks for tank overpressure throughout the entire hotfire
    with guard(PT4 < TANK_TRIP_PSI and PT14 < TANK_TRIP_PSI, message="Tank overpressure"):
        log("Opening LOX Main")
        open(MV_LOX)
        
        # Ensure MOV actually opens by looking for LOX Manifold to be greater than a set minimum value
        if not wait_until(PT5 > MANIFOLD_MIN_PSI, timeout=OX_LEAD, hold=0.1):
            warn("LOX manifold did not come up; closing")
            run(safe_shutdown)
            return
        
        # If passes LOX manifold check, open main fuel valve
        open(MV_F)
        
        # Ensure combustion starts by looking at chamber pressure 
        if not wait_until(PT0 > CHAMBER_MIN_PSI, timeout=0.5):
            warn("Chamber pressure too low; aborting")
            run(safe_shutdown)
            return
        
        # Once both valves are open, wait for preset hotfire time
        wait(hotfire_time)
        
        # At the end of the hotfire open both purges before opening run valves 
        open(SV_LOXPURGE)
        open(SV_FPURGE)
        
        # Close LOX run valve
        close(MV_LOX)
        
        # Wait for fuel lag
        wait(FUEL_LAG)
        
        # Close Fuel run valve
        close(MV_F)
        
        # Allow purges to run for 5 seconds
        wait(5.0)
        close(SV_LOXPURGE)
        close(SV_FPURGE)
        
        