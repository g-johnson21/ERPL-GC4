# Replay report: MOE

Command (run from `crio/`):

```
python -m tools.replay_report --config ../config/moe.json --scripts ../scripts/moe --scripts ../scripts/moe/drafts "../data/previousdata/MOE_*.csv" --jobs 4 --out ../docs/crio/interlock-replay-moe.md
```

- Bundle: stand config + 2 script file(s): example.py, interlocks.py; hash `a0dd6287f4bf`
- Scans: one per recorded row; armed: always
- Parameter defaults in the bundle: copv_target_1=500, copv_target_2=1500, copv_target_3=3000, copv_step_timeout=120, lox_tank_trip_psi=900, fuel_tank_trip_psi=900, gn2_bus_trip_psi=4400, lox_tank_vent_psi=880, actuator_low_psi=75
- Recordings: 45 used, 0 not used
- Nothing is latched or commanded in this replay: a trip is reported and evaluation goes on, and a rule's valve commands are recorded as "would command" only. Valve positions come from the recording.

## Trips

`peak` is the highest (or lowest, for `<`) reading in the whole recording. `held` is the most extreme value that stayed past the threshold for the trip's `hold`, which is what the trip actually sees. Margin = threshold minus peak (negative: crossed).

| Trip | Condition | Hold | Fired in | Closest approaches (margin to the threshold, by peak) | Not evaluable in |
|---|---|---|---|---|---|
| `example.py:19` (example.py:19) | `LOX_TANK_PT > TANK_TRIP_PSI` | 0.05 s | none of 45 | MOE_20261107_174700_op90: peak 464.2, margin 440.8, held 464.2; MOE_20261107_165235_op80: peak 402.5, margin 502.5, held 402.5; MOE_20261107_120136_op50: peak 221.4, margin 683.6, held 221.4 | - |
| `example.py:20` (example.py:20) | `FUEL_TANK_PT > TANK_TRIP_PSI` | 0.05 s | none of 45 | MOE_20261107_165235_op80: peak 347.0, margin 558.0, held 347.0; MOE_20261107_174700_op90: peak 344.7, margin 560.3, held 344.7; MOE_20261031_155610_op40: peak 157.4, margin 747.6, held 157.3 | - |
| `moe_lox_tank_overpressure` (interlocks.py:60) | `LOX_TANK_PT > lox_tank_trip_psi` | 0.1 s | none of 45 | MOE_20261107_174700_op90: peak 464.2, margin 435.8, held 464.2; MOE_20261107_165235_op80: peak 402.5, margin 497.5, held 402.5; MOE_20261107_120136_op50: peak 221.4, margin 678.6, held 221.4 | - |
| `moe_fuel_tank_overpressure` (interlocks.py:67) | `FUEL_TANK_PT > fuel_tank_trip_psi` | 0.1 s | none of 45 | MOE_20261107_165235_op80: peak 347.0, margin 553.0, held 347.0; MOE_20261107_174700_op90: peak 344.7, margin 555.3, held 344.7; MOE_20261031_155610_op40: peak 157.4, margin 742.6, held 157.3 | - |
| `moe_gn2_bus_overpressure` (interlocks.py:84) | `GN2_BUS_PT > gn2_bus_trip_psi` | 0.1 s | none of 45 | MOE_20261107_165235_op80: peak 3839.8, margin 560.2, held 3839.8; MOE_20261107_174700_op90: peak 2001.2, margin 2398.8, held 2001.2; MOE_20261107_181412_op100: peak 889.8, margin 3510.2, held 889.8 | - |

## Rules and @when

A `@rule` counts as true on a scan in which it did something (a command, a log or a warn); a `@when` is listed when it fired. Times are elapsed_s in the recording.

