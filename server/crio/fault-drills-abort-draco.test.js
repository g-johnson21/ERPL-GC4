/**
 * Fault drills 7 and 8 for Draco (docs/crio/fault-drills.md): ABORT during each phase of the hot fire, and an abort
 * threshold tripped by the simulated physics. The cases are in fault-drill-cases.js.
 *
 *   node --test server/crio/fault-drills-abort-draco.test.js
 */
import test from 'node:test';
import { defineHotfireAbortDrills, defineThresholdDrill } from './fault-drill-cases.js';

defineHotfireAbortDrills(test, 'draco');
defineThresholdDrill(test, 'draco');
