# Draft interlocks and trips: review document (Draco and MOE)

**Status: DRAFT for the team safety review.** Nothing in this document or in the scripts it describes is a recommendation, an approval, or a value anyone should fire with. Each threshold is shown with where its number came from; a number with no source says so and is a `param()` in the script, so the team can move it from GC without an upload. The decision on every item, including whether it exists at all, is the team's.

Files:

| File | What it is |
|---|---|
| `scripts/draco/drafts/interlocks.py` | Draft Draco trips, permit, rule and warnings. 16 items |
| `scripts/moe/drafts/interlocks.py` | Draft MOE trips, permit, rule and warnings. 17 items |
| `crio/tools/replay_report.py` | The replay tool that produced every replay result below |
| `docs/crio/interlock-replay-draco.md`, `docs/crio/interlock-replay-moe.md` | The full generated reports, including a per-recording section for every recording |
| `scripts/*/example.py` | The shipped examples, unchanged. Their PLACEHOLDER labelling is untouched |
| `scripts/*/drafts/README.md` | Says the drafts folders are not uploaded |

**The drafts are not live.** GC's program store uploads only the top level of `scripts/<stand>/`, so the draft files sit in `scripts/<stand>/drafts/` and are not loaded in `crio-sim` or onto a cRIO. Adopting one after review means moving it up a level.

Both draft files pass the checker, alone and together with `example.py`, with no errors and no warnings (from `crio/`):

```
python -m controller.script check ../scripts/draco/drafts --config ../config/stand.json
python -m tools.replay_report --check-only --config ../config/stand.json --scripts ../scripts/draco --scripts ../scripts/draco/drafts
python -m controller.script check ../scripts/moe/drafts --config ../config/moe.json
python -m tools.replay_report --check-only --config ../config/moe.json --scripts ../scripts/moe --scripts ../scripts/moe/drafts
```

The CLI checker takes one folder, so the combined check goes through the replay tool, which merges the folders (name order) and runs the same checker.

## 1. How the replay was done, and what it cannot show

The tool builds a `Stand` from the stand config plus every top-level `*.py` in each `--scripts` folder, here the stand's folder and its `drafts/` (so `example.py` and `interlocks.py` run together, as they would if both were uploaded), plays a recording through the replay backend on a fake clock, and reports what each trip, rule, `@when` and permit would have done. The stand is never armed. Details that matter for reading the results:

- **One scan per recorded row.** The recordings are 25 to 45 rows per second; the real scan is 100 Hz. A `hold` is measured in recorded time either way. `--dt 0.01` gives a fixed 100 Hz scan instead.
- **Trips are reported, not latched.** A trip that fires is logged with its time and readings, and every other trip keeps being evaluated. A trip that stays true is reported as one episode.
- **Nothing is commanded.** A rule's `open(...)` is recorded as "would command". Valve positions come from the recording's valve-state columns (1 = open, which is the commanded state, not a position measurement), so `.is_open` in a rule or permit reads what the stand did.
- **`armed_only` rules are evaluated on every scan** (`--armed always`, the default). `--armed recorded` follows the recording's `armed` column instead.
- **A permit is checked against what the recording did.** Each time a recorded valve moved to the state a permit guards, the permit's condition is evaluated with the recorded valve positions and readings just before the move. "Would have refused" means the permit would have said no to a move that an operator or sequence really made. This is not a replay of a refused command; nothing the operator did afterwards is known.
- **Regulators are not run.** `bb_ox` and the GN2 loop have no effect in the replay. A permit or rule that read `gn2Press.enabled` could not be evaluated, which is why none was drafted (open question 12).
- **Sustained peak.** For each trip the report gives the highest reading in the whole recording ("peak") and the highest value that stayed past the threshold for the trip's `hold` ("held"). The held value is what the trip sees; the margin in the tables below is threshold minus peak, which is the conservative one.
- **The replay uses the current config.** Recordings from older configs are mapped where their `.meta.json` makes the mapping clear (section 4).

Commands (run from `crio/`; the generated reports contain the same command at the top):

```
python -m tools.replay_report --config ../config/stand.json --scripts ../scripts/draco --scripts ../scripts/draco/drafts "../data/previousdata/Draco_*.csv" "../data/previousdata/Waterflow_*.csv" --exclude "Waterflow_*=exact copy of the matching Draco_20260827_* recording (same rows, same readings; only the header format differs)" --valve-alias SV-OP=SV-LOXBB --valve-alias SV-FP=SV-FBB --valve-alias SV-OV=SV-LOXV --jobs 4 --out ../docs/crio/interlock-replay-draco.md

python -m tools.replay_report --config ../config/moe.json --scripts ../scripts/moe --scripts ../scripts/moe/drafts "../data/previousdata/MOE_*.csv" --jobs 4 --out ../docs/crio/interlock-replay-moe.md
```

Draco takes about 30 s and MOE about 80 s with four jobs. The generated reports have no timestamps, so a rerun on the same files gives the same text. The three `--valve-alias` options map the old valve tags of the 2026-08-24 to 2026-08-26 recordings (SV-OP, SV-FP, SV-OV) to the current valves by function (section 4). The sensitivity runs in 2.4 add `--param lox_tank_trip_psi=1000 --param fuel_tank_trip_psi=1000` (and 950, 1050) and `--no-detail`.

Test of the tool: `crio/tests/test_replay_report.py` (15 tests on small synthetic recordings). No controller code was changed for it.

## 2. Draco

### 2.1 Facts the drafts rest on

