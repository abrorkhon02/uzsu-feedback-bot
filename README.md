# UzSU Germany Feedback Bot

A Telegram bot through which UzSU Germany members send feedback, named or anonymous, privately to the bot instead of into a group. The bot records each submission as a case, posts it to the people who should read it, and follows it from received to closed. Confidential cases never reach the leadership chat: they go to a separate private group that holds only the senior reviewers and the bot, or by private message when that group is not configured.

## What it does

- **Submission types.** Members choose Idea, Feedback, Working with someone, or Compliance concern. Ideas and feedback go to one forum topic of the leadership team chat with the chosen department, and region for Operations. Person and compliance cases go to the confidential group, or by private message to the sensitive reviewers; the "UzSU Global only" choice sends them only to the Global Chairperson. The department and region are labels on the card and never select a chat.
- **Departments.** Operations and Events (with regions), InfoCom (content and social media), Finance and Cooperation, IT (website, apps, Verify), and Office and leadership. A case carries its department, and the card shows it.
- **Member flow.** `/start` offers the four types, and one builder message carries the steps, edited in place for each choice: department and region, or the reviewer route, then anonymous or named, then the text, then a preview that states who will read the case. The confirmation shows a public reference such as `UZ-7KQ2` and a private access key shown once. `/status` with the key, `/mycases` for named cases, `/privacy`, `/myid` and `/cancel` cover the rest. Named cases are listed for their owner; anonymous cases are reached by key only.
- **Case lifecycle.** `RECEIVED` -> `SEEN` -> `IN_PROGRESS` -> `IMPLEMENTED` or `DECLINED`, plus `WITHDRAWN` by the submitter from any open status. Reviewers move cases forward and may skip steps, never back. Implemented requires a result and Declined a reason, and both are shown to the submitter. Reviewers may also post public replies and internal notes at any status.
- **Updates and pushes.** Status changes and public replies are pushed to a named submitter's chat, combined once the case has had no new update for 60 seconds. Anonymous submitters are never pushed to; they read updates with their access key.
- **Case links.** In a private chat a case reference opens the bot with the case or its key prompt; in the team topic and the confidential group it links to the live card message in that same topic, never into another group.
- **Reviewer flow.** Each case becomes a card: one in the team topic, one in the confidential group's topic, or one in each reviewer's private chat. Buttons move the status, reply, or add a note. Authorization is by the Telegram id lists in the routing config and by the chat a press comes from, never by group membership.
- **Confidential group.** The optional `sensitive` group is a private group with one forum topic, and it holds exactly the configured sensitive reviewers and the bot. Before the bot posts or edits anything there, it checks the membership. A passing check is reused for no more than 5 seconds and is dropped when the group's membership changes. A check that fails is reused for no more than 5 seconds: nothing is posted in the group, the case goes by private message to each reviewer, and each reviewer is warned once per failure episode.
- **Team chat.** The team topic has a pinned open-cases board, `/whatsup` to refresh it, `/case UZ-XXXX` to post a case again, `/help`, and per-chat switches: `/takeanap`, `/wakeup`, `/shutup`, `/speak` and `/vibecheck`. Nap holds new cards and notices; silent mode removes notification sounds. Settings and held items survive a restart.
- **Text only.** Photos, files, voice and stickers are refused, because they can carry identifying metadata.

## Privacy and anonymity

Telegram delivers the sender's account to the bot with every update, so the bot cannot be technically blind. The guarantee is that an anonymous case is never stored or logged with anything that identifies its sender:

- No Telegram user id, chat id, username or name is stored for an anonymous case, its events, or any action on it. No table or column can join them.
- Anonymous records carry a date only, with no time of day; named records store the id, chat id, username and display name with full timestamps.
- Drafts live in memory only and are lost on restart. Case ids are UUID v4 and references are random, never sequential.
- The private access key has at least 80 bits of entropy and is stored only as a SHA-256 hash. New cases are limited to 5 per member per Berlin day, and added details to 10 per case per day. The per-member limiter is keyed by an HMAC under a key that is regenerated daily, held in memory, and never written to disk.
- Logs exclude update payloads, user and chat ids, usernames and message text; errors are logged by name and code only.
- Delivery is immediate for anonymous cases too, so reviewers see in Telegram when a message arrived. The anonymity notice states that writing style, small details, very small departments and the moment a message arrives can still identify a sender.
- Closed cases are deleted 12 months after closing, with their events, by a daily job. Before deleting, it tries to delete every current copy of the case card, but Telegram lets a bot delete a message only within 48 hours, so a year-old copy usually stays. The team clears old cards by hand or with Telegram's auto-delete timer, as `/privacy` explains.
- Accepted limit: an operator with root access could change the code or inspect the database. The mitigation is process (reviewed commits, deploy from a tagged commit), not cryptography.

Nothing about a `sensitive` or `global` case reaches the team chat: no card, notice or reference. Nothing about a team case reaches the confidential group. The database enforces which card copies each route may have, so a routing mistake cannot leak a case into the wrong chat.

## How it works

TypeScript on Node 20.19 or later, grammY over long polling (no domain, webhook or inbound port), Prisma with PostgreSQL, pino for logging, and vitest for tests. One PM2 process runs `dist/main.js`; its definition is in [`ecosystem.config.cjs`](ecosystem.config.cjs).

