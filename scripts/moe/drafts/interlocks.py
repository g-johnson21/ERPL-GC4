"""MOE: DRAFT interlocks and trips for the team safety review.

    cd crio
    python -m controller.script check ../scripts/moe/drafts --config ../config/moe.json      (alone)
    python -m tools.replay_report --check-only --config ../config/moe.json --scripts ../scripts/moe --scripts ../scripts/moe/drafts      (with example.py)
    python -m tools.replay_report --config ../config/moe.json --scripts ../scripts/moe --scripts ../scripts/moe/drafts "../data/previousdata/MOE_*.csv"

THIS FILE IS A DRAFT FOR REVIEW. NOTHING IN IT IS RECOMMENDED, APPROVED OR KNOWN TO BE
SAFE TO FIRE WITH. Every number says where it came from; a number with no source is a
`param()` so the team can move it from GC without an upload, and says why it was picked.
docs/crio/interlock-review.md has the replay of each item against the recordings in
data/previousdata, the open questions, and the items that would have fired in a nominal test.

SOURCES USED (named in each comment below)
  P&ID       MOE P&ID V2.0.pdf (updated 9/23/2026): LOX and fuel tank MAWP 940 psi and relief
             valves 937 psi; GN2 tanks MAWP 4500 psi and burst disk 5000 psi; actuator relief
             valve 250 psi; engine chamber 500 psi, injector 625 psi (design point)
  moe.json   sensor warnHigh / dangerHigh bounds; bb-ox / bb-fuel setpointMax 900, abortAbove
             910, ventTrigger 880; gn2Press overpressure 4600 and setpointMax 4500;
             autosequences (seq-hotfire gates MFV on LOX-ENGINE-PT > 5 psi)
  README     "The MOE stand" (fill procedure, the actuator bus, the GN2 loop)
  RECORDING  the replay of data/previousdata (see the review document for the tables)

example.py, in the folder above, already has two tank trips (905), a fuel tank relief rule (880),
a LOX fill permit and the COPV press sequence. The tank trips and the fuel relief rule
overlap with the items below and were left alone. The LOX fill permit there asks for the
GROUND LOX VENT to be OPEN while filling; the README procedure and the recordings do the
opposite, which the review document shows; it also was left alone. Names here start with
`ilk_` / `moe_` so nothing collides with example.py's.
"""
from standscript import *

# --- P&ID facts, kept here so the comments below can point at one place ----------------
TANK_MAWP_PSI = 940              # LOX and fuel tank "MAWP: 940 psi"
TANK_RELIEF_PSI = 937            # "LOX Tank Relief Valve 937 psi", "Fuel Tank Relief Valve 937 psi"
GN2_TANK_MAWP_PSI = 4500         # "GN2 Tank MAWP: 4500 psi"
ACTUATOR_RELIEF_PSI = 250        # "Actuator Relief Valve 250 psi"


# ===================================================================================
# 1. Overpressure trips
# ===================================================================================

# TRIP moe_lox_tank_overpressure
#   Protects against: the LOX tank climbing to its 937 psi relief and 940 psi MAWP because
#   the LOX PRESS valve sticks open, the regulator or its transducer fails, or the GN2 bus
#   is fed in by hand. bb-ox abortAbove (910, moe.json) already watches the same sensor;
#   example.py has a placeholder trip at 905.
#   Effect: a latched ABORT (vents open, MOV and MFV closed, ground fills shut).
#   Threshold: lox_tank_trip_psi, default 900 psi. The number is the highest regulator
#   setpoint the config allows (bangbang setpointMax 900), so a reading above it can only
#   come from a fault; it is 10 psi under abortAbove 910, 20 under dangerHigh 920, 37 under
#   the relief and 40 under MAWP. NO OTHER SOURCE. Note the squeeze: the regulator's own
#   band (setpoint + deadband) can reach 915 at setpoint 900, above this trip and above
#   abortAbove, so a setpoint near 900 is not usable with it. Every recording stays under
#   403 psi (op80 2026-11-07) so the replay cannot say whether 900 is too tight or too loose.
#   Hold: 0.1 s, about 3 recorded samples; no source, so that a one-sample spike does not abort.
#   DRAFT — needs team review
lox_tank_trip_psi = param(900, min=700, max=930, units="psi")
trip(LOX_TANK_PT > lox_tank_trip_psi, hold=0.1, name="moe_lox_tank_overpressure",
     message=f"LOX tank {LOX_TANK_PT:.0f} psi: above the draft trip (relief 937 psi, MAWP 940 psi)")

