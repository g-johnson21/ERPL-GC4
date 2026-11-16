"""Draco: DRAFT interlocks and trips for the team safety review.

    cd crio
    python -m controller.script check ../scripts/draco/drafts --config ../config/stand.json      (alone)
    python -m tools.replay_report --check-only --config ../config/stand.json --scripts ../scripts/draco --scripts ../scripts/draco/drafts      (with example.py)
    python -m tools.replay_report --config ../config/stand.json --scripts ../scripts/draco --scripts ../scripts/draco/drafts "../data/previousdata/Draco_*.csv"

THIS FILE IS A DRAFT FOR REVIEW. NOTHING IN IT IS RECOMMENDED, APPROVED OR KNOWN TO BE
SAFE TO FIRE WITH. Every number says where it came from; a number with no source is a
`param()` so the team can move it from GC without an upload, and says why it was picked.
docs/crio/interlock-review.md has the replay of each item against the recordings in
data/previousdata, the open questions, and the items that would have fired in a nominal test.

SOURCES USED (named in each comment below)
  P&ID       Draco V4.02.pdf (updated 09/02/2026): relief valves RV1 1350, RV2 1300, RV3 1400,
             RV4 350 and RV5 250 psig; both propellant tanks "Tested to 1700 psi held for 1 hr";
             GN2 bottles "4 X 6K"
  stand.json sensor warnHigh / dangerHigh bounds; bb-ox / bb-fuel abortAbove 1200 and
             setpoints; autosequences (seq-hotfire opens MV-LOX 0.3 s before MV-F;
             seq-abort and seq-detank vent both tanks)
  README     "Safety model" and "Controller watchdog"
  RECORDING  the replay of data/previousdata (see the review document for the tables)

example.py, in the folder above, already has two tank trips (1150), a LOX tank relief rule (1050)
and a permit (MV-F needs MV-LOX). The tank trips and the LOX rule overlap with the first items
below; they were left alone. The review document says what the replay found for them too.
Names here start with `ilk_` / `draco_` so nothing collides with example.py's.
"""
from standscript import *

# --- P&ID facts, kept here so the comments below can point at one place ----------------
# Relief valves (P&ID V4.02, "SP" labels). Which tank each protects is read from where the
# valve sits on the drawing: RV2 is downstream of check valve C1 on the LOX tank's
# pressurant line, RV3 downstream of C3 on the fuel tank's line.
RV2_LOX_TANK_RELIEF_PSI = 1300
RV3_FUEL_TANK_RELIEF_PSI = 1400
RV5_PURGE_MANIFOLD_RELIEF_PSI = 250
GN2_BOTTLE_RATING_PSI = 6000       # "GN2 Bottles - 4 X 6K" on the P&ID title of the bottle bank


# ===================================================================================
# 1. Tank overpressure trips
# ===================================================================================

# TRIP draco_lox_tank_overpressure
#   Protects against: the LOX tank climbing toward RV2 (1300 psig) and the tank proof
#   pressure (1700 psi) because the BB valve sticks open, the regulator or its transducer
#   fails, or GN2 is fed in by hand. abortAbove (1200, stand.json) already watches PT4;
#   this trip sits earlier so that it is the first thing to act.
#   Effect: a latched ABORT (vents open, mains and press valves closed). Never opens
#   anything that is not an abort state.
#   Threshold: lox_tank_trip_psi, default 1100 psi. NO SOURCE for the number itself; chosen
#   as 1100 because it is above the highest PT4 reading in any recording (1029 psi, op70
#   2026-10-16, a pressurization test) and the hot-fire setpoints (905-914 psi), below
#   abortAbove 1200 and 200 psi under RV2. The sensor's own dangerHigh is 1000, which the
#   op70 recording exceeded: with bb-ox at a setpoint of 880 psi every regulator pulse there
#   overshoots to 1012-1029 psi and decays. A trip at 1000 would have fired in that test
#   (replay with --param lox_tank_trip_psi=1000); whether that is a trip set too tight or
#   an overshoot worth fixing is for the team. See the review document.
#   Hold: 0.1 s, about 3 recorded samples (recorder rate 25-45 Hz); no source, chosen so
#   that a one-sample spike does not abort.
#   DRAFT — needs team review
lox_tank_trip_psi = param(1100, min=900, max=1250, units="psi")
trip(PT4 > lox_tank_trip_psi, hold=0.1, name="draco_lox_tank_overpressure",
     message=f"LOX tank PT4 {PT4:.0f} psi: above the draft trip (RV2 relief is 1300 psig)")