| Path | Contents |
|---|---|
| `src/main.ts`, `src/app.ts` | Startup, config and wiring, bot start. |
| `src/bot/` | Telegram handlers: the member builder and status views, the signpost after a handover, reviewer card actions and forced-reply prompts, team-topic commands, access checks, in-memory session storage. |
| `src/copy/` | All user-facing text: member, reviewer and team messages, and command menus. |
| `src/domain/` | Rules independent of Telegram: Berlin dates, status transitions, references and keys, limits, the rate limiter. |
| `src/services/` | Case workflow, card rendering and delivery, the open-cases board, submitter pushes, the confidential group guard, retention, per-chat settings. |
| `src/store/` | The persistence port and its Prisma implementation, including the locking that keeps event order. |
| `src/config.ts`, `src/logger.ts`, `src/scheduler.ts`, `src/text.ts` | Config validation, the redacting logger, hourly and daily jobs, HTML escaping and case links. |
| `src/smoke.ts` | The read-only post-deploy check behind `npm run smoke`. |
| `prisma/` | Schema and migrations. The anonymity rules are database constraints and triggers, not only application code. |
| `tests/` | Unit tests, bot journeys on a stubbed Telegram API, and database and privacy tests. |

Two in-process jobs back the workflow: an hourly job that retries failed deliveries and card edits, and a daily retention job. Delivery is tracked per card copy and per notice, so a failed send stays pending instead of being lost, and a restart resumes it.

## Configuration

Runtime environment variables, set in `.env` on the server only (mode 600):

| Variable | Meaning |
|---|---|
| `BOT_TOKEN` | Token from BotFather. Required; the bot refuses to start without it. |
| `DATABASE_URL` | PostgreSQL URL of the bot's own database and role. Required. |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Default `info`. |
| `HANDOVER_BOT` | Optional username, without @, of the bot that feedback moved to. With it set, this bot only points there; see [docs/DEPLOY.md](docs/DEPLOY.md), "Handover to another bot". |

`config/routing.json` is not committed. Create it from [`config/routing.example.json`](config/routing.example.json) and set mode 600 on it:

- `team`: chat id and forum topic id of the leadership team topic that receives ideas and feedback. Both are required.
- `sensitive`: optional chat id and topic id of the confidential group. Without it, confidential cases go by private message.
- `departments`: department keys, labels and optional region lists.
- `managers`, `sensitiveReviewers`, `globalReviewers`: Telegram user ids. Each list must be non-empty, and one person may appear in several.
- `privacyContact`: the contact shown by `/privacy`.
- `standbyChats`: optional group ids that the bot ignores instead of leaving.

The file is validated at boot, and the bot refuses to start on any error. A change to it needs a restart.

## Development

Requires Node 20.19 or later and PostgreSQL.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

- `npm ci` installs dependencies and runs `prisma generate`.
- `npm run typecheck` runs the TypeScript compiler without emitting.
- `npm run lint` runs ESLint.
- `npm test` runs the unit and bot tests against an in-memory store, with network access blocked.
- `npm run test:db` runs the bot tests again on the Prisma store, plus the database and privacy tests. It needs `TEST_DATABASE_URL` pointing at a throwaway local PostgreSQL database; the tests refuse a non-local host. Setup commands are in [docs/DEPLOY.md](docs/DEPLOY.md), section 7.
- `npm run build` compiles to `dist/`.
- `npm start` runs the built bot with `--env-file=.env`.
- `npm run smoke` runs the read-only post-deploy check, one `PASS` or `FAIL` line per check.

## Run in Docker

The image holds the compiled bot and the Prisma CLI, and runs `node dist/main.js` as the non-root `node` user. It needs no `.env` file inside; configuration comes from an env file passed at runtime (keys as in `.env.example`). It exposes no port: the bot uses Telegram long polling and only makes outbound connections.

```sh
docker build -t uzsu-feedback-bot:$(git rev-parse --short HEAD) .
docker run --rm --env-file /path/to/feedback-bot.env uzsu-feedback-bot:<tag> npx prisma migrate deploy
docker run -d --name feedback-bot --env-file /path/to/feedback-bot.env uzsu-feedback-bot:<tag>
```

Mount `config/routing.json` (server-only, never baked into the image) read-only at `/app/config/routing.json`.

Run exactly one container per bot token. In Compose, the migration is the one-off `docker compose run --rm <service> npx prisma migrate deploy`; it is never part of the start command.

## Deployment

The bot runs on a Hetzner host under its own Linux user, PM2 process, database and role, and shares nothing with the Verify app. It uses long polling, so it needs no domain or inbound port, and deployments come only from a reviewed, tagged commit. Host setup, the `rsync` release, `prisma migrate deploy`, PM2, backups, and the Telegram group and topic setup are in [docs/DEPLOY.md](docs/DEPLOY.md).

## Documentation

- [docs/SPEC.md](docs/SPEC.md): the full v1 behaviour, routing, anonymity guarantees and retention.
- [docs/DEPLOY.md](docs/DEPLOY.md): host setup, release, PM2, backups, Telegram setup and local tests.
