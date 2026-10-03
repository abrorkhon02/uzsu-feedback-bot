# Deploying the UzSU Germany feedback bot

The bot runs on the UzSU Hetzner server under its own Linux user, its own PM2
process and its own PostgreSQL database and role. It shares nothing with the
Verify app. It uses Telegram long polling, so it needs no domain, nginx or
inbound port.

Deploy only from a reviewed, tagged commit. The anonymity guarantee rests on
operators running the reviewed code (see `docs/SPEC.md`, "Accepted limit").

Placeholders used below:

- `<tag>`: the release tag, for example `v1.0.0`.
- `<host>`: the SSH destination of the server.

## 1. One-time host setup

### Linux user

```sh
sudo adduser --disabled-password --gecos "" feedbackbot
sudo -u feedbackbot mkdir -p /home/feedbackbot/app /home/feedbackbot/backups
```

Node 20 (the host runs v20.20) and PM2 must be on the user's `PATH`:

```sh
sudo -u feedbackbot -i sh -c 'node -v && pm2 -v'
```

If PM2 is not installed for this user, install it for the user only
(`npm install -g pm2` with a user-level npm prefix), not as root.

### Database and role

The role name matches the Linux user, so `scripts/backup.sh` can use peer
authentication over the local socket. Generate the password on the server
(hex, so it needs no URL encoding) and keep it only in the `.env` file.

```sh
openssl rand -hex 32          # copy the output into the statements below
sudo -u postgres psql
```

```sql
CREATE ROLE feedbackbot LOGIN PASSWORD '<generated password>';
CREATE DATABASE uzsu_feedback OWNER feedbackbot;
REVOKE ALL ON DATABASE uzsu_feedback FROM PUBLIC;
\q
```

The role owns its database and nothing else; it has no rights on the Verify
database.

### Environment file

```sh
sudo -u feedbackbot -i
cd ~/app
cp .env.example .env          # after the first release is unpacked (step 2)
chmod 600 .env
```

Set in `.env`:

- `BOT_TOKEN`: the token from BotFather.
- `DATABASE_URL`: `postgresql://feedbackbot:<generated password>@127.0.0.1:5432/uzsu_feedback?schema=public`
- `LOG_LEVEL`: `info`.

Never set `DEBUG=grammy*` in this environment: grammY's debug output prints
update payloads, which contain identities.

### Routing config

`config/routing.json` is not in the repository. Create it on the server from
`config/routing.example.json` with the real chat ids (section 5), then
`chmod 600 config/routing.json`. The bot validates it at boot and refuses to
start on any error.

## 2. Release

On the workstation, from the repository, for a tagged commit:

```sh
git fetch --tags
rm -rf /tmp/feedbackbot-release && mkdir /tmp/feedbackbot-release
git archive <tag> | tar -x -C /tmp/feedbackbot-release
git rev-parse <tag>^{commit} > /tmp/feedbackbot-release/.release-commit
rsync -rlptv --delete \
  --exclude .env \
  --exclude config/routing.json \
  --exclude node_modules \
  --exclude dist \
  /tmp/feedbackbot-release/ <host>:/home/feedbackbot/app
```

Notes on the `rsync` call:

- `--delete` removes files that left the repository. The excludes protect the
  server-only files (`.env`, `config/routing.json`) and the build output.
  Write each exclude without a trailing slash.
- rsync from macOS keeps the local uid. Fix ownership afterwards:

```sh
ssh <host> 'sudo chown -R feedbackbot:feedbackbot /home/feedbackbot/app'
```

On the server, as `feedbackbot`:

```sh
sudo -u feedbackbot -i
cd ~/app
export CHECKPOINT_DISABLE=1   # no Prisma update check
npm ci                        # also runs prisma generate
npm run build
npx prisma migrate deploy     # applies prisma/migrations; never migrate dev here
```

`npm ci` keeps the dev dependencies, because the build needs TypeScript and
`migrate deploy` needs the Prisma CLI.

## 3. Start and update with PM2

First start:

```sh
cd ~/app
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup                   # prints one sudo command; run it once
```

Later releases, after step 2:

```sh
pm2 restart uzsu-feedback-bot
```

A restart loses drafts in progress and open forced-reply prompts by design:
they are held in memory only. Members start the draft again; reviewers press
the card button again.

Run exactly one instance. Two processes polling the same token conflict, and
the in-memory rate limiter would split.

Logs: `pm2 logs uzsu-feedback-bot`. Log lines carry event names, counts, and
error names and codes only. Install `pm2-logrotate` if it is not already
active on the host.

## 4. Backups

`scripts/backup.sh` writes `~/backups/uzsu_feedback-YYYY-MM-DD.sql.gz` with
mode 600, then deletes dumps that `find -mtime +14` matches (`KEEP_DAYS`).
Add it to the
`feedbackbot` user's crontab (`crontab -e`):

