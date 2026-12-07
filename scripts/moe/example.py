"""MOE: a worked StandScript example. Checked against config/moe.json.

    cd crio
    python -m controller.script check ../scripts/moe --config ../config/moe.json

EVERY NUMBER BELOW IS A PLACEHOLDER. They show the shape of a trip, a permit, a
rule, a hold point and a sequence with tags that exist on MOE; they are not a
safety review and not a recommendation. The team sets the real thresholds
(MIGRATION_PLAN 3.9) and reviews them like any other change to the stand.
"""
from standscript import *

# %% Placeholders
# --- placeholders ----------------------------------------------------------
TANK_TRIP_PSI = 905          # PLACEHOLDER: set from the tank review
COPV_STEPS = 3               # PLACEHOLDER: how many steps the COPV sequence walks (the three targets below)


# %% Trips
# --- trips ------------------------------------------------------------------
trip(LOX_TANK_PT > TANK_TRIP_PSI, hold=0.05, message=f"LOX tank {LOX_TANK_PT:.0f} psi: above the example trip")
trip(FUEL_TANK_PT > TANK_TRIP_PSI, hold=0.05, message=f"Fuel tank {FUEL_TANK_PT:.0f} psi: above the example trip")

# %% Permit
# --- a permit ---------------------------------------------------------------
# Do not fill the LOX line from the ground while the ground LOX vent is shut.
# Closing the fill is never blocked.
permit(GND_LOX_FILL, to="open", when=GND_LOX_VENT.is_open,
       message="Open the ground LOX vent before filling (example permit)")


# %% Rule
# --- a rule -----------------------------------------------------------------
@rule(armed_only=True)
def fuel_tank_relief():
    if ton(FUEL_TANK_PT > 880, 0.2):              # PLACEHOLDER threshold
        open(FUEL_VENT)
        bb_fuel.disable()


# %% COPV Press Tool
# --- the COPV Press Tool (MIGRATION_PLAN 3.8) ----------------------------------
# On the cRIO drivers the tool's window drives THIS sequence: its PROCEED is the
# hold point's Proceed, and it shows the step and target below. The three targets
# and the step timeout are parameters, so they are edited on Config > Scripts
# within their limits and need no upload. Like every number in this file they
# are PLACEHOLDERS until the team reviews them.
copv_target_1 = param(500, min=0, max=4500, units="psi")      # PLACEHOLDER
copv_target_2 = param(1500, min=0, max=4500, units="psi")     # PLACEHOLDER
copv_target_3 = param(3000, min=0, max=4500, units="psi")     # PLACEHOLDER
copv_step_timeout = param(120, min=5, max=600, units="s")     # PLACEHOLDER: per step, then the sequence gives up

# Published for the tool's window (they show in telemetry as variables).
copv_steps = COPV_STEPS
copv_step = 0                # the step in progress, 1-based; 0 when idle
copv_target = 0              # that step's target, psi


@sequence(label="COPV press", requires_arm=True, confirm=True)
def copv_press():
    """The id `copv_press` is what the tool looks for. Steps up the GN2 bus one
    hold point at a time and leaves the GN2 loop holding each target until the
    next Proceed; the last hold point stops the loop and closes the ground valve."""
    global copv_step, copv_target
    with guard(GN2_BUS_PT < 4550, message="GN2 bus above the example limit"):
        open(GND_GN2_PRESS)
        for step in range(COPV_STEPS):
            copv_step = step + 1
            if step == 0:
                copv_target = copv_target_1
            elif step == 1:
                copv_target = copv_target_2
            else:
                copv_target = copv_target_3
            hold_point(f"Proceed to {copv_target:.0f} psi?")
            gn2Press.enable(setpoint=copv_target)
            if not wait_until(GN2_BUS_PT > copv_target - gn2Press.deadband, timeout=copv_step_timeout):
                gn2Press.disable()
                warn(f"Timed out short of {copv_target:.0f} psi")
                close(GND_GN2_PRESS)
                copv_step = 0
                return
        hold_point("All steps reached. Proceed to stop the GN2 loop and close the ground press valve?")
        gn2Press.disable()
        close(GND_GN2_PRESS)
        copv_step = 0
        log("COPV press steps done")
