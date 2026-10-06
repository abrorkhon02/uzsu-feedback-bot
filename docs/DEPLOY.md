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
`config/routing.example.json` with the real team chat id, topic id and
reviewer ids (section 5), then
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

Migrations are additive after the first deployment: the init migration is
never edited once applied, and each later schema change is its own folder
under `prisma/migrations`. `20261005120000_card_refresh_pending` adds the
`case_cards.refresh_pending` flag (default false) behind the card-edit retry.
`20261005200000_bot_settings` adds the `bot_settings` key/value table that
keeps the managers' pause and silent mode settings across restarts (empty
means not paused and not silent). `migrate deploy` applies both before the
restart.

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
they are held in memory only. A member who presses an old button gets a short
"That step expired, starting fresh" and the menu (a type button starts a new
draft at once); reviewers press the card button again. The pause and silent
mode settings survive a restart; held cases stay held until `/wakeup`.

The bot receives messages, button presses and its own membership changes
(`allowed_updates`: `message`, `callback_query`, `my_chat_member`); the last
one lets it leave groups and channels it was not configured for.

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

### Team chat and topic

Ideas and feedback of every department go to one place: the "Internal
Feedback" forum topic of the UzSU Germany leadership team chat.

1. In the leadership team group, enable Topics and create a topic named
   "Internal Feedback".
2. Put the group's chat id into `team.chatId` and the topic id into
   `team.topicId` (see "Finding chat and topic ids" below) and restart the
   bot before adding it. Both are required; the bot refuses to start
   without a topic id. A running bot added to a group that is not the
   configured team chat leaves it at once.
3. Add the bot as a member, then promote it to admin with the "Delete
   messages" right. Admin status lets it see managers' commands and replies
   in the topic; the delete right lets it remove a manager's command message
   and its own short notes there. Without the delete right these messages
   simply stay in the topic: the attempt fails silently and nothing else
   changes.
4. Each manager opens a private chat with the bot and presses Start once.
   Everything the bot says in answer to one manager (text prompts, command
   answers, hints) goes to that private chat, never to the group.

Being in the group does not authorize anyone: only the Telegram ids in
`managers` may act on cards in the topic, and only from that topic.

### Managing the bot in the team chat

Managers send these commands in the "Internal Feedback" topic. The command
message is deleted (with the "Delete messages" right) and the answer comes
in the manager's private chat with the bot, deleting itself after 30
seconds (`/whatsup` after 2 minutes). Anyone not in `managers`, a command
outside the topic, and a command sent as an anonymous group admin are
ignored without an answer.

| Command | What it does |
|---|---|
| `/takeanap` | Pause posting new cases to the team topic. New team cards and notices to team cards are held; members still get their key, and private-chat cases are never held. |
| `/wakeup` | Resume, posting the held cases in the order they were held and applying the card edits that waited, for example "Awake. 3 held cases posted." Team cases only: confidential retries stay with the hourly batch and are not counted. It stops at the first failure; the hourly batch posts the rest in order. |
| `/shutup` | Silent mode: every bot message to the team chat arrives without a notification sound. |
| `/speak` | Notifications back on (the default). Edits, prompts and hints stay silent. |
| `/whatsup` | Open team cases, one line each: reference, type, department, status, age in days. No submitter, no confidential case; at most 30 lines, then "and N more". |
| `/vibecheck` | Current settings: napping or not, silent or not, and the number of open team cases. |
| `/help` | List the commands. |

Hidden aliases keep working without appearing in the menu: `/pause`,
`/nap` and `/takeawalk` for `/takeanap`; `/resume` and `/gmvietnam` for
`/wakeup`; `/quiet` and `/shh` for `/shutup`; `/loud` and `/megaphone` for
`/speak`; `/cases` for `/whatsup`; `/settings` for `/vibecheck`; `/halp` for
`/help`. `/case UZ-XXXX` still reposts a card, also while napping.

- While napping, team cards already posted are not edited either: a
  manager acting on one gets "Saved. The card will update shortly.", and
  the card shows the change after `/wakeup`.

