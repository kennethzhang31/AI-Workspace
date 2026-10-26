import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();
const { Store } = await import('../src/index.ts');
const barrier = new Int32Array(workerData.barrier);
let beginning = false;
const store = new Store(workerData.filename, () => {
  if (beginning && workerData.holdLock) {
    beginning = false;
    parentPort.postMessage({ type: 'locked' });
    if (Atomics.wait(barrier, 0, 0, 5000) === 'timed-out') throw new Error('Lock barrier timeout');
  }
  return new Date('2026-10-24T12:00:00Z');
});
store.sqlite.pragma('busy_timeout = 0');
parentPort.on('message', () => {
  beginning = true;
  try {
    if (workerData.operation === 'begin')
      store.chat.begin(workerData.id, { content: 'Contending prompt', modelId: 'test-model' }, [
        'test-model',
      ]);
    else store.chat.move(workerData.id, { projectId: workerData.projectId });
    parentPort.postMessage({ type: 'committed' });
  } catch (error) {
    parentPort.postMessage({ type: 'error', code: error.status ?? error.code });
  } finally {
    beginning = false;
  }
});
parentPort.postMessage({ type: 'ready' });
