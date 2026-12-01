import { startSolServer } from '../bridges/sol/server.mjs';
import { randomUUID } from 'node:crypto';

if (!process.send) throw Error('Fixture broker requires a private parent IPC channel.');
const clock = process.env.SOL_TEST_CLOCK;
const providerTasks = process.env.SOL_TEST_PROVIDERS === '1' ? {
  start(_scope, task) {
    return { backend: task.backend, status: 'completed', task_id: randomUUID(), idempotency_key: task.idempotencyKey,
      session_id: task.sessionId ?? randomUUID(), answer: 'offline provider fixture',
      resumed: Boolean(task.sessionId), parent: task.parentIdempotencyKey, usage: { input: 12 } };
  }
} : undefined;
let next = 0;
startSolServer({
  configPath: process.argv[2],
  dispatch: { providerTasks },
  async callBroker(envelope, signal) {
    if (process.env.SOL_TEST_BROKER_UNAVAILABLE) throw Error('Fixture broker unavailable.');
    signal.throwIfAborted();
    const id = ++next;
    return new Promise((resolve, reject) => {
      const closed = () => { cleanup(); reject(Error('Fixture IPC interrupted.')); };
      const receive = message => {
        if (message.id !== id) return;
        cleanup();
        resolve(message.reply);
      };
      const cleanup = () => {
        process.off('message', receive);
        signal.removeEventListener('abort', closed);
      };
      process.on('message', receive);
      signal.addEventListener('abort', closed, { once: true });
      process.send({ id, envelope });
    });
  },
  ...(clock ? { clock: () => new Date(clock) } : {})
});
