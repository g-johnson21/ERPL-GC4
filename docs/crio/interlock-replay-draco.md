# Replay report: Draco

Command (run from `crio/`):

```
python -m tools.replay_report --config ../config/stand.json --scripts ../scripts/draco --scripts ../scripts/draco/drafts "../data/previousdata/Draco_*.csv" "../data/previousdata/Waterflow_*.csv" --exclude "Waterflow_*=exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs)" --valve-alias SV-OP=SV-LOXBB --valve-alias SV-FP=SV-FBB --valve-alias SV-OV=SV-LOXV --jobs 4 --out ../docs/crio/interlock-replay-draco.md
```

- Bundle: stand config + 2 script file(s): example.py, interlocks.py; hash `a9cbe62b9b8d`
- Scans: one per recorded row; armed: always
- Parameter defaults in the bundle: purge_time=5, lox_tank_trip_psi=1100, fuel_tank_trip_psi=1100, fuel_tank_vent_psi=1050, purge_bus_warn_psi=240, muscle_bus_low_psi=85
- Recordings: 47 used, 7 not used
- Nothing is latched or commanded in this replay: a trip is reported and evaluation goes on, and a rule's valve commands are recorded as "would command" only. Valve positions come from the recording.

## Trips

`peak` is the highest (or lowest, for `<`) reading in the whole recording. `held` is the most extreme value that stayed past the threshold for the trip's `hold`, which is what the trip actually sees. Margin = threshold minus peak (negative: crossed).

| Trip | Condition | Hold | Fired in | Closest approaches (margin to the threshold, by peak) | Not evaluable in |
|---|---|---|---|---|---|
| `example.py:21` (example.py:21) | `PT4 > TANK_TRIP_PSI` | 0.05 s | none of 47 | Draco_20261016_113723_op70: peak 1029.1, margin 120.9, held 1028.4; Draco_20261016_115012_op80: peak 961.5, margin 188.5, held 960.7; Draco_20260911_124919_hotfire: peak 954.9, margin 195.1, held 954.9 | - |
| `example.py:22` (example.py:22) | `PT14 > TANK_TRIP_PSI` | 0.05 s | none of 47 | Draco_20261016_113723_op70: peak 982.4, margin 167.6, held 982.2; Draco_20261016_115012_op80: peak 945.0, margin 205.0, held 944.9; Draco_20260911_123642_hotfire: peak 835.9, margin 314.1, held 835.9 | - |
| `draco_lox_tank_overpressure` (interlocks.py:64) | `PT4 > lox_tank_trip_psi` | 0.1 s | none of 47 | Draco_20261016_113723_op70: peak 1029.1, margin 70.9, held 1021.3; Draco_20261016_115012_op80: peak 961.5, margin 138.5, held 960.0; Draco_20260911_124919_hotfire: peak 954.9, margin 145.1, held 951.5 | - |
| `draco_fuel_tank_overpressure` (interlocks.py:76) | `PT14 > fuel_tank_trip_psi` | 0.1 s | none of 47 | Draco_20261016_113723_op70: peak 982.4, margin 117.6, held 981.6; Draco_20261016_115012_op80: peak 945.0, margin 155.0, held 943.2; Draco_20260911_123642_hotfire: peak 835.9, margin 264.1, held 831.7 | - |

## Rules and @when

A `@rule` counts as true on a scan in which it did something (a command, a log or a warn); a `@when` is listed when it fired. Times are elapsed_s in the recording.

