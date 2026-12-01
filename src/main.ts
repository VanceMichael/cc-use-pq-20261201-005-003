import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {StaffAccounts, stationServer} from './http.js';
import {JournalStore} from './state.js';

function start(): void {
  const staffPath = process.env.STATION_STAFF_FILE;
  if (!staffPath) {
    throw new Error('Set STATION_STAFF_FILE to the staff configuration path');
  }
  const accounts = new StaffAccounts(JSON.parse(readFileSync(staffPath, 'utf8')));
  const port = Number(process.env.PORT ?? '8080');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid port');
  }
  const journalPath = resolve(process.env.STATION_JOURNAL ?? 'var/station.json');
  const store = new JournalStore(journalPath);
  const server = stationServer(store, accounts);
  server.on('error', error => {
    store.close();
    console.error(error.message);
    process.exitCode = 1;
  });
  let shuttingDown = false;
  const close = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.close(() => store.close());
    server.closeIdleConnections();
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
  server.listen(port, '127.0.0.1', () => {
    console.log('Equipment desk listening at http://127.0.0.1:' + port);
  });
}

try {
  start();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not start equipment desk');
  process.exitCode = 1;
}
