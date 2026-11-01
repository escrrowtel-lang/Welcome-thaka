// Must be imported first by the entry point. Loads .env (if present) and
// silences the single ExperimentalWarning that node:sqlite emits on Node 22,
// because the module is stable for this use and the warning is noise in logs.

import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

const originalEmit = process.emit;
process.emit = function emitFiltered(name, data, ...rest) {
  if (name === 'warning' && data?.name === 'ExperimentalWarning' && /SQLite/i.test(String(data.message))) {
    return false;
  }
  return originalEmit.call(this, name, data, ...rest);
};