| Unit | Kind | Armed only | Condition | Fired / true in | What it did (first recording that fired) |
|---|---|---|---|---|---|
| `lox_tank_relief` (example.py:33) | rule | yes | (body) | none of 47 | - |
| `ilk_fuel_tank_relief` (interlocks.py:98) | rule | yes | (body) | none of 47 | - |
| `ilk_lox_tank_above_warn_bound` (interlocks.py:151) | when | no | `PT4 > LOX_TANK_WARN_PSI` hold 0.5 s | 2 of 47: Draco_20261016_113723_op70 @ 610.41 s (x2); Draco_20261016_115012_op80 @ 109.30 s (x1) | warn 'LOX tank PT4 992 psi: above the 950 psi warn bound (draft)' x2 |
| `ilk_fuel_tank_above_warn_bound` (interlocks.py:162) | when | no | `PT14 > FUEL_TANK_WARN_PSI` hold 0.5 s | 1 of 47: Draco_20261016_113723_op70 @ 444.99 s (x1) | warn 'Fuel tank PT14 980 psi: above the 950 psi warn bound (draft)' x1 |
| `ilk_purge_bus_near_relief` (interlocks.py:177) | when | no | `PT32 > purge_bus_warn_psi` hold 0.3 s | none of 47 | - |
| `ilk_muscle_bus_above_warn_bound` (interlocks.py:190) | when | no | `PT31 > MUSCLE_BUS_WARN_PSI` hold 1 s | 1 of 47: Draco_20260902_174927_bbtest @ 2120.90 s (x2) | warn 'Muscle bus PT31 115 psi: above the 115 psi warn bound (draft)' x2 |
| `ilk_muscle_bus_sagging` (interlocks.py:206) | when | no | `PT31 < muscle_bus_low_psi` hold 1 s | 4 of 47: Draco_20260831_222741_labtest @ 1119.54 s (x1); Draco_20260911_125242_hotfire @ 873.23 s (x1); Draco_20261014_183124_op90 @ 819.39 s (x2); Draco_20261016_115520_op90 @ 1366.33 s (x1) | warn 'Muscle bus PT31 71 psi: below the draft low limit; pneumatic valves may not stroke' x1 |
| `ilk_lox_gn2_side_over_rating` (interlocks.py:218) | when | no | `PT1 > GN2_BOTTLE_RATING_PSI` hold 0.5 s | 1 of 47: Draco_20261016_102235_op40 @ 111.82 s (x4) | warn 'LOX GN2 PT1 6084 psi: above the 6000 psi bottle rating (draft)' x4 |
| `ilk_fuel_gn2_side_over_rating` (interlocks.py:223) | when | no | `PT11 > GN2_BOTTLE_RATING_PSI` hold 0.5 s | 1 of 47: Draco_20261016_094210_op30 @ 673.46 s (x3) | warn 'Fuel GN2 PT11 6001 psi: above the 6000 psi bottle rating (draft)' x3 |
| `ilk_chamber_above_warn_bound` (interlocks.py:237) | when | no | `PT0 > CHAMBER_WARN_PSI` hold 0.1 s | none of 16 | - |
| `ilk_fuel_main_without_lox_main` (interlocks.py:251) | when | no | `MV_F.is_open and MV_LOX.is_closed` hold 0.5 s | 5 of 47: Draco_20260826_173359_waterflow826 @ 417.78 s (x1); Draco_20260827_192118_waterflow721 @ 816.02 s (x5); Draco_20260828_163715_test @ 304.96 s (x4); Draco_20260831_222741_labtest @ 172.66 s (x3); Draco_20260831_225855_labtest @ 29.81 s (x1) | warn 'Fuel main open with the LOX main closed: fuel lead. Expected only for a fuel waterflow (draft)' x1 |
| `ilk_lox_press_into_open_vent` (interlocks.py:262) | when | no | `SV_LOXBB.is_open and SV_LOXV.is_open` hold 2 s | 8 of 47: Draco_20260827_192118_waterflow721 @ 671.16 s (x1); Draco_20260827_202854_test @ 489.85 s (x1); Draco_20260827_231521_test @ 364.67 s (x1); Draco_20260911_101815_hotfire @ 1775.80 s (x4); Draco_20260911_113337_hotfire @ 813.83 s (x1); Draco_20260911_125242_hotfire @ 304.83 s (x1); +2 more | warn 'LOX BB valve open while the LOX vent is open: GN2 is being vented (draft)' x1 |
| `ilk_fuel_press_into_open_vent` (interlocks.py:267) | when | no | `SV_FBB.is_open and SV_FV.is_open` hold 2 s | 9 of 47: Draco_20260827_215915_press @ 1459.70 s (x1); Draco_20260827_231521_test @ 390.55 s (x1); Draco_20260828_163715_test @ 100.44 s (x1); Draco_20260831_222741_labtest @ 1120.36 s (x1); Draco_20260911_101815_hotfire @ 2380.85 s (x1); Draco_20260911_125242_hotfire @ 319.09 s (x1); +3 more | warn 'Fuel BB valve open while the fuel vent is open: GN2 is being vented (draft)' x1 |

## Permits

Each time a recorded valve moved to the state a permit guards, the permit's condition was evaluated on the recorded valve positions and readings just before the move. "Refused" means the permit would have said no to a move that the recorded operator or sequence made.

| Permit | Guards | Condition | Recorded moves checked | Would have refused | Not evaluable in |
|---|---|---|---|---|---|
| `example.py:27` (example.py:27) | MV-F -> open | `MV_LOX.is_open` | 31 in 18 recording(s) | 5 recording(s), 14 move(s): Draco_20260826_173359_waterflow826: 1 of 2, first @ 417.28 s [MV-LOX closed]; Draco_20260827_192118_waterflow721: 5 of 5, first @ 815.50 s [MV-LOX closed]; Draco_20260828_163715_test: 4 of 5, first @ 304.46 s [MV-LOX closed]; Draco_20260831_222741_labtest: 3 of 5, first @ 172.14 s [MV-LOX closed]; Draco_20260831_225855_labtest: 1 of 1, first @ 29.29 s [MV-LOX closed] | - |
| `interlocks.py:123` (interlocks.py:123) | SV-LOX-FILL -> open | `SV_LOXV.is_open` | 10 in 7 recording(s) | 2 recording(s), 3 move(s): Draco_20260911_122004_hotfire: 2 of 3, first @ 841.17 s [SV-LOXV closed]; Draco_20260911_123642_hotfire: 1 of 1, first @ 510.25 s [SV-LOXV closed] | - |
| `interlocks.py:131` (interlocks.py:131) | SV-LOXV -> closed | `SV_LOX_FILL.is_closed` | 35 in 22 recording(s) | 1 recording(s), 1 move(s): Draco_20260911_122004_hotfire: 1 of 2, first @ 902.09 s [SV-LOX-FILL open] | - |

