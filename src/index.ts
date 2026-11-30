import { createWatchPartyServer } from './server.js';

const PORT = Number(process.env.PORT) || 4000;

const server = createWatchPartyServer();

process.on('uncaughtException', (err) => {
  server.logHub.log({
    server: 'watch-party',
    level: 'FATAL',
    event: 'UNCAUGHT_EXCEPTION',
    message: err?.message || String(err),
    meta: { stack: err?.stack },
  });
  console.error('[WatchPartyServer] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  server.logHub.log({
    server: 'watch-party',
    level: 'ERROR',
    event: 'UNHANDLED_REJECTION',
    message: err.message,
    meta: { stack: err.stack },
  });
  console.error('[WatchPartyServer] Unhandled Rejection:', reason);
});

server.listen(PORT).then((boundPort) => {
  console.log(`[WatchPartyServer] Listening on http://localhost:${boundPort}`);
});