| Fact | Value | Source |
|---|---|---|
| LOX tank relief RV2 | 1300 psig | P&ID V4.02 ("SP: 1300psig" on the LOX tank pressurant line, downstream of check valve C1) |
| Fuel tank relief RV3 | 1400 psig | P&ID V4.02 (downstream of check valve C3) |
| Other reliefs | RV1 1350 psig (LOX GN2 line after S1), RV4 350 psig (LOX dewar line), RV5 250 psi (purge manifold) | P&ID V4.02 |
| Tank proof | "Tested to 1700 psi held for 1 hr", both tanks | P&ID V4.02 |
| GN2 bottle bank | "4 X 6K" | P&ID V4.02 |
| Tank sensor bounds | PT4, PT14: warnHigh 950, dangerHigh 1000 | `config/stand.json` |
| Regulator abort | bb-ox and bb-fuel `abortAbove` 1200, runs whether the loop is on or not | `config/stand.json`, `crio/controller/blocks/bangbang.py` |
| Hot-fire setpoints | LOX 884 to 904 in the shipped sequences; 905 to 914 in the recordings; fuel 850 to 870 in the sequences, 875 to 880 in the recordings | `stand.json` seq-hotfire and seq-hotfire-copy2; the recordings' `bb-*` columns |

Which relief valve protects which tank is read from where each sits on the drawing; the drawing does not say it in words (open question 1).

### 2.2 Proposed items and replay results

47 of 48 Draco recordings were usable (section 4). "Margin" is threshold minus the recording's peak. Recording names are shortened (`20261016_113723_op70` is `Draco_20261016_113723_op70`). Times are the recording's `elapsed_s`.

