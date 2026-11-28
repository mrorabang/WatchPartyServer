import { createWatchPartyServer } from './server.js';

const PORT = Number(process.env.PORT) || 4000;

const server = createWatchPartyServer();

server.listen(PORT).then((boundPort) => {
  console.log(`[WatchPartyServer] Listening on http://localhost:${boundPort}`);
});