| Unit | Kind | Armed only | Condition | Fired / true in | What it did (first recording that fired) |
|---|---|---|---|---|---|
| `fuel_tank_relief` (example.py:31) | rule | yes | (body) | none of 45 | - |
| `ilk_lox_tank_relief` (interlocks.py:106) | rule | yes | (body) | none of 45 | - |
| `ilk_lox_tank_above_warn_bound` (interlocks.py:154) | when | no | `LOX_TANK_PT > TANK_WARN_PSI` hold 0.5 s | none of 45 | - |
| `ilk_fuel_tank_above_warn_bound` (interlocks.py:159) | when | no | `FUEL_TANK_PT > TANK_WARN_PSI` hold 0.5 s | none of 45 | - |
| `ilk_gn2_bus_above_warn_bound` (interlocks.py:171) | when | no | `GN2_BUS_PT > GN2_BUS_WARN_PSI` hold 0.5 s | none of 45 | - |
| `ilk_actuator_bus_near_relief` (interlocks.py:184) | when | no | `ACTUATOR_PT > ACTUATOR_WARN_PSI` hold 0.3 s | none of 45 | - |
| `ilk_gse_muscle_above_warn_bound` (interlocks.py:197) | when | no | `GSE_MUSCLE_PT > GSE_MUSCLE_WARN_PSI` hold 1 s | 1 of 45: MOE_20260925_194443_op20 @ 807.65 s (x5) | warn 'GSE muscle 118 psi: above the 118 psi warn bound (draft)' x5 |
| `ilk_main_valve_open_actuator_low` (interlocks.py:215) | when | no | `(MOV.is_open or MFV.is_open) and ACTUATOR_PT < actuator_low_psi` hold 0.5 s | 12 of 45: MOE_20260925_194443_op20 @ 227.36 s (x15); MOE_20260925_212325_op50 @ 965.74 s (x3); MOE_20260925_225647_op80 @ 547.22 s (x1); MOE_20260926_001326_op90 @ 347.07 s (x3); MOE_20261024_193337_op20 @ 122.26 s (x2); MOE_20261024_215602_op50 @ 2050.37 s (x11); +6 more | warn 'A main valve is open with the actuator bus at 1 psi: it may not stroke or hold (draft)' x15 |
| `ilk_fuel_main_without_lox_main` (interlocks.py:227) | when | no | `MFV.is_open and MOV.is_closed` hold 0.5 s | 13 of 45: MOE_20260925_194443_op20 @ 244.93 s (x4); MOE_20260925_212325_op50 @ 3408.18 s (x1); MOE_20260926_001326_op90 @ 347.07 s (x2); MOE_20261024_215602_op50 @ 2631.52 s (x1); MOE_20261031_133036_op20 @ 495.74 s (x1); MOE_20261101_143336_fuel1 @ 237.73 s (x1); +7 more | warn 'MFV open with MOV closed: fuel lead. Expected only for a fuel-side checkout (draft)' x4 |
| `ilk_fuel_fill_with_vent_closed` (interlocks.py:239) | when | no | `FUEL_FILL.is_open and FUEL_VENT.is_closed` hold 1 s | 4 of 45: MOE_20260925_205531_op40 @ 258.47 s (x2); MOE_20261024_200738_op40 @ 213.71 s (x3); MOE_20261031_155610_op40 @ 2791.49 s (x2); MOE_20261107_111416_op40 @ 2103.61 s (x1) | warn 'Fuel fill open with the fuel tank vent closed: the tank will pressurize from the storage tank (draft)' x2 |
| `ilk_ground_gn2_into_open_vent` (interlocks.py:249) | when | no | `GND_GN2_PRESS.is_open and (GN2_VENT.is_open or GND_GN2_VENT.is_open)` hold 1 s | 10 of 45: MOE_20260925_194443_op20 @ 1050.65 s (x1); MOE_20260925_212325_op50 @ 4492.27 s (x4); MOE_20261024_215602_op50 @ 5132.56 s (x2); MOE_20261024_235622_op1010 @ 379.27 s (x1); MOE_20261031_130549_op10 @ 1208.35 s (x1); MOE_20261031_155610_op40 @ 879.04 s (x4); +4 more | warn 'GROUND GN2 PRESS open with a GN2 vent open: gas is being vented (draft)' x1 |
| `ilk_lox_press_into_open_vent` (interlocks.py:259) | when | no | `LOX_PRESS.is_open and LOX_VENT.is_open` hold 2 s | 4 of 45: MOE_20260925_194443_op20 @ 397.22 s (x4); MOE_20260925_225647_op80 @ 373.23 s (x1); MOE_20261024_235622_op1010 @ 362.51 s (x1); MOE_20261101_151156_lox4 @ 1656.91 s (x1) | warn 'LOX PRESS open while LOX VENT is open: GN2 is being vented (draft)' x4 |
| `ilk_fuel_press_into_open_vent` (interlocks.py:264) | when | no | `FUEL_PRESS.is_open and FUEL_VENT.is_open` hold 2 s | 4 of 45: MOE_20260925_194443_op20 @ 397.22 s (x3); MOE_20260926_001326_op90 @ 446.44 s (x1); MOE_20261024_200738_op40 @ 764.24 s (x3); MOE_20261024_235622_op1010 @ 338.58 s (x1) | warn 'FUEL PRESS open while FUEL VENT is open: GN2 is being vented (draft)' x3 |

## Permits

Each time a recorded valve moved to the state a permit guards, the permit's condition was evaluated on the recorded valve positions and readings just before the move. "Refused" means the permit would have said no to a move that the recorded operator or sequence made.

| Permit | Guards | Condition | Recorded moves checked | Would have refused | Not evaluable in |
|---|---|---|---|---|---|
| `example.py:25` (example.py:25) | GND-LOX-FILL -> open | `GND_LOX_VENT.is_open` | 16 in 12 recording(s) | 5 recording(s), 7 move(s): MOE_20260925_212325_op50: 2 of 2, first @ 4461.22 s [GND-LOX-VENT closed]; MOE_20261024_215602_op50: 1 of 1, first @ 5112.73 s [GND-LOX-VENT closed]; MOE_20261107_120136_op50: 1 of 1, first @ 4243.16 s [GND-LOX-VENT closed]; MOE_20261107_163134_op70ln2: 2 of 2, first @ 168.53 s [GND-LOX-VENT closed]; MOE_20261107_165235_op80: 1 of 1, first @ 196.29 s [GND-LOX-VENT closed] | - |
| `interlocks.py:129` (interlocks.py:129) | GND-LOX-FILL -> open | `LOX_VENT.is_open` | 16 in 12 recording(s) | none | - |
| `interlocks.py:137` (interlocks.py:137) | LOX-VENT -> closed | `GND_LOX_FILL.is_closed` | 33 in 17 recording(s) | 1 recording(s), 2 move(s): MOE_20261107_163134_op70ln2: 2 of 2, first @ 822.59 s [GND-LOX-FILL open] | - |