| ID | Item | What it protects against, and what it does | Threshold | Source of the number | Replay over 47 recordings |
|---|---|---|---|---|---|
| D1 | **trip** `draco_lox_tank_overpressure`: PT4 above the threshold for 0.1 s | LOX tank climbing toward RV2 (1300) and proof (1700): BB valve stuck open, regulator or transducer failure. Latched ABORT | `lox_tank_trip_psi`, default **1100 psi** (param, 900 to 1250) | **No source for the number.** Chosen above the highest recorded PT4 (1029 psi) and the hot-fire setpoints (905 to 914), below abortAbove 1200 and 200 under RV2. Hold 0.1 s: no source, about 3 recorded samples | Never fired. Closest: `20261016_113723_op70` peak 1029.1 (margin 70.9, held 1021.3); `20261016_115012_op80` peak 961.5 (margin 138.5); `20260911_124919_hotfire` peak 954.9 (margin 145.1) |
| D2 | **trip** `draco_fuel_tank_overpressure`: PT14, same form | Fuel tank climbing toward RV3 (1400) and proof | `fuel_tank_trip_psi`, default **1100 psi** (param, 900 to 1300) | **No source for the number.** Same as the LOX side so the two behave alike; RV3 is 300 above it | Never fired. Closest: `20261016_113723_op70` peak 982.4 (margin 117.6); `20261016_115012_op80` peak 945.0 (margin 155.0); `20260911_123642_hotfire` peak 835.9 (margin 264.1) |
| D3 | **rule** `ilk_fuel_tank_relief` (armed only): open SV-FV and disable bb-fuel after PT14 above the threshold for 0.2 s | Same overpressure, one step before the trip. Both actions are toward safe (SV-FV safeState is open). Fuel twin of example.py's `lox_tank_relief`, which was not duplicated | `fuel_tank_vent_psi`, default **1050 psi** (param, 900 to 1200) | **No source.** Mirrors example.py's LOX placeholder (1050); between the highest recorded PT14 (982) and D2 (1100) | Never true in 47. Highest PT14 982.4 is 67.6 under it |
| D4 | **permit** SV-LOX-FILL to open only if SV-LOXV is open | Filling the LOX tank with its vent sealed. README (MOE section): "A sealed tank stalls at dewar head"; RV4 350 psig on the dewar line; seq-detank vents before it closes the fill | SV-LOXV open (no number) | README, seq-detank order, P&ID | 10 recorded opens of SV-LOX-FILL in 7 recordings. **Would have refused 3 of them in 2 recordings**: `20260911_122004_hotfire` 2 of 3 (first at 841.17 s, SV-LOXV closed, PT4 80 psi) and `20260911_123642_hotfire` 1 of 1 (510.25 s, PT4 159 psi). See 2.4 |
| D5 | **permit** SV-LOXV to closed only if SV-LOX-FILL is closed | The other half of D4: sealing the vent while the fill is open | SV-LOX-FILL closed (no number) | Same as D4 | 35 recorded vent closes in 22 recordings. **Would have refused 1**: `20260911_122004_hotfire` at 902.09 s (fill open, PT4 96 psi) |
| D6 | **when** `ilk_lox_tank_above_warn_bound`: warn, PT4 above 950 for 0.5 s | Pressure above the sensor warn bound; says so, does nothing. Acting here would stop a normal burn | 950 psi (constant) | `stand.json` PT4 warnHigh | Fired in 2: `20261016_113723_op70` at 610.41 s (2 firings, 992 psi); `20261016_115012_op80` at 109.30 s. Both nominal pressurization runs. `20260911_124919_hotfire` peaks at 954.9 but not for the 0.5 s |
| D7 | **when** `ilk_fuel_tank_above_warn_bound`: warn, PT14 above 950 for 0.5 s | Same, fuel side | 950 psi (constant) | `stand.json` PT14 warnHigh | Fired in 1: `20261016_113723_op70` at 444.99 s (980 psi) |
| D8 | **when** `ilk_purge_bus_near_relief`: warn, PT32 above the threshold for 0.3 s | Purge manifold within 10 psi of RV5 | `purge_bus_warn_psi`, default **240 psi** (param, 150 to 249) | RV5 250 psi from the P&ID; **the 240 has no source**, chosen 10 psi (4 %) under RV5. The config's PT32 bounds (205 warn, 220 danger) are below the 222 to 232 psi the recordings show in purges, so they were not used | Never fired. Highest PT32 231.9 (`20261016_115012_op80`, 238.82 s): margin 8.1 to the 240, 18.1 to RV5 |
| D9 | **when** `ilk_muscle_bus_above_warn_bound`: warn, PT31 above 115 for 1 s | Muscle bus above its sensor warn bound; the P&ID gives it no relief value | 115 psi (constant) | `stand.json` PT31 warnHigh | Fired in 1: `20260902_174927_bbtest` at 2120.9 s (2 firings); peak 117.4 |
| D10 | **when** `ilk_muscle_bus_sagging`: warn, PT31 below the threshold for 1 s after having been above it | The main valves and vents are pneumatic and spring-return; a bus that has sagged may not stroke them | `muscle_bus_low_psi`, default **85 psi** (param, 40 to 110) | **No source.** About 20 psi under the 100 to 114 psi of a charged bus in the recordings | Fired in 4: `20260831_222741_labtest` 1119.54 s; `20260911_125242_hotfire` 873.23 s; `20261014_183124_op90` 819.39 s (2); `20261016_115520_op90` 1366.33 s |
| D11 | **when** `ilk_lox_gn2_side_over_rating`: warn, PT1 above 6000 for 0.5 s | GN2 supply side above the 6K bottle rating | 6000 psi (constant) | P&ID "4 X 6K"; `stand.json` PT1 warnHigh 6000 (dangerHigh 6020) | Fired in 1: `20261016_102235_op40` at 111.82 s (4 firings, 6084 psi). Peak 6236.2 psi in the same recording |
| D12 | **when** `ilk_fuel_gn2_side_over_rating`: same on PT11 | Same | 6000 psi (constant) | Same; PT11 | Fired in 1: `20261016_094210_op30` at 673.46 s (3 firings, 6001 psi). Peak 6195.0 psi |
| D13 | **when** `ilk_chamber_above_warn_bound`: warn, PT0 above 1200 for 0.1 s | Chamber above its sensor warn bound. No trip is drafted: the P&ID gives no chamber rating | 1200 psi (constant) | `stand.json` PT0 warnHigh | Evaluable in 16 recordings (PT0 is blank in the other 31). Never fired. Highest PT0 514.2 (`20261016_115012_op80`, 151.76 s): margin 685.8 |
| D14 | **when** `ilk_fuel_main_without_lox_main`: warn, MV-F open with MV-LOX closed for 0.5 s | Fuel lead. seq-hotfire opens MV-LOX at 0.1 s and MV-F at 0.4 s. A warning and not a permit, because seq-custom-9 (Fuel Side Waterflow) opens MV-F alone on purpose | Valve states (no number); hold 0.5 s has no source | seq-hotfire, seq-custom-9 | Fired in 5: `20260826_173359_waterflow826` 417.78 s; `20260827_192118_waterflow721` 816.02 s (5 firings); `20260828_163715_test` 304.96 s (4); `20260831_222741_labtest` 172.66 s (3); `20260831_225855_labtest` 29.81 s |
| D15 | **when** `ilk_lox_press_into_open_vent`: warn, SV-LOXBB open with SV-LOXV open for 2 s | GN2 being vented through an open vent (a pressurant leak, not a tank hazard) | Valve states (no number); hold 2 s has no source, longer than a 500 ms BB pulse | README "Controller watchdog" | Fired in 8: `20260827_192118_waterflow721` 671.16 s; `20260827_202854_test` 489.85 s; `20260827_231521_test` 364.67 s; `20260911_101815_hotfire` 1775.80 s (4); `20260911_113337_hotfire` 813.83 s; `20260911_125242_hotfire` 304.83 s; `20261014_183124_op90` 217.16 s; `20261016_115520_op90` 637.17 s (3) |
| D16 | **when** `ilk_fuel_press_into_open_vent`: same, SV-FBB and SV-FV | Same | Same | Same | Fired in 9: `20260827_215915_press` 1459.70 s; `20260827_231521_test` 390.55 s; `20260828_163715_test` 100.44 s; `20260831_222741_labtest` 1120.36 s; `20260911_101815_hotfire` 2380.85 s; `20260911_125242_hotfire` 319.09 s; `20261014_183124_op90` 225.00 s; `20261016_094210_op30` 1216.87 s; `20261016_115520_op90` 858.00 s |

Draco totals: 2 trips, 2 permits, 1 rule, 11 `@when` warnings.

### 2.3 What `example.py` does in the same replay (not proposed here, left alone)

`example.py` carries PLACEHOLDER numbers; they are in the bundle, so the replay evaluated them too.