# TRIP moe_fuel_tank_overpressure
#   Same as above for the fuel tank (FUEL-TANK-PT, bb-fuel abortAbove 910, relief 937, MAWP 940).
#   DRAFT — needs team review
fuel_tank_trip_psi = param(900, min=700, max=930, units="psi")
trip(FUEL_TANK_PT > fuel_tank_trip_psi, hold=0.1, name="moe_fuel_tank_overpressure",
     message=f"Fuel tank {FUEL_TANK_PT:.0f} psi: above the draft trip (relief 937 psi, MAWP 940 psi)")

# TRIP moe_gn2_bus_overpressure
#   Protects against: the GN2 bus (the two 4500 psi MAWP GN2 tanks) being charged past its
#   rating by the ground GN2 loop or by hand. README: "opening that solenoid by hand with
#   GROUND GN2 PRESS open charges the bus toward full bottle pressure". Existing limits all
#   sit at or above the rating: gn2Press overpressure 4600 (a valve close, not an abort),
#   GN2-BUS-PT dangerHigh 4500 (= MAWP), example.py's COPV guard 4550; the burst disk is 5000.
#   Effect: a latched ABORT, which closes GROUND GN2 PRESS and the ground fills. It does not
#   vent the GN2 bus (seq-abort has no GN2 vent step), so it stops charging and nothing more.
#   Threshold: gn2_bus_trip_psi, default 4400 psi. Source for the rating: P&ID GN2 tank MAWP
#   4500 psi. The 4400 has NO SOURCE; chosen as 100 psi (2 %) under MAWP, above the COPV
#   press targets (500, 1500, 3000 psi in example.py) and above the highest recorded
#   GN2-BUS-PT (3840 psi, op80 2026-11-07).
#   DRAFT — needs team review
gn2_bus_trip_psi = param(4400, min=3500, max=4500, units="psi")
trip(GN2_BUS_PT > gn2_bus_trip_psi, hold=0.1, name="moe_gn2_bus_overpressure",
     message=f"GN2 bus {GN2_BUS_PT:.0f} psi: above the draft trip (tank MAWP 4500 psi)")


# ===================================================================================
# 2. A rule that acts, toward safe
# ===================================================================================

# RULE ilk_lox_tank_relief
#   Protects against: the same LOX tank overpressure, one step before the trip: vent the
#   tank and stop the regulator. Opening LOX-VENT (safeState open) and disabling a regulator
#   are both toward safe. This is the LOX twin of example.py's `fuel_tank_relief`, which is
#   left as it is.
#   Threshold: lox_tank_vent_psi, default 880 psi. Source: moe.json bangbang ventTrigger 880
#   (the board's auto-vent trigger, currently unwired: ventValve null, ventAuto false);
#   the same number example.py's fuel rule uses.
#   Armed only: while disarmed the vent cannot be driven (the valve bus is dead).
#   DRAFT — needs team review
lox_tank_vent_psi = param(880, min=700, max=920, units="psi")


@rule(armed_only=True)
def ilk_lox_tank_relief():
    if ton(LOX_TANK_PT > lox_tank_vent_psi, 0.2):
        open(LOX_VENT)
        bb_ox.disable()


# ===================================================================================
# 3. Permits: valve ordering the stand already relies on
# ===================================================================================