- The settings are stored in the `bot_settings` table and survive a
  restart. The order of held items is kept in memory: after a restart
  during a nap they post by submission date.
- If a manager has not pressed Start, `/whatsup`, `/vibecheck` and `/help`
  leave a short note in the topic asking them to start the bot, deleted
  after 15 seconds; `/takeanap`, `/wakeup`, `/shutup` and `/speak` take
  effect and post nothing in the group (`manager_dm_failed` in the log).
  `/case` gets the same note on failure, never its answer.
- Implemented, Declined, Reply and Note on a team card answer the button
  with "Check your private chat with the bot" and ask for the text there.
  The answer updates the card in the topic. A manager who never started the
  bot gets an alert on the button: "Open @<bot username> and press Start
  first". Seen and In progress only edit the card.
- In the team chat the bot ignores everything except managers' commands in
  the topic and a manager's direct reply to a card, which gets the hint "Use
  the buttons under the case to reply or add a note" in the private chat.
- On any update from another group or channel (being added, a command, a
  button press on an old card, a message), the bot leaves at once without
  posting or handling it, and logs only `left_unknown_chat`.

`PERSON` and `COMPLIANCE` cases never reach this chat. They go by private
message to the reviewers in `sensitiveReviewers` (or, for "Send to UzSU
Global instead", in `globalReviewers`).

### Commands and profile texts

Nothing is set by hand in BotFather. At every start the bot reads its
private-chat command menu (/new, /status, /privacy, /myid, /cancel), the
manager command menu shown to the team chat's admins (/takeanap, /wakeup,
/shutup, /speak, /whatsup, /vibecheck, /help), its short description and its
description, and writes each one only when it differs from the text in
`src/copy.ts`. The manager menu is visible to every admin of the team chat;
only ids in `managers` get an answer. A failure is logged by name and code
(`commands_sync_failed`, `team_commands_sync_failed`,
`short_description_sync_failed`, `description_sync_failed`) and the bot
starts anyway.

### Reviewer ids

`managers`, `sensitiveReviewers` and `globalReviewers` are lists of Telegram
user ids. To collect them, each reviewer:

1. opens a private chat with the bot and sends `/start` (the bot cannot
   message anyone who has not started it);
2. sends `/myid`; the bot replies with that person's id and stores and logs
   nothing;
3. sends the id to the bot administrator.

`sensitiveReviewers` holds three ids: the Secretary-General, the Deputy
Secretary-General and the UzSU Global Chairperson. `globalReviewers` holds
the Chairperson's id. The same id may appear in several lists.

