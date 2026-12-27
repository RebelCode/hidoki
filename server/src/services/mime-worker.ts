import { parentPort, workerData } from 'node:worker_threads';
import { parseMail } from './mime.ts';

parentPort!.postMessage(parseMail(Buffer.from(workerData as Uint8Array)));