## Limits already in the config (reference)

The highest reading of the sensor in any used recording against each limit the config already carries. These are not evaluated as trips here; they show where the recorded tests sat against them.

| Limit | Value | Highest reading (recording, elapsed) | Margin |
|---|---|---|---|
| bb-fuel abortAbove | 910 | 347.0 (MOE_20261107_165235_op80, 3262.41 s) | 563.0 |
| bb-ox abortAbove | 910 | 464.2 (MOE_20261107_174700_op90, 1178.29 s) | 445.8 |
| gn2Press overpressure | 4600 | 3839.8 (MOE_20261107_165235_op80, 2826.50 s) | 760.2 |
| GN2-BUS-PT warnHigh | 4000 | 3839.8 (MOE_20261107_165235_op80, 2826.50 s) | 160.2 |
| GN2-BUS-PT dangerHigh | 4500 | 3839.8 (MOE_20261107_165235_op80, 2826.50 s) | 660.2 |
| FUEL-TANK-PT warnHigh | 860 | 347.0 (MOE_20261107_165235_op80, 3262.41 s) | 513.0 |
| FUEL-TANK-PT dangerHigh | 920 | 347.0 (MOE_20261107_165235_op80, 3262.41 s) | 573.0 |
| ACTUATOR-PT warnHigh | 225 | 191.5 (MOE_20261107_174700_op90, 674.09 s) | 33.5 |
| ACTUATOR-PT dangerHigh | 245 | 191.5 (MOE_20261107_174700_op90, 674.09 s) | 53.5 |
| LOX-TANK-PT warnHigh | 860 | 464.2 (MOE_20261107_174700_op90, 1178.29 s) | 395.8 |
| LOX-TANK-PT dangerHigh | 920 | 464.2 (MOE_20261107_174700_op90, 1178.29 s) | 455.8 |
| GSE-MUSCLE-PT warnHigh | 118 | 118.2 (MOE_20260925_194443_op20, 833.36 s) | -0.2 |
| GSE-MUSCLE-PT dangerHigh | 120 | 118.2 (MOE_20260925_194443_op20, 833.36 s) | 1.8 |

## Recordings

| Recording | Rows | Duration (s) | Status | Notes |
|---|---|---|---|---|
| MOE_20260925_192430_dryrun | 46431 | 1212.5 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260925_194443_op20 | 77374 | 1977.7 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. recorded sequence(s): seq-hotfire @ 360.66 s, seq-hotfire @ 390.15 s, seq-custom-5 @ 511.50 s. |
| MOE_20260925_202147_op30 | 78129 | 2024.0 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260925_205531_op40 | 64028 | 1674.2 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260925_212325_op50 | 215662 | 5602.2 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260925_225647_op80 | 29189 | 756.5 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260925_231547_op80 | 18161 | 468.7 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20260926_001326_op90 | 41337 | 1085.3 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. recorded sequence(s): seq-custom-5 @ 344.56 s, seq-custom-5 @ 440.38 s, seq-hotfire @ 1024.55 s. |
| MOE_20261024_192216_op10 | 30981 | 681.3 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_193337_op20 | 27966 | 619.1 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. recorded sequence(s): seq-hotfire @ 573.44 s. |
| MOE_20261024_194356_op30 | 64334 | 1421.8 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_200738_op40 | 297314 | 6503.4 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_215602_op50 | 274836 | 6008.7 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_233610_op70 | 20518 | 456.9 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_234347_op80 | 26904 | 608.4 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261024_235356_op90 | 6456 | 145.7 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. recorded sequence(s): seq-hotfire @ 93.78 s. |
| MOE_20261024_235622_op1010 | 62630 | 1393.5 | used | 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT. |
| MOE_20261031_130549_op10 | 65146 | 1486.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261031_133036_op20 | 257912 | 5716.9 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-hotfire @ 1163.92 s. |
| MOE_20261031_150553_op30 | 130690 | 3017.5 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261031_155610_op40 | 279742 | 6419.4 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_113659_op10 | 114837 | 2524.7 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_121903_op20 | 59247 | 1345.4 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_141634_press | 43249 | 1015.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_143330_flow1 | 142 | 3.3 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_143336_fuel1 | 30508 | 708.1 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-9 @ 237.21 s. |
| MOE_20261101_144524_lox1 | 37898 | 874.2 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-8 @ 42.60 s. |
| MOE_20261101_145959_fuel2 | 10692 | 247.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-9 @ 33.80 s. |
| MOE_20261101_150406_lox2 | 2825 | 66.7 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-8 @ 18.95 s. |
| MOE_20261101_150513_fuel3 | 2804 | 64.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-9 @ 12.14 s. |
| MOE_20261101_150618_lox3 | 3220 | 75.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-8 @ 59.00 s. |
| MOE_20261101_150733_fuel4 | 11048 | 262.6 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. |
| MOE_20261101_151156_lox4 | 125132 | 2931.3 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7. recorded sequence(s): seq-custom-9 @ 131.87 s, seq-custom-8 @ 266.29 s. |
| MOE_20261107_095837_op10 | 69815 | 1497.0 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7. |
| MOE_20261107_102334_op20 | 23893 | 528.1 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7. recorded sequence(s): seq-custom-8 @ 373.98 s, seq-custom-9 @ 500.67 s. |
| MOE_20261107_103223_op30 | 49704 | 1091.5 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7. |
| MOE_20261107_105034_op31 | 64872 | 1421.7 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7. |
| MOE_20261107_111416_op40 | 128643 | 2839.8 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_120136_op50 | 639592 | 14095.5 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_155631_op70water | 94931 | 2102.2 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_163134_op70ln2 | 56956 | 1261.7 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_165235_op80 | 147922 | 3265.1 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_174700_op90 | 74301 | 1632.1 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. recorded sequence(s): seq-custom-8 @ 52.47 s, seq-custom-8 @ 76.01 s, seq-custom-9 @ 106.01 s. |
| MOE_20261107_181412_op100 | 79891 | 1768.3 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |
| MOE_20261107_184343_joever | 36040 | 800.3 | used | sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3. |