## Limits already in the config (reference)

The highest reading of the sensor in any used recording against each limit the config already carries. These are not evaluated as trips here; they show where the recorded tests sat against them.

| Limit | Value | Highest reading (recording, elapsed) | Margin |
|---|---|---|---|
| bb-fuel abortAbove | 1200 | 982.4 (Draco_20261016_113723_op70, 444.59 s) | 217.6 |
| bb-ox abortAbove | 1200 | 1029.1 (Draco_20261016_113723_op70, 626.67 s) | 170.9 |
| PT1 warnHigh | 6000 | 6236.2 (Draco_20261016_102235_op40, 1054.72 s) | -236.2 |
| PT1 dangerHigh | 6020 | 6236.2 (Draco_20261016_102235_op40, 1054.72 s) | -216.2 |
| PT4 warnHigh | 950 | 1029.1 (Draco_20261016_113723_op70, 626.67 s) | -79.1 |
| PT4 dangerHigh | 1000 | 1029.1 (Draco_20261016_113723_op70, 626.67 s) | -29.1 |
| PT11 warnHigh | 6000 | 6195.0 (Draco_20261016_094210_op30, 723.82 s) | -195.0 |
| PT11 dangerHigh | 6020 | 6195.0 (Draco_20261016_094210_op30, 723.82 s) | -175.0 |
| PT14 warnHigh | 950 | 982.4 (Draco_20261016_113723_op70, 444.59 s) | -32.4 |
| PT14 dangerHigh | 1000 | 982.4 (Draco_20261016_113723_op70, 444.59 s) | 17.6 |
| PT31 warnHigh | 115 | 117.4 (Draco_20260902_174927_bbtest, 3248.27 s) | -2.4 |
| PT31 dangerHigh | 120 | 117.4 (Draco_20260902_174927_bbtest, 3248.27 s) | 2.6 |
| PT32 warnHigh | 205 | 231.9 (Draco_20261016_115012_op80, 238.82 s) | -26.9 |
| PT32 dangerHigh | 220 | 231.9 (Draco_20261016_115012_op80, 238.82 s) | -11.9 |
| PT0 warnHigh | 1200 | 514.2 (Draco_20261016_115012_op80, 151.76 s) | 685.8 |
| PT0 dangerHigh | 1380 | 514.2 (Draco_20261016_115012_op80, 151.76 s) | 865.8 |

## Recordings