# PERMIT moe_lox_fill_needs_tank_vent
#   Protects against: filling the LOX tank with its vent sealed. README, "The MOE simulator",
#   step 2: "With LOX VENT open (it is normally open), close GROUND LOX VENT and open GROUND
#   LOX FILL. A sealed tank stalls at dewar head." The tank vent has to be open for the fill
#   to do anything, and the tank is rated 940 psi against a dewar that can push to its own
#   relief.
#   Condition: LOX-VENT (the vehicle's tank vent) is open. Closing the fill is never blocked.
#   NOTE this is the vehicle vent. example.py's permit asks for the GROUND LOX VENT to be
#   open, which is the opposite of step 2 for that valve; see the review document.
#   Source: README step 2, P&ID (LOX VENT on the LOX tank).
#   REPLAY FINDING: all 16 recorded opens of GROUND LOX FILL had LOX-VENT open, so this
#   permit refuses none of them; example.py's ground-vent version refuses 7 in 5 recordings.
#   DRAFT — needs team review
permit(GND_LOX_FILL, to="open", when=LOX_VENT.is_open,
       message="Open the LOX tank vent (LOX-VENT) before filling (draft permit)")

# PERMIT moe_lox_vent_not_sealed_during_fill
#   The other half of the same ordering: do not seal the tank vent while the ground fill is
#   open. LOX-VENT is normally open, so closing it is away from safe and a permit may refuse
#   it. Same source.
#   DRAFT — needs team review
permit(LOX_VENT, to="closed", when=GND_LOX_FILL.is_closed,
       message="Close GROUND LOX FILL before sealing the LOX tank vent (draft permit)")


# ===================================================================================
# 4. Warnings: say something, do nothing
# ===================================================================================

# WHEN ilk_lox_tank_above_warn_bound / ilk_fuel_tank_above_warn_bound
#   What they say: a tank over its sensor warnHigh (860 psi). Warn only.
#   Threshold source: moe.json LOX-TANK-PT and FUEL-TANK-PT warnHigh 860; relief 937 (P&ID).
#   No recording reaches it (peak 403 psi).
#   DRAFT — needs team review
TANK_WARN_PSI = 860


@when(LOX_TANK_PT > TANK_WARN_PSI, hold=0.5)
def ilk_lox_tank_above_warn_bound():
    warn(f"LOX tank {LOX_TANK_PT:.0f} psi: above the 860 psi warn bound (draft)")


@when(FUEL_TANK_PT > TANK_WARN_PSI, hold=0.5)
def ilk_fuel_tank_above_warn_bound():
    warn(f"Fuel tank {FUEL_TANK_PT:.0f} psi: above the 860 psi warn bound (draft)")


# WHEN ilk_gn2_bus_above_warn_bound
#   What it says: the GN2 bus over its sensor warnHigh (4000 psi, moe.json) with the tanks
#   rated 4500 psi (P&ID). Warns only: it is the rung under moe_gn2_bus_overpressure.
#   DRAFT — needs team review
GN2_BUS_WARN_PSI = 4000


@when(GN2_BUS_PT > GN2_BUS_WARN_PSI, hold=0.5)
def ilk_gn2_bus_above_warn_bound():
    warn(f"GN2 bus {GN2_BUS_PT:.0f} psi: above the 4000 psi warn bound (draft); tank MAWP is 4500 psi")


# WHEN ilk_actuator_bus_near_relief
#   What it says: the actuator bus over its sensor warnHigh (225 psi) with the actuator
#   relief at 250 psi (P&ID "Actuator Relief Valve 250 psi"). Warns only.
#   Source: moe.json ACTUATOR-PT warnHigh 225 (dangerHigh 245); P&ID relief 250.
#   DRAFT — needs team review
ACTUATOR_WARN_PSI = 225


@when(ACTUATOR_PT > ACTUATOR_WARN_PSI, hold=0.3)
def ilk_actuator_bus_near_relief():
    warn(f"Actuator bus {ACTUATOR_PT:.0f} psi: above the 225 psi warn bound (draft); relief is 250 psi")


# WHEN ilk_gse_muscle_above_warn_bound
#   What it says: GSE muscle (ground pneumatics) over its sensor warnHigh (118 psi, dangerHigh
#   120, moe.json). The P&ID gives no relief value for it. Warns only. The recordings reach
#   113 psi.
#   DRAFT — needs team review
GSE_MUSCLE_WARN_PSI = 118


@when(GSE_MUSCLE_PT > GSE_MUSCLE_WARN_PSI, hold=1.0)
def ilk_gse_muscle_above_warn_bound():
    warn(f"GSE muscle {GSE_MUSCLE_PT:.0f} psi: above the 118 psi warn bound (draft)")