# TRIP draco_fuel_tank_overpressure
#   Protects against: the fuel tank climbing toward RV3 (1400 psig) and proof (1700 psi);
#   same causes as the LOX trip. abortAbove 1200 (stand.json, bb-fuel) watches PT14.
#   Threshold: fuel_tank_trip_psi, default 1100 psi. NO SOURCE for the number; chosen the
#   same as the LOX tank so the two sides behave alike. Highest PT14 reading in any
#   recording is 982 psi (op70 2026-10-16); hot-fire setpoints 875-880 psi; RV3 is 300 psi
#   above the default.
#   DRAFT — needs team review
fuel_tank_trip_psi = param(1100, min=900, max=1300, units="psi")
trip(PT14 > fuel_tank_trip_psi, hold=0.1, name="draco_fuel_tank_overpressure",
     message=f"Fuel tank PT14 {PT14:.0f} psi: above the draft trip (RV3 relief is 1400 psig)")


# ===================================================================================
# 2. A rule that acts, toward safe
# ===================================================================================

# RULE ilk_fuel_tank_relief
#   Protects against: the same fuel tank overpressure, one step before the trip: vent the
#   tank and stop the regulator. Opening SV-FV (safeState open) and disabling a regulator
#   are both toward safe, and the rule keeps the vent open while the pressure stays high.
#   This is the fuel-side twin of example.py's `lox_tank_relief`, which is left as it is.
#   Threshold: fuel_tank_vent_psi, default 1050 psi. NO SOURCE; chosen to mirror the
#   LOX placeholder (1050) in example.py so the tanks match, between the highest recorded
#   PT14 (982 psi) and this file's trip (1100 psi).
#   Armed only: while disarmed the vent cannot be driven (the valve bus is dead).
#   DRAFT — needs team review
fuel_tank_vent_psi = param(1050, min=900, max=1200, units="psi")


@rule(armed_only=True)
def ilk_fuel_tank_relief():
    if ton(PT14 > fuel_tank_vent_psi, 0.2):
        open(SV_FV)
        bb_fuel.disable()


# ===================================================================================
# 3. Permits: valve ordering the stand already relies on
# ===================================================================================

# PERMIT draco_lox_fill_needs_vent
#   Protects against: filling the LOX tank with its vent sealed. The tank can then only
#   rise to the fill line's pressure and stalls (the MOE README says "A sealed tank stalls at
#   dewar head"); the LOX dewar line relief RV4 is 350 psig. Every Draco procedure on file
#   vents the tank before it fills and keeps it open (seq-detank vents SV-LOXV, then shuts
#   SV-LOX-FILL last).
#   Condition: SV-LOXV is open. Closing the fill is never blocked (safe direction).
#   Source: README ("A sealed tank stalls at dewar head", MOE section), seq-detank order,
#   P&ID (tank vent PB1 on the same tank as the fill line PB5). The replay checks it against
#   every recorded fill; see the review document for what that found.
#   REPLAY FINDING: on 2026-09-11 (hotfire recordings 122004 and 123642) the LOX fill was
#   opened with SV-LOXV CLOSED and the tank at 80-159 psi (tank bottom about -250 degF),
#   three times in all. This permit would have refused those. Either the permit is wrong
#   for how Draco is actually filled, or that practice is what the team wants to stop.
#   DRAFT — needs team review
permit(SV_LOX_FILL, to="open", when=SV_LOXV.is_open,
       message="Open the LOX vent before filling the LOX tank (draft permit)")