| Recording | Rows | Duration (s) | Status | Notes |
|---|---|---|---|---|
| Draco_20260824_164418_hotfire | 1323 | 34.0 | NOT USED | none of its 16 sensor columns (PT-101, PT-102, PT-201, PT-301, ...) is a sensor of this config |
| Draco_20260824_195955_hotfire | 1324 | 34.0 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4. recorded sequence(s): seq-hotfire @ 0.01 s. |
| Draco_20260825_131156_hotfire | 1216 | 34.0 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4. recorded sequence(s): seq-hotfire @ 0.02 s. |
| Draco_20260825_131915_hotfire | 734 | 20.5 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4. recorded sequence(s): seq-hotfire @ 0.00 s. |
| Draco_20260825_132005_hotfire | 771 | 21.7 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4. recorded sequence(s): seq-hotfire @ 0.02 s. |
| Draco_20260825_234204_hotfire | 702 | 21.7 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. recorded sequence(s): seq-hotfire @ 0.00 s. |
| Draco_20260825_234606_hotfire | 565 | 17.5 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. the recording itself logged an abort at 2.34 s. recorded sequence(s): seq-hotfire @ 0.00 s, seq-abort @ 2.34 s. |
| Draco_20260826_015050_test | 1016 | 30.5 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260826_173359_waterflow826 | 22888 | 599.4 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. recorded sequence(s): seq-hotfire @ 572.73 s. |
| Draco_20260826_185247_hotfire | 821 | 21.0 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. recorded sequence(s): seq-hotfire @ 0.00 s. |
| Draco_20260827_192118_waterflow721 | 56313 | 1438.6 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260827_200356_test | 57754 | 1497.2 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260827_202854_test | 78115 | 2034.2 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. recorded sequence(s): seq-custom-12 @ 2014.18 s. |
| Draco_20260827_210607_test | 124552 | 3180.6 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260827_215915_press | 92148 | 2351.2 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260827_223832_waterflow | 16367 | 429.6 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. recorded sequence(s): seq-custom-11 @ 402.81 s. |
| Draco_20260827_231521_test | 24417 | 637.4 | used | sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260828_163715_test | 14298 | 358.9 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. the recording itself logged an abort at 354.96 s. recorded sequence(s): seq-hotfire @ 89.55 s, seq-abort @ 354.96 s. |
| Draco_20260828_165626_test | 226 | 6.0 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260831_222741_labtest | 75611 | 1868.1 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5. the recording itself logged an abort at 1118.15 s. recorded sequence(s): seq-hotfire @ 1110.71 s, seq-abort @ 1118.15 s, seq-hotfire @ 1361.97 s. |
| Draco_20260831_225855_labtest | 6915 | 176.0 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5. |
| Draco_20260901_000132_bbtest | 52368 | 1374.4 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5. |
| Draco_20260902_174927_bbtest | 127941 | 3338.1 | used | sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5. |
| Draco_20260907_165801_bbtest | 19254 | 516.7 | used | 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260910_161407_bbtest1614 | 92918 | 2457.8 | used | 1 sensor(s) kept by id although the recording's config names them differently: TC4. |
| Draco_20260911_100047_hotfire | 42000 | 1047.4 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_101815_hotfire | 176732 | 4520.3 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_113337_hotfire | 55623 | 1423.4 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_115721_hotfire | 52485 | 1363.6 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_122004_hotfire | 38065 | 997.9 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_123642_hotfire | 28398 | 757.1 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20260911_124919_hotfire | 7605 | 202.1 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. the recording itself logged an abort at 109.52 s. recorded sequence(s): seq-hotfire-copy @ 107.92 s, seq-abort @ 109.52 s, seq-custom-13 @ 122.38 s. |
| Draco_20260911_125242_hotfire | 67575 | 1761.2 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_174400_op30 | 30305 | 842.6 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_175802_op40 | 10756 | 305.6 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_180308_op50 | 11183 | 312.8 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_180821_op60 | 6229 | 172.5 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_181114_op67 | 18116 | 508.6 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. |
| Draco_20261014_181942_op80 | 24832 | 702.2 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. recorded sequence(s): seq-hotfire @ 636.45 s. |
| Draco_20261014_183124_op90 | 36634 | 1029.2 | used | 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8. the recording itself logged an abort at 817.77 s. recorded sequence(s): seq-hotfire @ 816.12 s, seq-abort @ 817.77 s. |
| Draco_20261016_094210_op30 | 109615 | 2425.1 | used | - |
| Draco_20261016_102235_op40 | 85140 | 1884.9 | used | - |
| Draco_20261016_105400_op50 | 57503 | 1275.7 | used | - |
| Draco_20261016_111516_op60 | 59782 | 1326.8 | used | - |
| Draco_20261016_113723_op70 | 35041 | 769.0 | used | - |
| Draco_20261016_115012_op80 | 13944 | 308.6 | used | recorded sequence(s): seq-hotfire @ 147.84 s, seq-custom-13 @ 161.01 s, seq-custom-13 @ 166.32 s. |
| Draco_20261016_115520_op90 | 72952 | 1617.3 | used | - |
| Draco_20261016_122224_YESAYYAGS | 4641 | 98.6 | used | - |
| Waterflow_1921 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |
| Waterflow_2003 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |
| Waterflow_2028 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |
| Waterflow_2106 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |
| Waterflow_2159 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |
| Waterflow_2315 | - | - | NOT USED | exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs) |

## Per recording

### Draco_20260824_195955_hotfire

1324 rows, 34.0 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 3.1 (at 13.1) | 3.1 | 1146.9 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 3.1) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 3.1 (at 13.1) | 3.0 | 1096.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 3.1) | 0.3 | 1099.7 |

### Draco_20260825_131156_hotfire

1216 rows, 34.0 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 2.9 (at 18.1) | 2.9 | 1147.1 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 21.3) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 2.9 (at 18.1) | 2.9 | 1097.1 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 21.3) | 0.3 | 1099.7 |

### Draco_20260825_131915_hotfire

734 rows, 20.5 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 2.9 (at 18.7) | 2.9 | 1147.1 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 1.4) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 2.9 (at 18.7) | 2.9 | 1097.1 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 1.4) | 0.3 | 1099.7 |

### Draco_20260825_132005_hotfire

771 rows, 21.7 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 3 sensor(s) kept by id although the recording's config names them differently: PT1, PT11, TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 2.9 (at 9.0) | 2.9 | 1147.1 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 3.6) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 2.9 (at 9.0) | 2.9 | 1097.1 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 3.6) | 0.3 | 1099.7 |

### Draco_20260825_234204_hotfire

702 rows, 21.7 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 9.5 (at 7.7) | 3.3 | 1140.5 |
| `example.py:22` | no |  | PT14 peak 8.4 (at 8.0) | 3.7 | 1141.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 9.5 (at 7.7) | 2.1 | 1090.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 8.4 (at 8.0) | 2.0 | 1091.6 |

### Draco_20260825_234606_hotfire

565 rows, 17.5 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 8.2 (at 16.3) | 2.7 | 1141.8 |
| `example.py:22` | no |  | PT14 peak 7.4 (at 1.1) | 3.7 | 1142.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 8.2 (at 16.3) | 1.1 | 1091.8 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 7.4 (at 1.1) | 1.4 | 1092.6 |

### Draco_20260826_015050_test

