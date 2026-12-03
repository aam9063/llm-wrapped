// Worker-thread entry point (see parallel.mjs). Same guard, same allowlist, read-only.
import { parentPort, workerData } from 'node:worker_threads';
import { createGuard } from './fsguard.mjs';
import { makePeriod } from './util.mjs';

const { task, home, year, until } = workerData;
try {
  const guard = createGuard({ home });
  const period = makePeriod(year, until);
  let result;
  if (task === 'codex-files') {
    const { parseCodexFile } = await import('./adapters/codex.mjs');
    result = workerData.files.map((path) => parseCodexFile(guard, path, period));
  } else if (task === 't3') {
    const { readT3 } = await import('./adapters/t3.mjs');
    result = await readT3(guard, period);
  } else {
    throw new Error(`unknown task: ${task}`);
  }
  parentPort.postMessage({ result, audit: guard.audit });
} catch (e) {
  parentPort.postMessage({ error: e?.message ?? String(e) });
}
