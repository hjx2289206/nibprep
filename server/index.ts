import 'dotenv/config';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '127.0.0.1';

const app = await buildApp();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());

app
  .listen({ port: PORT, host: HOST })
  .then(() => {
    console.log(`[InkPrep API] listening on http://${HOST}:${PORT}`);
  })
  .catch((err) => {
    console.error('[InkPrep API] failed to start:', err);
    process.exit(1);
  });