1016 rows, 30.5 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 9.0 (at 0.7) | 4.3 | 1141.0 |
| `example.py:22` | no |  | PT14 peak 9.0 (at 6.7) | 3.5 | 1141.0 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 9.0 (at 0.7) | 1.4 | 1091.0 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 9.0 (at 6.7) | 2.4 | 1091.0 |

### Draco_20260826_173359_waterflow826

22888 rows, 599.4 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 3.1 (at 440.1) | 3.1 | 1146.9 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 439.5) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 3.1 (at 440.1) | 3.1 | 1096.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 439.5) | 0.3 | 1099.7 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 417.78 s | 1 firing(s) | MV-F open, MV-LOX closed | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:27` | 2 | 1 | 417.28 s | MV-LOX closed |

### Draco_20260826_185247_hotfire

821 rows, 21.0 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 50.2 (at 0.1) | 50.2 | 1099.8 |
| `example.py:22` | no |  | PT14 peak 49.3 (at 0.9) | 49.3 | 1100.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 50.2 (at 0.1) | 50.1 | 1049.8 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 49.3 (at 0.9) | 49.3 | 1050.7 |

### Draco_20260827_192118_waterflow721

56313 rows, 1438.6 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.4 (at 882.6) | 0.4 | 1149.6 |
| `example.py:22` | no |  | PT14 peak 0.4 (at 1216.7) | 0.4 | 1149.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.4 (at 882.6) | 0.3 | 1099.6 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.4 (at 1216.7) | 0.3 | 1099.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 816.02 s | 5 firing(s) | MV-F open, MV-LOX closed | warn x5 |
| `ilk_lox_press_into_open_vent` | 671.16 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:27` | 5 | 5 | 815.50 s | MV-LOX closed |

### Draco_20260827_200356_test

57754 rows, 1497.2 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.3 (at 699.7) | 0.3 | 1149.7 |
| `example.py:22` | no |  | PT14 peak 151.4 (at 642.3) | 151.4 | 998.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.3 (at 699.7) | 0.3 | 1099.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 151.4 (at 642.3) | 151.3 | 948.6 |

### Draco_20260827_202854_test

78115 rows, 2034.2 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 110.3 (at 2023.9) | 110.0 | 1039.7 |
| `example.py:22` | no |  | PT14 peak 0.3 (at 497.3) | 0.3 | 1149.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 110.3 (at 2023.9) | 109.7 | 989.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.3 (at 497.3) | 0.2 | 1099.7 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_press_into_open_vent` | 489.85 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |

### Draco_20260827_210607_test

124552 rows, 3180.6 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 2.5 (at 1665.4) | 2.5 | 1147.5 |
| `example.py:22` | no |  | PT14 peak 3.0 (at 1524.6) | 3.0 | 1147.0 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 2.5 (at 1665.4) | 2.3 | 1097.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 3.0 (at 1524.6) | 3.0 | 1097.0 |

### Draco_20260827_215915_press

92148 rows, 2351.2 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 384.5 (at 2264.3) | 384.5 | 765.5 |
| `example.py:22` | no |  | PT14 peak 689.2 (at 657.8) | 689.2 | 460.8 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 384.5 (at 2264.3) | 382.8 | 715.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 689.2 (at 657.8) | 685.0 | 410.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_press_into_open_vent` | 1459.70 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20260827_223832_waterflow

16367 rows, 429.6 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 478.9 (at 409.4) | 478.9 | 671.1 |
| `example.py:22` | no |  | PT14 peak 421.4 (at 413.1) | 421.4 | 728.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 478.9 (at 409.4) | 477.6 | 621.1 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 421.4 (at 413.1) | 420.5 | 678.6 |

### Draco_20260827_231521_test

24417 rows, 637.4 s, 11 valve column(s) mapped. sensor PT3 ('LOX Tank Upstream') has no counterpart in the current config. sensor PT13 ('Fuel Tank Upstream') has no counterpart in the current config. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 179.7 (at 24.9) | 179.7 | 970.3 |
| `example.py:22` | no |  | PT14 peak 236.9 (at 148.7) | 236.9 | 913.1 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 179.7 (at 24.9) | 179.6 | 920.3 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 236.9 (at 148.7) | 236.8 | 863.1 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_press_into_open_vent` | 364.67 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |
| `ilk_fuel_press_into_open_vent` | 390.55 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20260828_163715_test

14298 rows, 358.9 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.5 (at 144.4) | 0.5 | 1149.5 |
| `example.py:22` | no |  | PT14 peak 0.2 (at 85.3) | 0.2 | 1149.8 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.5 (at 144.4) | 0.2 | 1099.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.2 (at 85.3) | 0.2 | 1099.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 304.96 s | 4 firing(s) | MV-F open, MV-LOX closed | warn x4 |
| `ilk_fuel_press_into_open_vent` | 100.44 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:27` | 5 | 4 | 304.46 s | MV-LOX closed |

### Draco_20260828_165626_test