## Per recording

### MOE_20260925_192430_dryrun

46431 rows, 1212.5 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 11.5 (at 1.5) | 11.5 | 893.5 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.8 (at 861.5) | 0.8 | 904.2 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 11.5 (at 1.5) | 11.5 | 888.5 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.8 (at 861.5) | 0.8 | 899.2 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 1.1 (at 1071.9) | 0.4 | 4398.9 |

### MOE_20260925_194443_op20

77374 rows, 1977.7 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.0 (at 462.9) | 0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.8 (at 115.9) | 0.8 | 904.2 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.0 (at 462.9) | 0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.8 (at 115.9) | 0.8 | 899.2 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 1.4 (at 90.4) | 0.3 | 4398.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_gse_muscle_above_warn_bound` | 807.65 s | 5 firing(s) | GSE-MUSCLE-PT=118.0 | warn x5 |
| `ilk_main_valve_open_actuator_low` | 227.36 s | 15 firing(s) | ACTUATOR-PT=0.6, MOV open, MFV closed | warn x15 |
| `ilk_fuel_main_without_lox_main` | 244.93 s | 4 firing(s) | MFV open, MOV closed | warn x4 |
| `ilk_ground_gn2_into_open_vent` | 1050.65 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x1 |
| `ilk_lox_press_into_open_vent` | 397.22 s | 4 firing(s) | LOX-PRESS open, LOX-VENT open | warn x4 |
| `ilk_fuel_press_into_open_vent` | 397.22 s | 3 firing(s) | FUEL-PRESS open, FUEL-VENT open | warn x3 |

### MOE_20260925_202147_op30

78129 rows, 2024.0 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.0 (at 1621.5) | 0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.1 (at 1582.0) | 0.1 | 904.9 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.0 (at 1621.5) | 0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.1 (at 1582.0) | 0.1 | 899.9 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 107.0 (at 1941.6) | 106.9 | 4293.0 |

### MOE_20260925_205531_op40

64028 rows, 1674.2 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.0 (at 1282.0) | -0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 88.4 (at 968.4) | 88.4 | 816.6 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.0 (at 1282.0) | -0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 88.4 (at 968.4) | 88.4 | 811.6 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 107.0 (at 711.2) | 106.9 | 4293.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_fill_with_vent_closed` | 258.47 s | 2 firing(s) | FUEL-FILL open, FUEL-VENT closed | warn x2 |

### MOE_20260925_212325_op50

