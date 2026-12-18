import { createTestDb } from '../../server/db/database.js';
import { buildApp } from '../../server/app.js';

const app = await buildApp({ db: await createTestDb(), env: { NODE_ENV: 'test', ENABLE_TEST_CLOCK: 'true' } });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
await app.listen({ host: '127.0.0.1', port: 3196 });
