/**
 * `wheelchair-agent doctor` — verify the claims INSTRUCTIONS makes about this checkout.
 *
 * Each check cites where it came from (`source {file, quote}`); the citation is documentation, never a run-time
 * lookup. The engine lives in `doctor/run.js`; this facade is what the CLI and the tests import.
 */

export {
  CHECKS,
  DoctorError,
  collectRepoFiles,
  findCheck,
  readRepoFile,
  runChecks,
} from './doctor/run.js'