215662 rows, 5602.2 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 93.4 (at 249.1) | 93.4 | 811.6 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 4.2 (at 0.4) | 4.2 | 900.8 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 93.4 (at 249.1) | 93.4 | 806.6 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 4.2 (at 0.4) | 4.2 | 895.8 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 107.0 (at 2888.9) | 106.9 | 4293.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 965.74 s | 3 firing(s) | ACTUATOR-PT=45.5, MOV open, MFV closed | warn x3 |
| `ilk_fuel_main_without_lox_main` | 3408.18 s | 1 firing(s) | MFV open, MOV closed | warn x1 |
| `ilk_ground_gn2_into_open_vent` | 4492.27 s | 4 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x4 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:25` | 2 | 2 | 4461.22 s | GND-LOX-VENT closed |

### MOE_20260925_225647_op80

29189 rows, 756.5 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 33.8 (at 303.7) | 33.8 | 871.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.0 (at 458.1) | -0.1 | 905.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 33.8 (at 303.7) | 33.8 | 866.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.0 (at 458.1) | -0.1 | 900.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 106.0 (at 238.9) | 105.7 | 4294.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 547.22 s | 1 firing(s) | ACTUATOR-PT=21.2, MOV open, MFV closed | warn x1 |
| `ilk_lox_press_into_open_vent` | 373.23 s | 1 firing(s) | LOX-PRESS open, LOX-VENT open | warn x1 |

### MOE_20260925_231547_op80

18161 rows, 468.7 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.0 (at 464.6) | -0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 11.2 (at 6.0) | 11.2 | 893.8 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.0 (at 464.6) | -0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 11.2 (at 6.0) | 11.2 | 888.8 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 106.7 (at 38.0) | 106.7 | 4293.3 |

### MOE_20260926_001326_op90

41337 rows, 1085.3 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 93.8 (at 961.3) | 93.8 | 811.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 92.3 (at 962.3) | 92.3 | 812.7 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 93.8 (at 961.3) | 93.8 | 806.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 92.3 (at 962.3) | 92.3 | 807.7 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 107.3 (at 985.4) | 107.2 | 4292.7 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 347.07 s | 3 firing(s) | ACTUATOR-PT=23.8, MOV closed, MFV open | warn x3 |
| `ilk_fuel_main_without_lox_main` | 347.07 s | 2 firing(s) | MFV open, MOV closed | warn x2 |
| `ilk_fuel_press_into_open_vent` | 446.44 s | 1 firing(s) | FUEL-PRESS open, FUEL-VENT open | warn x1 |

### MOE_20261024_192216_op10

30981 rows, 681.3 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.0 (at 273.4) | 0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.0 (at 289.4) | 0.0 | 905.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.0 (at 273.4) | 0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.0 (at 289.4) | 0.0 | 900.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.4 (at 442.5) | 0.0 | 4399.6 |

### MOE_20261024_193337_op20

27966 rows, 619.1 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.1 (at 73.8) | 0.0 | 904.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.0 (at 128.5) | 0.0 | 905.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.1 (at 73.8) | 0.0 | 899.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.0 (at 128.5) | 0.0 | 900.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 1.1 (at 65.9) | 0.1 | 4398.9 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 122.26 s | 2 firing(s) | ACTUATOR-PT=-0.0, MOV open, MFV closed | warn x2 |

### MOE_20261024_194356_op30

64334 rows, 1421.8 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.1 (at 1282.5) | 0.1 | 904.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.5 (at 1197.2) | 0.5 | 904.5 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.1 (at 1282.5) | 0.1 | 899.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.5 (at 1197.2) | 0.5 | 899.5 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 110.9 (at 600.0) | 110.5 | 4289.1 |

### MOE_20261024_200738_op40

297314 rows, 6503.4 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.0 (at 755.8) | 0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 89.7 (at 6174.3) | 89.7 | 815.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.0 (at 755.8) | 0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 89.7 (at 6174.3) | 89.7 | 810.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 111.4 (at 6429.7) | 111.2 | 4288.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_fill_with_vent_closed` | 213.71 s | 3 firing(s) | FUEL-FILL open, FUEL-VENT closed | warn x3 |
| `ilk_fuel_press_into_open_vent` | 764.24 s | 3 firing(s) | FUEL-PRESS open, FUEL-VENT open | warn x3 |

### MOE_20261024_215602_op50

274836 rows, 6008.7 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 103.1 (at 1344.8) | 103.1 | 801.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 7.7 (at 1.1) | 7.7 | 897.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 103.1 (at 1344.8) | 103.1 | 796.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 7.7 (at 1.1) | 7.7 | 892.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 111.8 (at 4624.1) | 111.2 | 4288.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 2050.37 s | 11 firing(s) | ACTUATOR-PT=13.4, MOV open, MFV closed | warn x11 |
| `ilk_fuel_main_without_lox_main` | 2631.52 s | 1 firing(s) | MFV open, MOV closed | warn x1 |
| `ilk_ground_gn2_into_open_vent` | 5132.56 s | 2 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x2 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:25` | 1 | 1 | 5112.73 s | GND-LOX-VENT closed |

### MOE_20261024_233610_op70

20518 rows, 456.9 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.1 (at 285.4) | 0.0 | 905.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 2.1 (at 211.2) | 2.1 | 902.9 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.1 (at 285.4) | 0.0 | 900.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 2.1 (at 211.2) | 2.1 | 897.9 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.8 (at 223.8) | 0.6 | 4399.2 |

### MOE_20261024_234347_op80

26904 rows, 608.4 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 75.9 (at 548.7) | 75.9 | 829.1 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 26.1 (at 395.8) | 26.1 | 878.9 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 75.9 (at 548.7) | 75.9 | 824.1 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 26.1 (at 395.8) | 26.1 | 873.9 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 111.5 (at 254.0) | 111.1 | 4288.5 |

### MOE_20261024_235356_op90

6456 rows, 145.7 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 73.3 (at 5.9) | 73.3 | 831.7 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 24.6 (at 0.3) | 24.6 | 880.4 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 73.3 (at 5.9) | 73.3 | 826.7 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 24.6 (at 0.3) | 24.6 | 875.4 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 77.2 (at 5.5) | 76.8 | 4322.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 94.87 s | 1 firing(s) | ACTUATOR-PT=56.1, MOV open, MFV open | warn x1 |

### MOE_20261024_235622_op1010

62630 rows, 1393.5 s, 15 valve column(s) mapped. 6 sensor(s) kept by id although the recording's config names them differently: GN2-BUS-PT, FUEL-TANK-PT, LOX-TANK-PT, ACTUATOR-PT, LOX-ENGINE-PT, FUEL-ENGINE-PT.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 25.8 (at 319.8) | 25.8 | 879.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 24.5 (at 324.1) | 24.5 | 880.5 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 25.8 (at 319.8) | 25.8 | 874.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 24.5 (at 324.1) | 24.5 | 875.5 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 30.2 (at 314.9) | 29.4 | 4369.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_ground_gn2_into_open_vent` | 379.27 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x1 |
| `ilk_lox_press_into_open_vent` | 362.51 s | 1 firing(s) | LOX-PRESS open, LOX-VENT open | warn x1 |
| `ilk_fuel_press_into_open_vent` | 338.58 s | 1 firing(s) | FUEL-PRESS open, FUEL-VENT open | warn x1 |