226 rows, 6.0 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 3.1 (at 1.7) | 3.1 | 1146.9 |
| `example.py:22` | no |  | PT14 peak 0.4 (at 5.5) | 0.4 | 1149.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 3.1 (at 1.7) | 3.0 | 1096.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.4 (at 5.5) | 0.4 | 1099.6 |

### Draco_20260831_222741_labtest

75611 rows, 1868.1 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 21.1 (at 1380.8) | 21.1 | 1128.9 |
| `example.py:22` | no |  | PT14 peak 98.8 (at 1864.8) | 98.8 | 1051.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 21.1 (at 1380.8) | 21.1 | 1078.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 98.8 (at 1864.8) | 98.8 | 1001.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_muscle_bus_sagging` | 1119.54 s | 1 firing(s) | PT31=71.1 | warn x1 |
| `ilk_fuel_main_without_lox_main` | 172.66 s | 3 firing(s) | MV-F open, MV-LOX closed | warn x3 |
| `ilk_fuel_press_into_open_vent` | 1120.36 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:27` | 5 | 3 | 172.14 s | MV-LOX closed |

### Draco_20260831_225855_labtest

6915 rows, 176.0 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 9.0 (at 50.9) | 9.0 | 1141.0 |
| `example.py:22` | no |  | PT14 peak 98.8 (at 33.3) | 98.8 | 1051.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 9.0 (at 50.9) | 9.0 | 1091.0 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 98.8 (at 33.3) | 98.8 | 1001.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_main_without_lox_main` | 29.81 s | 1 firing(s) | MV-F open, MV-LOX closed | warn x1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `example.py:27` | 1 | 1 | 29.29 s | MV-LOX closed |

### Draco_20260901_000132_bbtest

52368 rows, 1374.4 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.5 (at 978.3) | 0.5 | 1149.5 |
| `example.py:22` | no |  | PT14 peak 31.8 (at 674.5) | 31.8 | 1118.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.5 (at 978.3) | 0.2 | 1099.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 31.8 (at 674.5) | 31.8 | 1068.2 |

### Draco_20260902_174927_bbtest

127941 rows, 3338.1 s, 11 valve column(s) mapped. sensor PT24 ('Fuel Venturi Inlet') is PT23 in the current config; mapped by name. sensor PT23 ('Fuel Venturi Throat') is PT24 in the current config; mapped by name. 2 sensor(s) kept by id although the recording's config names them differently: TC4, TC5.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 96.8 (at 3.4) | 96.8 | 1053.2 |
| `example.py:22` | no |  | PT14 peak 99.8 (at 93.4) | 99.8 | 1050.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 96.8 (at 3.4) | 96.8 | 1003.2 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 99.8 (at 93.4) | 99.8 | 1000.2 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_muscle_bus_above_warn_bound` | 2120.90 s | 2 firing(s) | PT31=115.0 | warn x2 |

### Draco_20260907_165801_bbtest

19254 rows, 516.7 s, 11 valve column(s) mapped. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.3 (at 491.9) | 0.3 | 1149.7 |
| `example.py:22` | no |  | PT14 peak 59.7 (at 303.2) | 59.7 | 1090.3 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.3 (at 491.9) | 0.3 | 1099.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 59.7 (at 303.2) | 59.7 | 1040.3 |

### Draco_20260910_161407_bbtest1614

92918 rows, 2457.8 s, 11 valve column(s) mapped. 1 sensor(s) kept by id although the recording's config names them differently: TC4.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 32.3 (at 2342.6) | 32.3 | 1117.7 |
| `example.py:22` | no |  | PT14 peak 84.7 (at 6.5) | 84.7 | 1065.3 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 32.3 (at 2342.6) | 32.3 | 1067.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 84.7 (at 6.5) | 84.6 | 1015.3 |

### Draco_20260911_100047_hotfire

42000 rows, 1047.4 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.5 (at 917.3) | 0.5 | 1149.5 |
| `example.py:22` | no |  | PT14 peak 128.1 (at 542.6) | 128.1 | 1021.9 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.5 (at 917.3) | 0.5 | 1099.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 128.1 (at 542.6) | 127.8 | 971.9 |

### Draco_20260911_101815_hotfire

176732 rows, 4520.3 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 20.3 (at 653.1) | 20.3 | 1129.7 |
| `example.py:22` | no |  | PT14 peak 22.9 (at 2380.1) | 22.8 | 1127.1 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 20.3 (at 653.1) | 19.9 | 1079.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 22.9 (at 2380.1) | 22.8 | 1077.1 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_press_into_open_vent` | 1775.80 s | 4 firing(s) | SV-LOXBB open, SV-LOXV open | warn x4 |
| `ilk_fuel_press_into_open_vent` | 2380.85 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20260911_113337_hotfire

55623 rows, 1423.4 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 118.3 (at 1257.1) | 118.3 | 1031.7 |
| `example.py:22` | no |  | PT14 peak 1.6 (at 99.1) | 1.6 | 1148.4 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 118.3 (at 1257.1) | 117.9 | 981.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 1.6 (at 99.1) | 1.4 | 1098.4 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_press_into_open_vent` | 813.83 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |

### Draco_20260911_115721_hotfire

52485 rows, 1363.6 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.8 (at 1304.3) | 0.8 | 1149.2 |
| `example.py:22` | no |  | PT14 peak 2.6 (at 1328.2) | 2.6 | 1147.4 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.8 (at 1304.3) | 0.7 | 1099.2 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 2.6 (at 1328.2) | 2.5 | 1097.4 |

### Draco_20260911_122004_hotfire

38065 rows, 997.9 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 283.1 (at 915.9) | 283.1 | 866.9 |
| `example.py:22` | no |  | PT14 peak 3.0 (at 994.9) | 3.0 | 1147.0 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 283.1 (at 915.9) | 282.8 | 816.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 3.0 (at 994.9) | 2.8 | 1097.0 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `interlocks.py:123` | 3 | 2 | 841.17 s | SV-LOXV closed |
| `interlocks.py:131` | 2 | 1 | 902.09 s | SV-LOX-FILL open |

### Draco_20260911_123642_hotfire

28398 rows, 757.1 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 884.1 (at 677.7) | 884.1 | 265.9 |
| `example.py:22` | no |  | PT14 peak 835.9 (at 431.8) | 835.9 | 314.1 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 884.1 (at 677.7) | 848.0 | 215.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 835.9 (at 431.8) | 831.7 | 264.1 |

| Permit | Moves checked | Would have refused | First | Readings |
|---|---|---|---|---|
| `interlocks.py:123` | 1 | 1 | 510.25 s | SV-LOXV closed |

### Draco_20260911_124919_hotfire

7605 rows, 202.1 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 954.9 (at 58.5) | 954.9 | 195.1 |
| `example.py:22` | no |  | PT14 peak 785.5 (at 3.0) | 785.5 | 364.5 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 954.9 (at 58.5) | 951.5 | 145.1 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 785.5 (at 3.0) | 785.2 | 314.5 |

### Draco_20260911_125242_hotfire

67575 rows, 1761.2 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 33.5 (at 0.0) | 33.4 | 1116.5 |
| `example.py:22` | no |  | PT14 peak 60.2 (at 318.0) | 60.2 | 1089.8 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 33.5 (at 0.0) | 33.4 | 1066.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 60.2 (at 318.0) | 60.1 | 1039.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_muscle_bus_sagging` | 873.23 s | 1 firing(s) | PT31=75.7 | warn x1 |
| `ilk_lox_press_into_open_vent` | 304.83 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |
| `ilk_fuel_press_into_open_vent` | 319.09 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20261014_174400_op30

30305 rows, 842.6 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.8 (at 742.6) | 0.8 | 1149.2 |
| `example.py:22` | no |  | PT14 peak 104.1 (at 646.7) | 104.1 | 1045.9 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.8 (at 742.6) | 0.8 | 1099.2 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 104.1 (at 646.7) | 104.1 | 995.9 |

### Draco_20261014_175802_op40

10756 rows, 305.6 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 21.0 (at 206.8) | 21.0 | 1129.0 |
| `example.py:22` | no |  | PT14 peak 0.1 (at 74.0) | 0.1 | 1149.9 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 21.0 (at 206.8) | 21.0 | 1079.0 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.1 (at 74.0) | 0.1 | 1099.9 |

### Draco_20261014_180308_op50

11183 rows, 312.8 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.3 (at 140.2) | 0.3 | 1149.7 |
| `example.py:22` | no |  | PT14 peak 0.1 (at 43.4) | 0.1 | 1149.9 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.3 (at 140.2) | 0.3 | 1099.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.1 (at 43.4) | 0.1 | 1099.9 |

### Draco_20261014_180821_op60

6229 rows, 172.5 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.3 (at 102.2) | 0.3 | 1149.7 |
| `example.py:22` | no |  | PT14 peak 0.1 (at 67.1) | 0.1 | 1149.9 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.3 (at 102.2) | 0.2 | 1099.7 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.1 (at 67.1) | 0.1 | 1099.9 |

### Draco_20261014_181114_op67

18116 rows, 508.6 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 44.0 (at 490.6) | 44.0 | 1106.0 |
| `example.py:22` | no |  | PT14 peak 43.7 (at 369.4) | 43.7 | 1106.3 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 44.0 (at 490.6) | 44.0 | 1056.0 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 43.7 (at 369.4) | 43.6 | 1056.3 |

### Draco_20261014_181942_op80

24832 rows, 702.2 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 44.1 (at 599.6) | 44.1 | 1105.9 |
| `example.py:22` | no |  | PT14 peak 43.8 (at 460.9) | 43.8 | 1106.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 44.1 (at 599.6) | 44.0 | 1055.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 43.8 (at 460.9) | 43.8 | 1056.2 |

### Draco_20261014_183124_op90

36634 rows, 1029.2 s, 11 valve column(s) mapped. 4 sensor(s) kept by id although the recording's config names them differently: TC5, TC6, TC7, TC8.

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 53.2 (at 783.7) | 53.2 | 1096.8 |
| `example.py:22` | no |  | PT14 peak 52.9 (at 801.3) | 52.9 | 1097.1 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 53.2 (at 783.7) | 53.1 | 1046.8 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 52.9 (at 801.3) | 52.9 | 1047.1 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_muscle_bus_sagging` | 819.39 s | 2 firing(s) | PT31=81.6 | warn x2 |
| `ilk_lox_press_into_open_vent` | 217.20 s | 1 firing(s) | SV-LOXBB open, SV-LOXV open | warn x1 |
| `ilk_fuel_press_into_open_vent` | 224.98 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20261016_094210_op30

