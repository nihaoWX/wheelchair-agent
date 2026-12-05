/**
 * `wheelchair-agent doctor` — verify the claims INSTRUCTIONS makes about this checkout.
 *
 * The engine lives in `doctor/run.js`; this facade is what the CLI and the tests import.
 */

export {
  CHECKS,
  DoctorError,
  INSTRUCTION_FILES,
  collectRepoFiles,
  findCheck,
  readRepoFile,
  runChecks,
} from './doctor/run.js'