### MOE_20261031_130549_op10

65146 rows, 1486.6 s, 15 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.8 (at 151.9) | 0.8 | 904.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.5 (at 4.3) | 0.5 | 904.5 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.8 (at 151.9) | 0.8 | 899.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.5 (at 4.3) | 0.5 | 899.5 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.6 (at 448.8) | 0.5 | 4399.4 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_ground_gn2_into_open_vent` | 1208.35 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT open | warn x1 |

### MOE_20261031_133036_op20

257912 rows, 5716.9 s, 15 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.4 (at 35.7) | -0.4 | 905.4 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.1 (at 40.8) | -0.1 | 905.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.4 (at 35.7) | -0.4 | 900.4 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.1 (at 40.8) | -0.1 | 900.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.4 (at 3962.0) | -0.2 | 4399.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 495.74 s | 2 firing(s) | ACTUATOR-PT=-0.1, MOV closed, MFV open | warn x2 |
| `ilk_fuel_main_without_lox_main` | 495.74 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261031_150553_op30

130690 rows, 3017.5 s, 15 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.6 (at 63.1) | -0.6 | 905.6 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.2 (at 160.1) | -0.2 | 905.2 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.6 (at 63.1) | -0.6 | 900.6 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.2 (at 160.1) | -0.2 | 900.2 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 232.9 (at 1500.5) | 232.6 | 4167.1 |

### MOE_20261031_155610_op40

279742 rows, 6419.4 s, 15 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.7 (at 878.9) | -0.7 | 905.7 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 157.4 (at 1734.5) | 157.3 | 747.6 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.7 (at 878.9) | -0.7 | 900.7 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 157.4 (at 1734.5) | 157.3 | 742.6 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 221.6 (at 10.0) | 221.4 | 4178.4 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_fill_with_vent_closed` | 2791.49 s | 2 firing(s) | FUEL-FILL open, FUEL-VENT closed | warn x2 |
| `ilk_ground_gn2_into_open_vent` | 879.04 s | 4 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x4 |

### MOE_20261101_113659_op10

114837 rows, 2524.7 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.6 (at 1467.3) | 0.6 | 904.4 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.1 (at 1349.5) | 0.1 | 904.9 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.6 (at 1467.3) | 0.6 | 899.4 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.1 (at 1349.5) | 0.1 | 899.9 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 1.3 (at 1578.3) | 1.3 | 4398.7 |

### MOE_20261101_121903_op20

59247 rows, 1345.4 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.3 (at 1232.5) | 0.3 | 904.7 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.1 (at 445.0) | -0.1 | 905.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.3 (at 1232.5) | 0.3 | 899.7 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.1 (at 445.0) | -0.1 | 900.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.5 (at 1337.5) | 0.5 | 4399.5 |

### MOE_20261101_141634_press

43249 rows, 1015.6 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 105.5 (at 663.4) | 105.5 | 799.5 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 105.4 (at 667.1) | 105.4 | 799.6 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 105.5 (at 663.4) | 105.5 | 794.5 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 105.4 (at 667.1) | 105.4 | 794.6 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 105.3 (at 656.8) | 105.3 | 4294.7 |

### MOE_20261101_143330_flow1

142 rows, 3.3 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 104.9 (at 0.0) | 104.9 | 800.1 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 104.7 (at 2.3) | 104.7 | 800.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 104.9 (at 0.0) | 104.9 | 795.1 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 104.7 (at 2.3) | 104.7 | 795.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 104.3 (at 2.8) | 104.2 | 4295.7 |

### MOE_20261101_143336_fuel1

30508 rows, 708.1 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 105.2 (at 707.5) | 105.1 | 799.8 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 105.0 (at 707.8) | 105.0 | 800.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 105.2 (at 707.5) | 105.1 | 794.8 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 105.0 (at 707.8) | 105.0 | 795.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 104.8 (at 705.4) | 104.8 | 4295.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 237.73 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261101_144524_lox1

