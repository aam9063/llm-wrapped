// Runs a read task in a worker thread so the big scans overlap. Every worker builds its own
// read-only guard with the same allowlist; its access counters are merged back for the audit.
import { Worker } from 'node:worker_threads';

/**
 * @param {string} task  task name understood by worker.mjs
 * @param {object} data  structured-cloneable input
 * @returns {Promise<{result: any, audit: object}>} rejects when the worker cannot run
 */
export function runInWorker(task, data) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { task, ...data } });
    } catch (e) {
      reject(e);
      return;
    }
    worker.once('message', (msg) => (msg.error ? reject(new Error(msg.error)) : resolve(msg)));
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`worker exited with code ${code}`));
    });
  });
}
