// No config loading or service connections. Never print a path or a raw SQLite error.
import { runBackupCheck } from './backup-review.mjs';

process.exitCode = runBackupCheck(process.argv.slice(2));
