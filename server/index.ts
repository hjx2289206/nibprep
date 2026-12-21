import 'dotenv/config';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '127.0.0.1';

const app = await buildApp();
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[InkPrep API] received ${signal}, closing server...`);
  const forceTimer = setTimeout(() => {
    console.error('[InkPrep API] graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 15_000);
  forceTimer.unref();
  app
    .close()
    .then(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    })
    .catch((err) => {
      clearTimeout(forceTimer);
      console.error('[InkPrep API] error during shutdown:', err);
      process.exit(1);
    });
};
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown(signal));

app
  .listen({ port: PORT, host: HOST })
  .then(() => {
    console.log(`[InkPrep API] listening on http://${HOST}:${PORT}`);
  })
  .catch((err) => {
    console.error('[InkPrep API] failed to start:', err);
    process.exit(1);
  });