# PERMIT draco_lox_vent_not_sealed_during_fill
#   Protects against: the other half of the same ordering: sealing the vent while the fill
#   valve is already open. SV-LOXV is normally open, so closing it is the direction away
#   from safe and a permit may refuse it. Same source as above.
#   DRAFT — needs team review
permit(SV_LOXV, to="closed", when=SV_LOX_FILL.is_closed,
       message="Close the LOX fill before sealing the LOX vent (draft permit)")


# ===================================================================================
# 4. Warnings: say something, do nothing
# ===================================================================================

# WHEN ilk_lox_tank_above_warn_bound
#   What it says: LOX tank PT4 over the sensor's warnHigh (950 psi). Warns only.
#   Threshold source: stand.json PT4 warnHigh 950 (the bound the GC display already draws).
#   The 2026-09-11 hot fire peaks at 955 psi but not for the 0.5 s hold; the replay fires
#   it in op70 and op80 (2026-10-16), both nominal pressurization tests.
#   Why a warning and not an action: it is inside the normal band of the 905-914 psi
#   hot-fire setpoints plus overshoot, and acting there would stop a normal burn.
#   DRAFT — needs team review
LOX_TANK_WARN_PSI = 950


@when(PT4 > LOX_TANK_WARN_PSI, hold=0.5)
def ilk_lox_tank_above_warn_bound():
    warn(f"LOX tank PT4 {PT4:.0f} psi: above the 950 psi warn bound (draft)")


# WHEN ilk_fuel_tank_above_warn_bound
#   Same as above for PT14 (stand.json warnHigh 950). Recorded peak 982 psi (op70 2026-10-16).
#   DRAFT — needs team review
FUEL_TANK_WARN_PSI = 950


@when(PT14 > FUEL_TANK_WARN_PSI, hold=0.5)
def ilk_fuel_tank_above_warn_bound():
    warn(f"Fuel tank PT14 {PT14:.0f} psi: above the 950 psi warn bound (draft)")


# WHEN ilk_purge_bus_near_relief
#   What it says: the purge manifold (PT32) is within 10 psi of RV5 (250 psi). Warns only.
#   Threshold: purge_bus_warn_psi, default 240 psi. Source for the relief value: P&ID RV5
#   "SP: 250 psi". The 240 itself has NO SOURCE; chosen 10 psi (4 %) under RV5. The sensor
#   bounds in stand.json (warnHigh 205, dangerHigh 220) are below the 222-232 psi the
#   recordings show during purges, so they were not used.
#   DRAFT — needs team review
purge_bus_warn_psi = param(240, min=150, max=249, units="psi")


@when(PT32 > purge_bus_warn_psi, hold=0.3)
def ilk_purge_bus_near_relief():
    warn(f"Purge bus PT32 {PT32:.0f} psi: close to the 250 psi relief RV5 (draft)")


# WHEN ilk_muscle_bus_above_warn_bound
#   What it says: muscle (pneumatic) bus PT31 over its sensor warnHigh. Warns only.
#   Threshold source: stand.json PT31 warnHigh 115 psi. The P&ID shows no relief value on
#   the muscle bus. The recordings show 117 psi at most, so this fires on a few.
#   DRAFT — needs team review
MUSCLE_BUS_WARN_PSI = 115


@when(PT31 > MUSCLE_BUS_WARN_PSI, hold=1.0)
def ilk_muscle_bus_above_warn_bound():
    warn(f"Muscle bus PT31 {PT31:.0f} psi: above the 115 psi warn bound (draft)")


# WHEN ilk_muscle_bus_sagging
#   What it says: muscle bus pressure fell below muscle_bus_low_psi after having been up.
#   The main valves and tank vents are pneumatic and spring-return; a bus that has sagged
#   may not stroke them. (A @when only fires on a drop it has seen, so a bus that was already
#   low when the program started stays silent.) Warns only.
#   Threshold: muscle_bus_low_psi, default 85 psi. NO SOURCE; chosen about 20 psi under the
#   100-114 psi the recordings show for a charged bus.
#   DRAFT — needs team review
muscle_bus_low_psi = param(85, min=40, max=110, units="psi")