37898 rows, 874.2 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 105.8 (at 42.1) | 105.8 | 799.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 105.5 (at 42.8) | 105.5 | 799.5 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 105.8 (at 42.1) | 105.8 | 794.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 105.5 (at 42.8) | 105.5 | 794.5 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 105.4 (at 39.3) | 105.3 | 4294.6 |

### MOE_20261101_145959_fuel2

10692 rows, 247.6 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 104.0 (at 31.4) | 104.0 | 801.0 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 103.7 (at 31.3) | 103.7 | 801.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 104.0 (at 31.4) | 104.0 | 796.0 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 103.7 (at 31.3) | 103.7 | 796.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 103.8 (at 31.8) | 103.8 | 4296.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 34.31 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261101_150406_lox2

2825 rows, 66.7 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 103.4 (at 18.9) | 103.4 | 801.6 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 103.1 (at 17.1) | 103.1 | 801.9 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 103.4 (at 18.9) | 103.4 | 796.6 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 103.1 (at 17.1) | 103.1 | 796.9 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 102.9 (at 18.6) | 102.9 | 4297.1 |

### MOE_20261101_150513_fuel3

2804 rows, 64.6 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 100.1 (at 11.6) | 100.0 | 804.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 99.9 (at 12.1) | 99.9 | 805.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 100.1 (at 11.6) | 100.0 | 799.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 99.9 (at 12.1) | 99.9 | 800.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 99.9 (at 11.7) | 99.9 | 4300.1 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 12.64 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261101_150618_lox3

3220 rows, 75.6 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 97.6 (at 56.1) | 97.6 | 807.4 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 97.4 (at 59.4) | 97.4 | 807.6 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 97.6 (at 56.1) | 97.6 | 802.4 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 97.4 (at 59.4) | 97.4 | 802.6 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 97.0 (at 35.6) | 97.0 | 4302.9 |

### MOE_20261101_150733_fuel4

11048 rows, 262.6 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 95.2 (at 262.4) | 95.2 | 809.8 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 95.0 (at 262.3) | 95.0 | 810.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 95.2 (at 262.4) | 95.2 | 804.8 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 95.0 (at 262.3) | 95.0 | 805.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 95.0 (at 262.0) | 94.9 | 4305.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 21.16 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261101_151156_lox4

125132 rows, 2931.3 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor PT1 ('COPV Exterior TC') is PT3 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 104.2 (at 1237.5) | 104.2 | 800.8 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 98.7 (at 1101.7) | 98.7 | 806.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 104.2 (at 1237.5) | 104.2 | 795.8 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 98.7 (at 1101.7) | 98.7 | 801.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 104.0 (at 1236.0) | 104.0 | 4296.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 266.89 s | 12 firing(s) | ACTUATOR-PT=74.3, MOV open, MFV closed | warn x12 |
| `ilk_fuel_main_without_lox_main` | 132.37 s | 13 firing(s) | MFV open, MOV closed | warn x13 |
| `ilk_lox_press_into_open_vent` | 1656.91 s | 1 firing(s) | LOX-PRESS open, LOX-VENT open | warn x1 |

### MOE_20261107_095837_op10

69815 rows, 1497.0 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.3 (at 1069.6) | 0.3 | 904.7 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.1 (at 1136.3) | -0.1 | 905.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.3 (at 1069.6) | 0.3 | 899.7 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.1 (at 1136.3) | -0.1 | 900.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 2.1 (at 1155.8) | 2.0 | 4397.9 |

### MOE_20261107_102334_op20

23893 rows, 528.1 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.5 (at 501.1) | 0.5 | 904.5 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.1 (at 277.6) | -0.1 | 905.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.5 (at 501.1) | 0.5 | 899.5 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.1 (at 277.6) | -0.1 | 900.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 1.9 (at 81.3) | 1.9 | 4398.1 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 103.13 s | 3 firing(s) | ACTUATOR-PT=-0.2, MOV open, MFV closed | warn x3 |
| `ilk_fuel_main_without_lox_main` | 501.18 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261107_103223_op30

49704 rows, 1091.5 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 1.8 (at 776.8) | 1.8 | 903.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.9 (at 776.7) | 0.9 | 904.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 1.8 (at 776.8) | 1.8 | 898.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.9 (at 776.7) | 0.9 | 899.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 195.6 (at 776.5) | 195.6 | 4204.4 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_ground_gn2_into_open_vent` | 965.93 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT closed, GND-GN2-VENT open | warn x1 |

### MOE_20261107_105034_op31

64872 rows, 1421.7 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. sensor TC1 ('LOX Actuator TC') has no counterpart in the current config. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT3, PT7.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 3.2 (at 1088.8) | 3.2 | 901.8 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 0.9 (at 159.7) | 0.9 | 904.1 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 3.2 (at 1088.8) | 3.2 | 896.8 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 0.9 (at 159.7) | 0.9 | 899.1 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 331.9 (at 220.4) | 331.9 | 4068.1 |

### MOE_20261107_111416_op40

128643 rows, 2839.8 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 3.1 (at 1610.8) | 3.1 | 901.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 157.2 (at 1727.2) | 157.2 | 747.8 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 3.1 (at 1610.8) | 3.1 | 896.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 157.2 (at 1727.2) | 157.2 | 742.8 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 330.4 (at 2536.1) | 330.4 | 4069.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_fill_with_vent_closed` | 2103.61 s | 1 firing(s) | FUEL-FILL open, FUEL-VENT closed | warn x1 |
| `ilk_ground_gn2_into_open_vent` | 337.51 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT closed | warn x1 |