| Item | Replay over 47 recordings |
|---|---|
| trip PT4 above 1150 (hold 0.05 s) | Never fired. Closest: `20261016_113723_op70`, margin 120.9 |
| trip PT14 above 1150 | Never fired. Closest: `20261016_113723_op70`, margin 167.6 |
| rule `lox_tank_relief` (PT4 above 1050 for 0.2 s opens SV-LOXV, armed only) | Never true. Highest PT4 1029.1 is 20.9 under it |
| permit MV-F to open only if MV-LOX is open | 31 recorded opens of MV-F in 18 recordings. **Would have refused 14 of them in 5 recordings**: `20260826_173359_waterflow826` (1 of 2), `20260827_192118_waterflow721` (5 of 5), `20260828_163715_test` (4 of 5), `20260831_222741_labtest` (3 of 5), `20260831_225855_labtest` (1 of 1). These are fuel-side waterflows and lab tests with MV-F opened alone |

The two trips at 1150 and the LOX relief rule overlap with D1, D2 and the LOX side of D3 (D3 itself is the fuel twin). Both are in the bundle if both files are uploaded. The team should keep one set; deleting the other was not done here.

### 2.4 Findings to look at

**Trips that would have fired during a nominal test.** None of D1 or D2 fired at the drafted 1100 psi. The sensitivity runs show what lower thresholds would have done:

| Threshold (both tanks) | D1, LOX (PT4) fires in | D2, fuel (PT14) fires in |
|---|---|---|
| 1050 | none | none |
| 1000 (= the sensors' dangerHigh) | `20261016_113723_op70` at 610.13 s | none |
| 950 (= warnHigh) | `20260911_124919_hotfire` at 58.57 s, `20261016_113723_op70` at 610.01 s, `20261016_115012_op80` at 108.17 s | `20261016_113723_op70` at 444.59 s |

I think the 1000 psi case is a real event worth looking at rather than a threshold that is simply too tight, for this reason. In `20261016_113723_op70` the LOX regulator was stepped to setpoints of 400, 600, 800 and 880 psi. At the 600, 800 and 880 setpoints each regulator pulse sends PT4 up by about 90 to 120 psi (for example 810 to 914 at 606 s, 894 to 1012 at 627 s) and it then decays over 15 to 20 seconds. At the 880 setpoint that reaches 1012 to 1029 psi, past PT4's own dangerHigh. The data cannot say whether this is a real overshoot in the tank or a transducer reading the pulse near the pressurant inlet. The overshoot is not the same in every test: at a setpoint of 905 (op80) the peak was 961.5 psi, and at 914 (the 2026-09-11 hot fire) 954.9 psi. D1's closest approach is 70.9 psi (held value 1021.3), and the team should decide whether that is the margin they want.

The replay's real hot fires: the only recordings that contain a pressurized hot-fire sequence are `20261016_115012_op80` (seq-hotfire at 147.8 s; tanks 918 and 898 psi at the start; chamber peak 514 psi) and `20260911_124919_hotfire` (seq-hotfire-copy at 107.9 s, stopped by an operator ABORT 1.6 s later). The other hot-fire sequences in the data ran on near-empty tanks (PT4 under 55 psi, PT14 under 100 psi).

**Warnings that fired during nominal tests** (all are warn-only):

- D6 and D7 fired in the stepped pressurization runs (op70, op80). They are above the sensor warn bounds the GC display already uses.
- D11 and D12 fired in bottle fills (op30, op40 on 2026-10-16) at 6001 and 6084 psi, with peaks of 6195 and 6236. Both are above the config's own dangerHigh (6020). Either the bottles were over their stated 6K rating during fills or the bounds ignore fill heating; open question 6.
- D10 fired four times; D9 once at 117.4 psi.
- D14 fired in the fuel-side waterflows and lab tests, the same five recordings the example permit would have refused.
- D15 and D16 fired in 8 and 9 recordings, including hot-fire days. A press valve held open for 2 s with its vent open is either routine (venting while pressurizing during a leak check) or the warning is too noisy to keep; I could not tell which from the data.

**Permits that conflict with what was recorded.** D4 would have refused 3 of the 10 recorded LOX fill opens, both on 2026-09-11 with the tank at 80 to 159 psi and its bottom thermocouple near -250 degF, i.e. with LOX or LN2 in the tank. In `20260911_122004_hotfire` PT4 rose from 80 to 277 psi over the 70 seconds the fill was open, with the vent closed except for a 7 s opening at 895.5 s. So on that day the fill was done sealed, against dewar pressure. D5 would also have refused the one occasion on which the vent was closed with the fill open. The permit pair therefore says something the recorded practice does not do. Either it is wrong for how Draco is filled, or that practice is what the team wants to stop; I do not know which. No other recorded fill (7 in the 5 other recordings) was refused.

**Trips and limits with very large margins** (possibly too loose to protect anything, or possibly just never approached):

- D13 chamber warn: margin 686 psi in the 16 recordings that have a chamber reading.
- D1 and D2 against hot-fire pressures: in the recorded hot fire (op80) the tanks peaked at 962 and 945 psi, so the 1100 trips are 138 and 155 psi above anything a real burn showed. Against the setpoints (905 to 914 and 875 to 880) the trips are about 20 to 25 % higher. That is not necessarily too loose, because the regulator overshoots as described, but the replay cannot show it protects anything the stand has actually done.
- bb-ox and bb-fuel abortAbove 1200 (existing): never approached closer than 170.9 psi (PT4, op70) and 217.6 psi (PT14).
- D3: never true; closest margin 67.6 psi.

## 3. MOE

### 3.1 Facts the drafts rest on

| Fact | Value | Source |
|---|---|---|
| LOX and fuel tank relief | 937 psi each | MOE P&ID V2.0 |
| LOX and fuel tank MAWP | 940 psi (3 psi above the relief setting) | MOE P&ID V2.0 |
| GN2 tank MAWP, GN2 burst disk | 4500 psi, 5000 psi | MOE P&ID V2.0 |
| Actuator relief | 250 psi | MOE P&ID V2.0 |
| Tank sensor bounds | LOX-TANK-PT and FUEL-TANK-PT: warnHigh 860, dangerHigh 920 | `config/moe.json` |
| Regulator limits | bb-ox, bb-fuel: setpointMax 900, abortAbove 910, ventTrigger 880 (unwired: ventValve null, ventAuto false), deadband default 15 | `config/moe.json` |
| GN2 loop | overpressure 4600 (closes valves, does not abort), setpointMax 4500; GN2-BUS-PT dangerHigh 4500 | `config/moe.json` |

The numbers leave little room: warn 860, vent trigger 880, abortAbove 910, danger 920, relief 937, MAWP 940. The regulator's own band at the highest allowed setpoint (900 plus a 15 psi deadband = 915) is already above abortAbove 910. Two other numbers sit above a rating: gn2Press overpressure 4600 and example.py's COPV guard `GN2_BUS_PT < 4550`, both above the GN2 tank MAWP of 4500 (open question 9).

### 3.2 Proposed items and replay results

All 45 MOE recordings were usable. Recording names are shortened (`20261107_174700_op90` is `MOE_20261107_174700_op90`).

| ID | Item | What it protects against, and what it does | Threshold | Source of the number | Replay over 45 recordings |
|---|---|---|---|---|---|
| M1 | **trip** `moe_lox_tank_overpressure`: LOX-TANK-PT above the threshold for 0.1 s | LOX tank climbing to relief (937) and MAWP (940). Latched ABORT | `lox_tank_trip_psi`, default **900 psi** (param, 700 to 930) | The highest setpoint the config allows (bangbang setpointMax 900). **No other source.** 10 under abortAbove 910, 37 under relief | Never fired. Closest: `20261107_174700_op90` peak 464.2 (margin 435.8); `20261107_165235_op80` peak 402.5 (497.5); `20261107_120136_op50` peak 221.4 (678.6) |
| M2 | **trip** `moe_fuel_tank_overpressure`: FUEL-TANK-PT, same form | Same, fuel | `fuel_tank_trip_psi`, default **900 psi** (param, 700 to 930) | Same | Never fired. Closest: `20261107_165235_op80` peak 347.0 (margin 553.0); `20261107_174700_op90` peak 344.7 (555.3); `20261031_155610_op40` peak 157.4 (742.6) |
| M3 | **trip** `moe_gn2_bus_overpressure`: GN2-BUS-PT above the threshold for 0.1 s | GN2 bus charged past the 4500 psi tank rating by the ground loop or by hand. Latched ABORT, which closes GROUND GN2 PRESS and the fills; it does not vent the bus (seq-abort has no GN2 vent step) | `gn2_bus_trip_psi`, default **4400 psi** (param, 3500 to 4500) | MAWP 4500 from the P&ID. **The 4400 has no source**: 100 psi (2 %) under MAWP, above the COPV targets (500, 1500, 3000) and above the highest recorded bus pressure (3840) | Never fired. Closest: `20261107_165235_op80` peak 3839.8 (margin 560.2); `20261107_174700_op90` peak 2001.2 (2398.8); `20261107_181412_op100` peak 889.8 (3510.2) |
| M4 | **rule** `ilk_lox_tank_relief` (armed only): open LOX-VENT and disable bb-ox after LOX-TANK-PT above the threshold for 0.2 s | Same overpressure, one step before the trip. Both actions are toward safe. LOX twin of example.py's `fuel_tank_relief`, which was not duplicated | `lox_tank_vent_psi`, default **880 psi** (param, 700 to 920) | bangbang `ventTrigger` 880 in `moe.json` (the same number example.py's fuel rule uses) | Never true in 45. Highest LOX-TANK-PT 464.2 |
| M5 | **permit** GND-LOX-FILL to open only if LOX-VENT (the vehicle tank vent) is open | Filling the LOX tank with its vent sealed. README step 2: "With LOX VENT open (it is normally open), close GROUND LOX VENT and open GROUND LOX FILL. A sealed tank stalls at dewar head" | LOX-VENT open (no number) | README step 2; P&ID | 16 recorded opens of GND-LOX-FILL in 12 recordings. **Would have refused none** |
| M6 | **permit** LOX-VENT to closed only if GND-LOX-FILL is closed | The other half of M5: sealing the tank vent while the ground fill is open | GND-LOX-FILL closed (no number) | Same as M5 | 33 recorded vent closes in 17 recordings. **Would have refused 2**, both in `20261107_163134_op70ln2` (first at 822.59 s, fill open) |
| M7 | **when** `ilk_lox_tank_above_warn_bound`: warn, LOX-TANK-PT above 860 for 0.5 s | Above the sensor warn bound | 860 psi (constant) | `moe.json` warnHigh; relief 937 (P&ID) | Never fired (peak 464.2) |
| M8 | **when** `ilk_fuel_tank_above_warn_bound`: same on FUEL-TANK-PT | Same | 860 psi (constant) | Same | Never fired (peak 347.0) |
| M9 | **when** `ilk_gn2_bus_above_warn_bound`: warn, GN2-BUS-PT above 4000 for 0.5 s | The rung under M3 | 4000 psi (constant) | `moe.json` GN2-BUS-PT warnHigh; MAWP 4500 | Never fired (peak 3839.8, margin 160.2) |
| M10 | **when** `ilk_actuator_bus_near_relief`: warn, ACTUATOR-PT above 225 for 0.3 s | Actuator bus near its 250 psi relief | 225 psi (constant) | `moe.json` warnHigh 225; P&ID relief 250 | Never fired (peak 191.5, margin 33.5) |
| M11 | **when** `ilk_gse_muscle_above_warn_bound`: warn, GSE-MUSCLE-PT above 118 for 1 s | Above the sensor warn bound; the P&ID gives no relief | 118 psi (constant) | `moe.json` warnHigh 118 (dangerHigh 120) | Fired in 1: `20260925_194443_op20` at 807.65 s (5 firings); peak 118.2 |
| M12 | **when** `ilk_main_valve_open_actuator_low`: warn, MOV or MFV open while ACTUATOR-PT is below the threshold for 0.5 s | MOV and MFV are spring-return pneumatic valves on the actuator regulator (README); a bus that sags during a burn could let one close | `actuator_low_psi`, default **75 psi** (param, 20 to 140) | **No source.** The valves' stroke pressure is not in the repository; chosen as half of the 150 psi default of the ACTUATOR REG in the README | Fired in 12: `20260925_194443_op20` 227.36 s (15 firings, bus at 1 psi); `20260925_212325_op50` 965.74 s; `20260925_225647_op80` 547.22 s; `20260926_001326_op90` 347.07 s; `20261024_193337_op20` 122.26 s; `20261024_215602_op50` 2050.37 s; `20261024_235356_op90` 94.93 s; `20261031_133036_op20` 495.74 s; `20261101_151156_lox4` 266.87 s (12); `20261107_102334_op20` 103.11 s; `20261107_120136_op50` 4704.80 s; `20261107_181412_op100` 72.10 s |
| M13 | **when** `ilk_fuel_main_without_lox_main`: warn, MFV open with MOV closed for 0.5 s | Fuel lead. A warning and not a permit because seq-custom-5 and seq-custom-9 open MFV alone on purpose | Valve states (no number); hold 0.5 s has no source | seq-hotfire, seq-custom-5, seq-custom-9 | Fired in 13: `20260925_194443_op20` 244.93 s (4); `20260925_212325_op50` 3408.18 s; `20260926_001326_op90` 347.07 s (2); `20261024_215602_op50` 2631.52 s; `20261031_133036_op20` 495.74 s; `20261101_143336_fuel1` 237.73 s; `20261101_145959_fuel2` 34.30 s; `20261101_150513_fuel3` 12.60 s; `20261101_150733_fuel4` 21.20 s; `20261101_151156_lox4` 132.41 s (13); `20261107_102334_op20` 501.20 s; `20261107_120136_op50` 1762.93 s (4); `20261107_174700_op90` 106.52 s |
| M14 | **when** `ilk_fuel_fill_with_vent_closed`: warn, FUEL-FILL open with FUEL-VENT closed for 1 s | Fuel tank pressurizing from the storage tank. Not a permit: README step 3 gives no vent instruction and the pressure is low | Valve states (no number); hold 1 s has no source | README step 3; P&ID | Fired in 4: `20260925_205531_op40` 258.47 s (2); `20261024_200738_op40` 213.71 s (3); `20261031_155610_op40` 2791.49 s (2); `20261107_111416_op40` 2103.61 s |
| M15 | **when** `ilk_ground_gn2_into_open_vent`: warn, GND-GN2-PRESS open with GN2-VENT or GND-GN2-VENT open for 1 s | Gas going straight out a vent. README step 1: "Seal GN2 VENT and GROUND GN2 VENT, then use the COPV Press Tool" | Valve states (no number); hold 1 s has no source | README step 1 | Fired in 10: `20260925_194443_op20` 1050.65 s; `20260925_212325_op50` 4492.27 s (4); `20261024_215602_op50` 5132.56 s (2); `20261024_235622_op1010` 379.27 s; `20261031_130549_op10` 1208.35 s; `20261031_155610_op40` 879.04 s (4); `20261107_103223_op30` 965.9 s; `20261107_111416_op40` 337.5 s; `20261107_120136_op50` 4597.2 s; `20261107_181412_op100` 556.7 s |
| M16 | **when** `ilk_lox_press_into_open_vent`: warn, LOX-PRESS open with LOX-VENT open for 2 s | GN2 vented through an open tank vent | Valve states; hold 2 s has no source | README "Controller watchdog" | Fired in 4: `20260925_194443_op20` 397.22 s (4); `20260925_225647_op80` 373.23 s; `20261024_235622_op1010` 362.51 s; `20261101_151156_lox4` 1656.91 s |
| M17 | **when** `ilk_fuel_press_into_open_vent`: same on FUEL-PRESS and FUEL-VENT | Same | Same | Same | Fired in 4: `20260925_194443_op20` 397.22 s (3); `20260926_001326_op90` 446.44 s; `20261024_200738_op40` 764.24 s (3); `20261024_235622_op1010` 338.58 s |

