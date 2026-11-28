import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();
const { Store } = await import('../src/index.ts');
const { filename, token, input, now, holdLock } = workerData;
const barrier = new Int32Array(workerData.barrier);
let consuming = false;
const store = new Store(filename, () => {
  if (consuming && holdLock) {
    consuming = false;
    parentPort.postMessage({ type: 'locked' });
    if (Atomics.wait(barrier, 0, 0, 5000) === 'timed-out') throw new Error('Lock barrier timeout');
  }
  return new Date(now);
});
store.sqlite.pragma('busy_timeout = 0');
parentPort.on('message', () => {
  consuming = true;
  try {
    const receipt = store.consumeApproval(token, input);
    parentPort.postMessage({ type: 'receipt', status: receipt.status });
  } catch (error) {
    parentPort.postMessage({ type: 'error', code: error.status ?? error.code });
  } finally {
    consuming = false;
  }
});
parentPort.postMessage({ type: 'ready' });
