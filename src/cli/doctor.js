// Thin backwards-compatible barrel: the implementation lives in focused submodules under src/cli/doctor/
// (plus src/cli/repair.js and src/cli/doctor-json.js).
export { cmdDoctor } from './doctor/doctor.js';
export { printDoctorText } from './doctor/render.js';
export { runDoctorFixCli } from './doctor/fix.js';
export { cmdRepair } from './repair.js';
export { getDedupeActiveCopyUnsafeReason, cmdDedupe } from './doctor/dedupe.js';
export { cmdClean } from './doctor/clean.js';
export { projectNpmAllowScriptsForJson } from './doctor-json.js';