MOE totals: 3 trips, 2 permits, 1 rule, 11 `@when` warnings.

### 3.3 What `example.py` does in the same replay (not proposed here, left alone)

| Item | Replay over 45 recordings |
|---|---|
| trip LOX-TANK-PT above 905 (hold 0.05 s) | Never fired. Closest margin 440.8 (`20261107_174700_op90`) |
| trip FUEL-TANK-PT above 905 | Never fired. Closest margin 558.0 (`20261107_165235_op80`) |
| rule `fuel_tank_relief` (above 880 opens FUEL-VENT, armed only) | Never true |
| permit GND-LOX-FILL to open only if **GND-LOX-VENT is open** | 16 recorded opens in 12 recordings. **Would have refused 7 in 5 recordings**: `20260925_212325_op50` (2 of 2, first at 4461.22 s), `20261024_215602_op50` (1 of 1), `20261107_120136_op50` (1 of 1), `20261107_163134_op70ln2` (2 of 2), `20261107_165235_op80` (1 of 1). In each the ground vent was closed, as README step 2 says it should be for a fill |

The example permit asks for the ground vent open; README step 2, and every recorded fill, close it. M5 uses the vehicle LOX-VENT instead. M1 and M2 overlap with example.py's two trips at 905; the same note as in 2.3 applies.