@when(PT31 < muscle_bus_low_psi, hold=1.0)
def ilk_muscle_bus_sagging():
    warn(f"Muscle bus PT31 {PT31:.0f} psi: below the draft low limit; pneumatic valves may not stroke")


# WHEN ilk_gn2_bottle_over_rating
#   What it says: a GN2 supply side (PT1 on the LOX line, PT11 on the fuel line) over the
#   6000 psi of the "4 X 6K" bottle bank. Warns only.
#   Threshold source: P&ID bottle label (6K) and stand.json warnHigh 6000 (dangerHigh 6020).
#   The recordings reach 6236 psi (2026-10-16) during fills, above both bounds, so either
#   this is a real over-rating or the bounds ignore fill heating; the team has to say.
#   DRAFT — needs team review
@when(PT1 > GN2_BOTTLE_RATING_PSI, hold=0.5)
def ilk_lox_gn2_side_over_rating():
    warn(f"LOX GN2 PT1 {PT1:.0f} psi: above the 6000 psi bottle rating (draft)")


@when(PT11 > GN2_BOTTLE_RATING_PSI, hold=0.5)
def ilk_fuel_gn2_side_over_rating():
    warn(f"Fuel GN2 PT11 {PT11:.0f} psi: above the 6000 psi bottle rating (draft)")


# WHEN ilk_chamber_above_warn_bound
#   What it says: chamber pressure PT0 over its sensor warnHigh (1200 psi). Warns only.
#   Threshold source: stand.json PT0 warnHigh 1200. The P&ID gives no chamber rating, so no
#   trip is proposed on it; whether to have one is an open question. Recorded chamber peak
#   is 514 psi.
#   DRAFT — needs team review
CHAMBER_WARN_PSI = 1200


@when(PT0 > CHAMBER_WARN_PSI, hold=0.1)
def ilk_chamber_above_warn_bound():
    warn(f"Chamber PT0 {PT0:.0f} psi: above the 1200 psi warn bound (draft)")


# WHEN ilk_fuel_main_without_lox_main
#   What it says: the fuel main (MV-F) is open while the LOX main (MV-LOX) is closed. Warns
#   only. seq-hotfire opens MV-LOX at T+0.1 and MV-F at T+0.4 ("OX LEAD"), so a burn never
#   has fuel first. example.py makes that a permit; it is a warning here because
#   seq-custom-9 ("Fuel Side Waterflow") deliberately opens MV-F alone and a permit would
#   refuse it. The replay of example.py's permit shows how many recorded tests did the same.
#   Source: seq-hotfire step order; seq-custom-9. Hold 0.2 s: no source, ignores the
#   0.3 s gap between the two opens in a normal start.
#   DRAFT — needs team review
@when(MV_F.is_open and MV_LOX.is_closed, hold=0.5)
def ilk_fuel_main_without_lox_main():
    warn("Fuel main open with the LOX main closed: fuel lead. Expected only for a fuel waterflow (draft)")


# WHEN ilk_press_valve_open_with_vent_open (LOX and fuel)
#   What it says: a tank's BB valve is open while that tank's vent is open. GN2 goes straight
#   out the vent: a leak of pressurant, not a hazard to the tank. Warns only.
#   Source: README "Controller watchdog" (a press valve that stays open without reaching
#   setpoint dumps the bottle). Hold 2 s: no source, longer than one 500 ms BB pulse.
#   DRAFT — needs team review
@when(SV_LOXBB.is_open and SV_LOXV.is_open, hold=2.0)
def ilk_lox_press_into_open_vent():
    warn("LOX BB valve open while the LOX vent is open: GN2 is being vented (draft)")


@when(SV_FBB.is_open and SV_FV.is_open, hold=2.0)
def ilk_fuel_press_into_open_vent():
    warn("Fuel BB valve open while the fuel vent is open: GN2 is being vented (draft)")