```cron
15 3 * * * /home/feedbackbot/app/scripts/backup.sh >> /home/feedbackbot/backups/backup.log 2>&1
```

It authenticates by peer authentication over the local socket as the
`feedbackbot` role. Check the first run with `ls -l ~/backups`.

What the rotation keeps: `-mtime +14` matches files whose age, counted in
whole days with the remainder dropped, is above 14, so a dump is deleted
only once it is at least 15 days old. With one run a day, the directory
holds the new dump plus the previous 14 or 15 (15 or 16 files): a dump from
exactly 15 days earlier survives one more day when that run finished a few
seconds later in the day than the current one.

Rotation runs only after a successful dump. A failed `pg_dump` or a corrupt
archive stops the script first (`set -e` with `pipefail`), so failed runs
never delete older dumps; during a run of failures nothing rotates.

A deleted case stays in older dumps until they rotate out: a case deleted by
the retention job can survive in backups for up to about 16 days.

Restore into an empty database:

```sh
gunzip -c ~/backups/uzsu_feedback-YYYY-MM-DD.sql.gz | psql --dbname=uzsu_feedback
```

## 5. Telegram setup

### Reviewer groups

Each route is a private group: one per department (or one forum group with a
topic per department), one for the sensitive team (`PERSON` and `COMPLIANCE`),
and one for UzSU Global. The sensitive and global chats must be separate from
every department chat; the config validation enforces this.

For each group:

1. Add the bot as a member, then promote it to admin. It needs no special
   admin rights; admin status lets it read the replies to its prompts and
   check membership with `getChatMember`.
2. For a forum group, enable Topics and create one topic per department.
3. Remember that membership of the group is the authorization: anyone in the
   group can act on its cases. Group admins control who reviews.

Old messages in the reviewer groups are the group admins' job. When the
retention job deletes a case, it also tries to delete the case's current
card, but Telegram lets a bot delete a message only within 48 hours of
sending it, admin rights or not. For a case closed 12 months earlier the
attempt therefore normally fails (it is logged as `card_delete_failed`),
and the card stays. Earlier cards, forced-reply prompts, notices and the
reviewers' own messages are never deleted by the bot. Group admins clear
old cards and other copies by hand, or set the group's auto-delete timer
(Telegram's "Auto-delete messages" setting) so messages disappear on their
own after the chosen period.

Reviewers act from their own accounts. Replies sent as an anonymous group
admin are refused.

### Finding chat and topic ids

The bot never logs chat ids, so find them in one of these ways.

From a message link (private supergroups): in the desktop or web client,
choose "Copy Message Link" on a message in the group or topic. A link
`https://t.me/c/1234567890/12/345` means chat id `-1001234567890`, topic id
`12` (message `345`). A link without the middle number has no topic.

From the Bot API, with the bot stopped (`pm2 stop uzsu-feedback-bot`), since
polling and `getUpdates` cannot run at the same time:

```sh
read -rs BOT_TOKEN            # paste the token; it stays out of shell history
# Send a message in the group (or topic) that mentions the bot, then:
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getUpdates" \
  | jq '.result[].message | {chat: .chat.id, title: .chat.title, topic: .message_thread_id}'
unset BOT_TOKEN
pm2 start uzsu-feedback-bot
```

Put the ids into `config/routing.json` and restart the bot.

## 6. Changing departments, regions or routes

Edit `config/routing.json` and run `pm2 restart uzsu-feedback-bot`. Cases
store a route key (`dept:IT`, `sensitive`, `global`), so moving a department
to a new chat moves its open cases too:

- Old cards in the previous chat stop accepting actions, because only the
  chat that currently owns the route may act.
- The bot sends nothing more to the previous chat. The next time something
  happens on a case (a status change, an added detail, a withdrawal), the bot
  posts a fresh card to the new chat, records its location, and sends the
  update there.
- Reviewers in the new chat can call up any case at once with
  `/case UZ-XXXX`.
- The old chat keeps its existing messages; its admins remove them if the
  chat should no longer hold the cases.

Do not remove a department key while it has open cases: their route would no
longer resolve, and they could not be delivered or acted on.

## 7. Local development and tests

These commands run on a workstation only, never against the server.

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm test                      # unit and bot tests, in-memory store
```

`npm run test:db` runs the bot tests again against PostgreSQL, plus the store
and privacy tests. It needs a throwaway local database and refuses any
non-local URL:

```sh
initdb -D /tmp/feedbackbot-pg -U postgres --auth=trust
pg_ctl -D /tmp/feedbackbot-pg -o "-p 55433" -l /tmp/feedbackbot-pg.log start
createdb -h 127.0.0.1 -p 55433 -U postgres uzsu_feedback_test
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55433/uzsu_feedback_test npm run test:db
pg_ctl -D /tmp/feedbackbot-pg stop
```

On macOS, prefix `initdb` and `pg_ctl` with `LANG=C LC_ALL=C` if the server
refuses to start. Tests block all outbound HTTP, so they never reach Telegram.
