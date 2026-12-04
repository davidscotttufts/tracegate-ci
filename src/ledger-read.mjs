// The ledger's read API, for scripts outside this package (`tracegate-ci/ledger`).
//
// Read-only on purpose: the evidence logs are append-only and per host, and a footprint
// or blob written by anything but ingest could make the predictor skip a test. Writers
// stay internal (src/ledger.mjs). Every row comes back as strings keyed by the log's
// header; the *_HEADER constants name the columns of each log.
export {
  ledgerDir, readTsv, readFps, getBlob,
  SHADOW_HEADER, MISSES_HEADER, TRIAGE_HEADER, REASONS_HEADER, FULL_HEADER, SEAM_HEADER,
  ESCALATIONS_HEADER, DEPS_HEADER, CONDUCTOR_HEADER,
} from './ledger.mjs';
export { SHARED_LOGS, LOCAL_LOGS } from './sync.mjs';