If a private-chat card or a notice under it (an added detail, a withdrawal,
another reviewer's action) cannot be delivered, most often because the
reviewer has not started the bot or blocked it, the bot keeps that item
pending for that reviewer and retries it in the hourly batch. The batch
holds nothing back: every case and every submitter action, named or
anonymous, is delivered at once, and the batch only retries deliveries that
failed. Retention runs as a separate daily job. At startup the bot
logs the counts:

```text
{"level":30,...,"pendingDmCards":2,"pendingDmNotices":3,"reviewersWithPendingDms":1,"msg":"pending reviewer DMs"}
```

The log never names the reviewers. A non-zero count after a restart means
some reviewer has to open the bot and press Start.

### Old messages

Old messages in the team chat and in reviewers' private chats are cleared by
the team chat admins and by the reviewers. When the retention job deletes a
case, it also tries to delete every current copy of its card, but Telegram
lets a bot delete a message only within 48 hours of sending it. For a case
closed 12 months earlier the attempt therefore normally fails (it is logged
as `card_delete_failed`), and the copies stay. Earlier cards, notices and the
reviewers' other messages are never deleted by the bot. Clear them by hand,
or set Telegram's "Auto-delete messages" timer on the team chat and on each
reviewer's private chat with the bot.

Forced-reply prompts are the exception. They are always sent in the
reviewer's private chat with the bot, for team cards too. Once a reviewer's
answer is saved and the card shows it, the bot deletes its prompt and the
answer, and a prompt left unanswered for
24 hours is deleted on the next one-minute purge. Short hints ("Please reply
with text.", "Use the buttons under the case to reply or add a note.") and
command answers are deleted after 30 seconds (`/whatsup` after 2 minutes).
In a private chat the bot may always do this; in the team topic, where only
managers' command messages and the 15-second and 30-second fallback notes
are deleted, it needs the "Delete messages" admin right (see above). Without
it, or after the 48-hour window, the delete fails silently and the message
stays. Prompts are held in memory: after a restart the bot can no
longer delete prompts it sent before, and a reviewer presses the card button
again.

Telegram's flood control (429 with a wait time) is waited out and the call
repeated, at most 3 times and for waits up to 30 seconds, so a long
`/wakeup` keeps its order. If Telegram still refuses a card edit (for
example a longer rate limit or a network error), the copy is marked and the
hourly batch edits it again (`card_edit_failed` in the log, `refreshes` in
the "batch retried" line). A 403 (the reviewer blocked the bot) is given up
on at once (`card_edit_gave_up`), like a deleted card message.
While the acting reviewer's own copy is behind, their prompt and answer stay
in the chat with the hint "Saved. The card will update shortly.", and are
deleted once the batch has updated that copy.

Reviewers act from their own accounts. Commands and replies sent as an
anonymous group admin are ignored.

### Finding chat and topic ids

The bot never logs chat ids, so find them in one of these ways.

From a message link (private supergroups, no bot needed): in the desktop or
web client,
choose "Copy Message Link" on a message in the topic. A link
`https://t.me/c/1234567890/12/345` means chat id `-1001234567890`, topic id
`12` (message `345`).

From the Bot API, with the bot stopped (`pm2 stop uzsu-feedback-bot`), since
polling and `getUpdates` cannot run at the same time. A stopped bot may be
added to the group first; it does not leave while stopped:

```sh
read -rs BOT_TOKEN            # paste the token; it stays out of shell history
# Send a message in the topic that mentions the bot, then:
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getUpdates" \
  | jq '.result[] | select(.message) | .message | {chat: .chat.id, title: .chat.title, topic: .message_thread_id}'
unset BOT_TOKEN
```

Put the ids into `config/routing.json` before `pm2 start uzsu-feedback-bot`.
The bot processes the queued "added to group" update on start, and would
leave the group if its id were not configured yet.

## 6. Changing managers, reviewers, departments or the team chat

Edit `config/routing.json` and run `pm2 restart uzsu-feedback-bot`.

Managers and reviewers:

- Authorization reads the current lists, so a removed id can no longer act
  on any card, including copies already in that person's private chat.
- A reviewer removed from `sensitiveReviewers` or `globalReviewers` gets no
  further updates; the copies already in their private chat stay there until
  they delete them.
- A reviewer added to a list receives a full copy of an open case of that
  route, with the details the submitter added, the next time something
  happens on the case (a status change, a reply, an added detail), or at once
  when they send `/case UZ-XXXX` in their private chat with the bot (the
  card followed by every detail added so far). They
  must `/start` the bot first.
- Every list must stay non-empty; the config validation enforces it.

Team chat or topic:

- Cases store a route key (`team`, `sensitive`, `global`), not a chat, so
  moving the team chat or topic moves the open idea and feedback cases too.
- Cards in the previous topic stop accepting actions, and the bot sends
  nothing more there. In a previous chat, the first update the bot receives
  from it (a button press, a command) makes it leave that chat. The next time something happens on a case, the
  bot posts a fresh card in the new topic and sends the update there.
- Managers can call up any case at once with `/case UZ-XXXX` in the new
  topic.
- Put the new chat id into the config and restart before adding the bot to
  the new group; a running bot leaves any group that is not the configured
  team chat, and leaves the old group on the next update it gets from
  there.

Departments and regions are labels on the case. Adding or renaming one
changes what members can choose; a removed department's open cases keep
working and show the stored key on their card. Members see the names and
descriptions from `memberDepartments` in `src/copy.ts`, keyed by the
department key; a new key without an entry there is shown to members by its
config label until one is added.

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
