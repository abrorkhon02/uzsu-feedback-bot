// Setup file for every test run: any attempt to open an outbound HTTP(S)
// request or use fetch fails the test, so no test can reach Telegram or any
// other external service. Prisma talks to the local database through its
// own engine and is not affected.
import http from 'node:http';
import https from 'node:https';

function blocked(): never {
  throw new Error('network access is blocked in tests');
}

for (const mod of [http, https]) {
  (mod as unknown as Record<string, unknown>).request = blocked;
  (mod as unknown as Record<string, unknown>).get = blocked;
}
(globalThis as unknown as Record<string, unknown>).fetch = blocked;