### 3.4 Findings to look at

**Trips that would have fired during a nominal test.** None. M1 to M3 never fired.

**Trips with very large margins.** The MOE recordings never got close to the trips, so the replay cannot say whether 900 psi is too loose or too tight:

- M1: highest LOX tank pressure in any recording is 464.2 psi (52 % of the trip), M2 347.0 psi (39 %). The recordings include no run at the 700 psi default setpoint or above (many are water, LN2 and checkout runs). The margins to M1 and M2 are 435.8 psi and 553.0 psi at the closest.
- M3: highest bus pressure 3839.8 psi, margin 560.2 psi (13 % of the trip).
- M9, M10: margins of 160.2 and 33.5 psi to their warn bounds.
- bb-ox and bb-fuel abortAbove 910 (existing): never closer than 445.8 psi.

**Permits that conflict with what was recorded.** M6 would have refused two vent closes in `20261107_163134_op70ln2` (an LN2 run in which the tank vent was sealed while the ground fill was open, at 822.59 s). M5 refused none of the 16 fills. The example's ground-vent permit conflicts with README step 2 and with 7 of 16 fills.

**Warnings that fired in nominal tests.**

- M12 fired in 12 of 45 recordings, mostly checkouts and waterflows in which MOV or MFV was commanded open with the actuator bus at about 1 psi, so they could not have stroked. Whether that is a nuisance warning or a useful check on the checkout procedure is for the team.
- M13 fired in 13 recordings, including the four fuel-side checkout recordings (`fuel1` to `fuel4`) and `lox4` (13 firings).
- M14 (4 recordings) says the fuel tank vent is routinely closed while filling, which is why it is a warning and not a permit.
- M15 fired in 10 recordings, so GROUND GN2 PRESS is often open with a GN2 vent open.
- M11: GSE muscle reached 118.2 psi once.

## 4. Recordings that could not be used, and caveats

**Not replayed**

| What | Why |
|---|---|
| `Draco_20260824_164418_hotfire.csv` (1323 rows, 34 s) | It was recorded with an old template config: sensor tags `PT-101` to `PT-601`, `TC-201`, `LC-101` and so on, with generic names ("Fuel Tank Pressure", "Ox Tank Pressure") that match no sensor in the current config, so no mapping is clear. Its tank-pressure columns read under 2.3 psi throughout, so a bench run. The tool skips it and says so |
| `Waterflow_1921`, `_2003`, `_2028`, `_2106`, `_2159`, `_2315` (`.csv`) | Exact copies of `Draco_20260827_192118_waterflow721`, `_200356_test`, `_202854_test`, `_210607_test`, `_215915_press` and `_231521_test` (same rows and readings, checked on PT4 and elapsed_s), in a newer header format with no `.meta.json`. Excluded so they are not counted twice |
| 7 Draco hot fires on 2026-09-04 (`Draco_20260904_112328`, `_115720`, `_122307`, `_125234`, `_132323`, `_133526`, `_142419`) | Only the `.meta.json` is in `data/previousdata`; there is no CSV. These were not replayed. If hot-fire recordings exist elsewhere they are the most useful ones to add |
| 12 MOE runs on 2026-09-26 and 2026-11-01 (`MOE_20260926_003131_op100`, `_112131_op10`, `_113317_op20`, `_114518_op30`, `_131724_op40`, `_142516_op50`, `_160509_op80`, `_171100_op81`, `_175443_op82leak`, `_203414_op83leak`, `_213644_op100`; `MOE_20261101_124129_waterload`) | Only the `.meta.json` is present; no CSV |

**Used with a mapping or a limitation**

- **Draco, 2026-08-24 to 2026-08-26 recordings** (`.meta.json` valve ids `SV-OP`, `SV-FP`, `SV-OV`): those three tags are mapped to `SV-LOXBB`, `SV-FBB` and `SV-LOXV` with `--valve-alias`. This is by function (the old names are "Ox Tank Press", "Fuel Tank Press", "Ox GN2 Vent"); the old DC channel numbers differ from the current ones (old SV-OP was channel 1, current SV-LOXBB is channel 2), which the replay does not use. The old ids `MV-O` and `SV-OPURGE` map by name without an alias. Those recordings are bench-level (tank pressures under 55 psi), so this mapping affects nothing in the headline results.
- **Sensor names that moved between tags.** In the config of the 2026-08-24 to 2026-08-26 recordings `PT23` was "Fuel Venturi Throat" and `PT24` "Fuel Venturi Inlet"; in the current config it is the other way round. The tool maps them by name (PT23 to PT24 and back). No draft item reads either.
- **Sensors kept by id although the recording's config names them differently:** PT1 and PT11 ("LOX Sol Upstream" and "Fuel Sol Upstream" then, "LOX GN2" and "Fuel GN2" now), TC4 to TC8 and a few others. They are kept by id because no other tag has that name. D11 and D12 read PT1 and PT11: the older recordings that name them "Sol Upstream" show 13 to 125 psi there, so they have no bearing on the 6000 psi result, which comes from the 2026-10-16 recordings whose names match.
- **Sensors in a recording but not in the current config** (PT3, PT13, `Thrust` and the venturi PTs on MOE after 2026-10-31) are ignored.
- **Blank sensor columns.** PT0 (chamber) is blank in 31 Draco recordings, so D13 was evaluated in 16. `LOX-ENGINE-PT` and `FUEL-ENGINE-PT` are blank in many MOE recordings; no draft item reads them.
- **Recorded operator aborts.** Five Draco recordings contain an operator ABORT (Esc) while a hot-fire sequence ran (`20260825_234606_hotfire` at 2.34 s, `20260828_163715_test` at 354.96 s, `20260831_222741_labtest` at 1118.15 s, `20260911_124919_hotfire` at 109.52 s, `20261014_183124_op90` at 817.77 s). None of the draft items fired near those times.

