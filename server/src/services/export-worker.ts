import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { writeExportZip, type ExportInput, type ExportMessage } from './export-job.ts';

// The export job's thread: its own read-only connection, the same snapshot and zip as the loop path.
const input = workerData as ExportInput;
const db = new DatabaseSync(input.dbFile!, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000');
const post = (m: ExportMessage) => parentPort!.postMessage(m);
try {
  post({ type: 'done', size: await writeExportZip(db, input, post) });
} finally {
  db.close();
}