109615 rows, 2425.1 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 0.8 (at 2330.7) | 0.7 | 1149.2 |
| `example.py:22` | no |  | PT14 peak 132.2 (at 2088.5) | 132.1 | 1017.8 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 0.8 (at 2330.7) | 0.6 | 1099.2 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 132.2 (at 2088.5) | 132.0 | 967.8 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_fuel_gn2_side_over_rating` | 673.46 s | 3 firing(s) | PT11=6000.7 | warn x3 |
| `ilk_fuel_press_into_open_vent` | 1216.93 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20261016_102235_op40

85140 rows, 1884.9 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 144.5 (at 1363.2) | 144.4 | 1005.5 |
| `example.py:22` | no |  | PT14 peak 2.3 (at 1290.4) | 0.3 | 1147.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 144.5 (at 1363.2) | 144.1 | 955.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 2.3 (at 1290.4) | 0.1 | 1097.7 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_gn2_side_over_rating` | 111.82 s | 4 firing(s) | PT1=6084.0 | warn x4 |

### Draco_20261016_105400_op50

57503 rows, 1275.7 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 1.1 (at 1230.3) | 1.0 | 1148.9 |
| `example.py:22` | no |  | PT14 peak 1.8 (at 653.1) | 1.5 | 1148.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 1.1 (at 1230.3) | 0.9 | 1098.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 1.8 (at 653.1) | 1.5 | 1098.2 |

### Draco_20261016_111516_op60

59782 rows, 1326.8 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 153.7 (at 1254.9) | 153.6 | 996.3 |
| `example.py:22` | no |  | PT14 peak 1.9 (at 1014.6) | 1.9 | 1148.1 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 153.7 (at 1254.9) | 153.6 | 946.3 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 1.9 (at 1014.6) | 1.9 | 1098.1 |

### Draco_20261016_113723_op70

35041 rows, 769.0 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 1029.1 (at 626.7) | 1028.4 | 120.9 |
| `example.py:22` | no |  | PT14 peak 982.4 (at 444.6) | 982.2 | 167.6 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 1029.1 (at 626.7) | 1021.3 | 70.9 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 982.4 (at 444.6) | 981.6 | 117.6 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_tank_above_warn_bound` | 610.41 s | 2 firing(s) | PT4=991.9 | warn x2 |
| `ilk_fuel_tank_above_warn_bound` | 444.99 s | 1 firing(s) | PT14=980.4 | warn x1 |

### Draco_20261016_115012_op80

13944 rows, 308.6 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 961.5 (at 122.8) | 960.7 | 188.5 |
| `example.py:22` | no |  | PT14 peak 945.0 (at 142.8) | 944.9 | 205.0 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 961.5 (at 122.8) | 960.0 | 138.5 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 945.0 (at 142.8) | 943.2 | 155.0 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_lox_tank_above_warn_bound` | 109.30 s | 1 firing(s) | PT4=950.3 | warn x1 |

### Draco_20261016_115520_op90

72952 rows, 1617.3 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 521.7 (at 58.6) | 521.7 | 628.3 |
| `example.py:22` | no |  | PT14 peak 562.3 (at 114.9) | 562.2 | 587.7 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 521.7 (at 58.6) | 521.6 | 578.3 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 562.3 (at 114.9) | 562.2 | 537.7 |

| Unit | First | Count | Readings | Did |
|---|---|---|---|---|
| `ilk_muscle_bus_sagging` | 1366.33 s | 1 firing(s) | PT31=84.0 | warn x1 |
| `ilk_lox_press_into_open_vent` | 637.21 s | 3 firing(s) | SV-LOXBB open, SV-LOXV open | warn x3 |
| `ilk_fuel_press_into_open_vent` | 858.02 s | 1 firing(s) | SV-FBB open, SV-FV open | warn x1 |

### Draco_20261016_122224_YESAYYAGS

4641 rows, 98.6 s, 11 valve column(s) mapped. 

| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |
|---|---|---|---|---|---|
| `example.py:21` | no |  | PT4 peak 1.2 (at 68.6) | 1.1 | 1148.8 |
| `example.py:22` | no |  | PT14 peak 0.8 (at 36.5) | 0.7 | 1149.2 |
| `draco_lox_tank_overpressure` | no |  | PT4 peak 1.2 (at 68.6) | 1.0 | 1098.8 |
| `draco_fuel_tank_overpressure` | no |  | PT14 peak 0.8 (at 36.5) | 0.6 | 1099.2 |

