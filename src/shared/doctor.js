/**
 * `wheelchair-agent doctor` — verify the claims INSTRUCTIONS makes about this checkout.
 *
 * Each check cites where it came from (`source {file, quote}`); the sentence is documentation, never compared
 * with the file, and the file must exist (the engine FAILs a check that cites a missing one). The engine lives
 * in `doctor/run.js`; this facade is what the CLI and the tests import.
 */

export {
  CHECKS,
  DoctorError,
  collectRepoFiles,
  findCheck,
  instructionFiles,
  readRepoFile,
  runChecks,
} from './doctor/run.js'
