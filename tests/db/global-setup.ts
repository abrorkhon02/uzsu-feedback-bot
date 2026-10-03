import { execFileSync } from 'node:child_process';

// Applies the committed migrations to the throwaway test database before the
// database suites run. Refuses any database that is not on this machine, so
// the suites (which truncate tables) can never touch a shared database.
export default function setup(): void {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required for npm run test:db');
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('TEST_DATABASE_URL must point at a local database');
  }
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    // CHECKPOINT_DISABLE stops the Prisma CLI's update check from calling out.
    env: { ...process.env, DATABASE_URL: url, CHECKPOINT_DISABLE: '1' },
    stdio: 'ignore',
  });
}