## 5. Open questions for the team

1. **Relief valve to tank.** The P&ID labels RV2 (1300 psig) and RV3 (1400 psig) but does not say in words which tank each protects. This review reads it from their position on the drawing. Is that right, and is the 100 psi difference between the two tanks intended?
2. **Trip thresholds, Draco (D1, D2).** The drafted 1100 psi has no source and sits 71 psi above the highest recorded PT4. Should the trip be at 1100, at the sensor's dangerHigh 1000 (which `20261016_113723_op70` would have tripped), or somewhere else? What margin to RV2 (1300) and to the 1700 psi proof test does the team want?
3. **BB overshoot at high setpoints.** In op70, regulator pulses at an 880 psi setpoint took PT4 to 1012 to 1029 psi. Is that a real tank overpressure, a transducer location effect, or something the board's predictive cutoff is meant to handle? It decides whether D1 should ever see those values.
4. **LOX fill practice on Draco (D4, D5).** On 2026-09-11 the LOX fill was opened with the vent sealed and the tank at 80 to 159 psi. Is a sealed (counter-pressure) fill intended? If so D4 and D5 should be dropped or changed; if not, they match what the team wants.
5. **The fuel-first permit in `example.py`.** It would have refused 14 recorded fuel-side opens (waterflows, lab tests). Should fuel-only flow tests continue to be allowed, in which case it must stay a warning (D14, M13), or should they need an explicit override?
6. **GN2 side above 6000 psi (D11, D12).** The recordings reach 6236 psi, above the "6K" bottle label and the config's dangerHigh of 6020. Are the bottles rated for that during fills, and should the bounds in `stand.json` move?
7. **Purge manifold (D8).** The recorded purges reach 232 psi against RV5 at 250. The config's warn (205) and danger (220) bounds are exceeded in normal use. Is 240 the right warning point, and should the config's PT32 bounds change?
8. **MOE tank trips (M1, M2) and the squeeze below the relief.** Warn 860, vent trigger 880, abortAbove 910, danger 920, relief 937, MAWP 940. The regulator's band at setpointMax 900 (up to 915) is already above abortAbove. Should setpointMax come down, or should abortAbove and the trip move up (the margin to the relief valve is 27 psi at 910)? The recordings never exceed 464 psi, so there is no recorded evidence either way.
9. **GN2 bus ratings (M3).** The GN2 tanks have a MAWP of 4500 psi on the P&ID. `gn2Press.overpressure` is 4600, GN2-BUS-PT dangerHigh is 4500 and example.py's COPV guard is 4550. Which number should hold, and should an overpressure here ABORT (M3) or only close the ground valves (today)? Note that ABORT does not vent the GN2 bus.
10. **GN2 line upstream of the QD.** GN2-FILL-PT and GN2-REG-PT read up to 5550 and 5593 psi in `20261107_105034_op31` (GSE side, bus at 332 psi). The P&ID does not rate that line. Is there a rating that should become a warning?
11. **MOE fill procedure and example.py's permit.** README step 2 closes GROUND LOX VENT for a fill; the example permit requires it open. Which is the procedure? M5 assumes README.
12. **Hand-opening GN2 BANG-BANG PRESS.** README says opening it by hand with GROUND GN2 PRESS open charges the bus toward bottle pressure. A permit that allowed it only while the GN2 loop is enabled would encode that, but the replay cannot evaluate `gn2Press.enabled`, so none was drafted. Does the team want one?
13. **Chamber.** There is no chamber trip because the P&ID has no chamber rating (MOE: design chamber 500 psi, injector 625 psi). D13 is warn-only and MOE has no chamber item. Should either stand have a chamber overpressure trip, and at what number?
14. **Warnings that fire in routine tests (D15, D16, M12 to M15).** Which are useful and which should be dropped, or turned into parameters of a pre-test checklist rather than a live warning?
15. **Hold times and the 0.1 s trip hold.** All hold times were chosen without a source (about 3 recorded samples for the trips). Are those acceptable for a trip that latches an ABORT?
16. **Which file is canonical.** `example.py` and `interlocks.py` both define tank trips (and `example.py` a relief rule) on both stands. Once the team has decided, one set should be deleted; nothing was deleted here.
17. **Missing recordings.** The seven Draco hot fires of 2026-09-04 and twelve MOE runs have a `.meta.json` and no CSV. Do the CSVs exist elsewhere? The recordings available contain one real Draco hot fire (op80, 2026-10-16) and one aborted attempt, and no MOE hot fire at pressure, which limits what this replay can say about the trips.