# WHEN ilk_main_valve_open_actuator_low
#   What it says: MOV or MFV is commanded open while the actuator bus is below
#   actuator_low_psi. README: MOV and MFV are spring-return pneumatic valves on the actuator
#   regulator, which is fed from the LOX press line, so they "cannot open until the LOX tank
#   is pressurized"; a bus that sags during a burn could let a main valve close. Warns only.
#   Threshold: actuator_low_psi, default 75 psi. NO SOURCE (the stroke pressure of the
#   valves is not in the repository); chosen as half of the 150 psi default setting of the
#   ACTUATOR REG in README "The MOE simulator". The recordings show the bus tracking the
#   LOX tank up to about 190 psi.
#   DRAFT — needs team review
actuator_low_psi = param(75, min=20, max=140, units="psi")


@when((MOV.is_open or MFV.is_open) and ACTUATOR_PT < actuator_low_psi, hold=0.5)
def ilk_main_valve_open_actuator_low():
    warn(f"A main valve is open with the actuator bus at {ACTUATOR_PT:.0f} psi: it may not stroke or hold (draft)")


# WHEN ilk_fuel_main_without_lox_main
#   What it says: MFV is open while MOV is closed (fuel lead). Warns only. seq-hotfire opens
#   MOV first and gates MFV on LOX-ENGINE-PT > 5 psi, so a burn never has fuel first. A permit
#   would also refuse seq-custom-5 ("Fuel Side Checkout") and seq-custom-9 ("MFV (5s)"),
#   which open MFV alone on purpose, so it is a warning.
#   Source: seq-hotfire; seq-custom-5; seq-custom-9. Hold 0.5 s: no source.
#   DRAFT — needs team review
@when(MFV.is_open and MOV.is_closed, hold=0.5)
def ilk_fuel_main_without_lox_main():
    warn("MFV open with MOV closed: fuel lead. Expected only for a fuel-side checkout (draft)")


# WHEN ilk_fuel_fill_with_vent_closed
#   What it says: the fuel fill solenoid is open while the fuel tank vent is closed; the
#   tank pressurizes to the shop-air pressure on the storage tank. Warns only: README step 3
#   gives no vent instruction and the pressure is low, so there is not enough in the repository
#   to make it a permit.
#   Source: README step 3; P&ID (FUEL VENT on the fuel tank). Hold 1 s: no source.
#   DRAFT — needs team review
@when(FUEL_FILL.is_open and FUEL_VENT.is_closed, hold=1.0)
def ilk_fuel_fill_with_vent_closed():
    warn("Fuel fill open with the fuel tank vent closed: the tank will pressurize from the storage tank (draft)")


# WHEN ilk_ground_gn2_into_open_vent
#   What it says: GROUND GN2 PRESS is open while GN2 VENT or GROUND GN2 VENT is open: gas is
#   going straight out a vent. README step 1: "Seal GN2 VENT and GROUND GN2 VENT, then use
#   the COPV Press Tool". Warns only. Hold 1 s: no source.
#   DRAFT — needs team review
@when(GND_GN2_PRESS.is_open and (GN2_VENT.is_open or GND_GN2_VENT.is_open), hold=1.0)
def ilk_ground_gn2_into_open_vent():
    warn("GROUND GN2 PRESS open with a GN2 vent open: gas is being vented (draft)")


# WHEN ilk_press_valve_open_with_vent_open (LOX and fuel)
#   What it says: a tank's PRESS valve is held open while that tank's vent is open. GN2 goes
#   out the vent. Warns only. Source: README "Controller watchdog". Hold 2 s: no source,
#   longer than a 500 ms regulator pulse.
#   DRAFT — needs team review
@when(LOX_PRESS.is_open and LOX_VENT.is_open, hold=2.0)
def ilk_lox_press_into_open_vent():
    warn("LOX PRESS open while LOX VENT is open: GN2 is being vented (draft)")


@when(FUEL_PRESS.is_open and FUEL_VENT.is_open, hold=2.0)
def ilk_fuel_press_into_open_vent():
    warn("FUEL PRESS open while FUEL VENT is open: GN2 is being vented (draft)")