### MOE_20261107_120136_op50

639592 rows, 14095.5 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 221.4 (at 186.4) | 221.4 | 683.6 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.0 (at 776.2) | -0.0 | 905.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 221.4 (at 186.4) | 221.4 | 678.6 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.0 (at 776.2) | -0.0 | 900.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 300.7 (at 177.6) | 300.7 | 4099.3 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 4704.78 s | 3 firing(s) | ACTUATOR-PT=30.5, MOV closed, MFV open | warn x3 |
| `ilk_fuel_main_without_lox_main` | 1762.92 s | 4 firing(s) | MFV open, MOV closed | warn x4 |
| `ilk_ground_gn2_into_open_vent` | 4597.16 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT open | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:25` | 1 | 1 | 4243.16 s | GND-LOX-VENT closed |

### MOE_20261107_155631_op70water

94931 rows, 2102.2 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 0.1 (at 652.7) | 0.1 | 904.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 1.3 (at 1910.8) | 1.3 | 903.7 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 0.1 (at 652.7) | 0.0 | 899.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 1.3 (at 1910.8) | 1.3 | 898.7 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.3 (at 659.5) | 0.2 | 4399.7 |

### MOE_20261107_163134_op70ln2

56956 rows, 1261.7 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 159.1 (at 479.3) | 159.1 | 745.9 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.3 (at 72.8) | -0.3 | 905.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 159.1 (at 479.3) | 159.1 | 740.9 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.3 (at 72.8) | -0.3 | 900.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 26.7 (at 488.2) | 26.7 | 4373.3 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:25` | 2 | 2 | 168.53 s | GND-LOX-VENT closed |
| `interlocks.py:137` | 2 | 2 | 822.59 s | GND-LOX-FILL open |

### MOE_20261107_165235_op80

147922 rows, 3265.1 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 402.5 (at 3066.0) | 402.5 | 502.5 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 347.0 (at 3262.4) | 347.0 | 558.0 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 402.5 (at 3066.0) | 402.5 | 497.5 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 347.0 (at 3262.4) | 347.0 | 553.0 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 3839.8 (at 2826.5) | 3839.8 | 560.2 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:25` | 1 | 1 | 196.29 s | GND-LOX-VENT closed |

### MOE_20261107_174700_op90

74301 rows, 1632.1 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 464.2 (at 1178.3) | 464.2 | 440.8 |
| `example.py:20` | no |  | FUEL-TANK-PT peak 344.7 (at 0.0) | 344.7 | 560.3 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 464.2 (at 1178.3) | 464.2 | 435.8 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak 344.7 (at 0.0) | 344.7 | 555.3 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 2001.2 (at 50.8) | 2001.2 | 2398.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 106.52 s | 1 firing(s) | MFV open, MOV closed | warn x1 |

### MOE_20261107_181412_op100

79891 rows, 1768.3 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak 26.5 (at 1567.4) | 26.5 | 878.5 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.4 (at 51.9) | -0.4 | 905.4 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak 26.5 (at 1567.4) | 26.5 | 873.5 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.4 (at 51.9) | -0.4 | 900.4 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 889.8 (at 1.8) | 889.8 | 3510.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_main_valve_open_actuator_low` | 72.14 s | 1 firing(s) | ACTUATOR-PT=72.6, MOV open, MFV closed | warn x1 |
| `ilk_ground_gn2_into_open_vent` | 556.71 s | 1 firing(s) | GND-GN2-PRESS open, GN2-VENT open, GND-GN2-VENT open | warn x1 |

### MOE_20261107_184343_joever

36040 rows, 800.3 s, 16 valve column(s) mapped. sensor LOX-VENTURI-INLET ('LOX Venturi Inlet') has no counterpart in the current config. sensor LOX-VENTURI-THROAT ('LOX Venturi Throat') has no counterpart in the current config. sensor FUEL-VENTURI-INLET ('Fuel Venturi Inlet') has no counterpart in the current config. sensor FUEL-VENTURI-THROAT ('Fuel Venturi Throat') has no counterpart in the current config. 2 sensor(s) kept by id although the recording's config names them differently: PT1, PT3.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:19` | no |  | LOX-TANK-PT peak -0.2 (at 20.5) | -0.2 | 905.2 |
| `example.py:20` | no |  | FUEL-TANK-PT peak -0.4 (at 23.3) | -0.4 | 905.4 |
| `moe_lox_tank_overpressure` | no |  | LOX-TANK-PT peak -0.2 (at 20.5) | -0.2 | 900.2 |
| `moe_fuel_tank_overpressure` | no |  | FUEL-TANK-PT peak -0.4 (at 23.3) | -0.5 | 900.4 |
| `moe_gn2_bus_overpressure` | no |  | GN2-BUS-PT peak 0.0 (at 688.0) | -0.0 | 4400.0 |

