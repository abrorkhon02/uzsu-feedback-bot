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
- `HANDOVER_BOT`: leave it out until feedback moves to another bot (section 5,
  "Handover to another bot").

Never set `DEBUG=grammy*` in this environment: grammY's debug output prints
update payloads, which contain identities.

### Routing config

`config/routing.json` is not in the repository. Create it on the server from
`config/routing.example.json` with the real team chat id and topic id, the
confidential group's chat id and topic id (`sensitive`, optional), and the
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
keeps the pause and silent mode settings across restarts (empty means not
paused and not silent). The settings are kept per chat (`paused:<chat id>`,
`quiet:<chat id>`) without a schema change; the team chat's older
`team_paused` and `team_quiet` rows still apply to the team chat until a
switch is first used there, so a live nap or silent mode carries over. `migrate deploy` applies both before the
restart. `20261011120000_sensitive_group_card` adds the card kind
`SENSITIVE_CARD` (the card of a confidential case in the confidential
group) and lets the routing checks accept it for the `sensitive` route
only; existing copies keep their kind, so it needs no backfill and applies
to an existing database as is.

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

A restart loses drafts in progress by design: they are held in memory only.
A member who presses an old button gets a short "That step expired, starting
fresh" and the menu (a type button starts a new draft at once). An open
forced-reply prompt keeps working: an answer to it after a restart is
recognised from the prompt message itself, for up to 24 hours after it was
sent. The pause and silent
mode settings of every chat survive a restart; held cases stay held until
`/wakeup` in their chat.

The bot receives messages, button presses and its own membership changes
(`allowed_updates`: `message`, `callback_query`, `my_chat_member`,
`chat_member`). `my_chat_member` lets it leave groups and channels it was not
configured for. Both membership updates for the confidential group drop the
cached membership check. Telegram sends `chat_member` only for groups where the
bot is an administrator.

Run exactly one instance. Two processes polling the same token conflict, and
the in-memory rate limiter would split.

Logs: `pm2 logs uzsu-feedback-bot`. Log lines carry event names, counts, and
error names and codes only. Install `pm2-logrotate` if it is not already
active on the host.

### Smoke check

A few seconds after the restart, still as `feedbackbot` in `~/app`:

```sh
npm run smoke
```

The check is read-only: it asks Telegram and the database questions and
changes nothing. It sends, edits, pins and deletes no message, writes no
command menu and runs no SQL other than `SELECT`. It reads `BOT_TOKEN` and
`DATABASE_URL` from `.env` and the routing from `config/routing.json`, as the
bot does, prints one `PASS` or `FAIL` line per check and exits non-zero when
any check fails. It never prints the token or the database URL, error
messages included.

| Check | Passes when |
|---|---|
| `getMe` | Telegram accepts the token |
| `bot rights in the team chat` | the bot is an administrator (or the owner) of the team chat with the right to pin and delete messages |
| `team topic id` | `team.topicId` is set in `config/routing.json` |
| `bot rights in the confidential group` | with `sensitive` configured: the bot is an administrator (or the owner) of the confidential group with the right to pin and delete messages |
| `confidential group topic id` | with `sensitive` configured: `sensitive.topicId` is set |
| `confidential group members` | with `sensitive` configured: the group holds exactly the sensitive reviewers and the bot (the bot's membership guard passes); the detail gives counts only |
| `command menu: ...` | each menu on Telegram equals the one in `src/copy/commands.ts`: private chats, the team chat, the team chat administrators, the confidential group and its administrators (when configured), and each manager's and reviewer's private chat (labelled "manager 1 of N", never by id) |
| `database reachable` | `SELECT 1` answers |
| `database migrations` | every directory of `prisma/migrations` is finished in `_prisma_migrations`; a pending, half-applied or unknown migration fails |

A failing menu check right after a restart usually means the bot has not
finished starting; run the check again after a few seconds. A `FAIL` on the
migrations line means `npx prisma migrate deploy` has not run for this
release.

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
3. Add the bot as a member, then promote it to admin with the "Pin
   messages" and "Delete messages" rights. Admin status lets it see the
   commands and replies in the topic. "Pin messages" keeps the open-cases
   board pinned; without it the board stays an ordinary message, and
   `/whatsup` posts the list once instead (deleted after 2 minutes).
   "Delete messages" lets it remove command messages and its own short
   notes; without it these messages simply stay in the topic: the attempt
   fails silently and nothing else changes.
4. Each manager opens a private chat with the bot and presses Start once.
   Manager commands are used there, and everything the bot says in answer
   to one manager (command answers, hints) goes there, never to the group.
   The forced-reply prompts of text actions on team cards are the one
   exception: they are posted in the topic, addressed to the manager who
   pressed the button, and removed once answered.

Being in the group does not authorize anyone: only the Telegram ids in
`managers` may act on cards in the topic, and only from that topic.

### Managing the bot in the team chat

The switches (`/takeanap`, `/wakeup`, `/shutup`, `/speak`, `/vibecheck`)
act on the chat they are sent in. In the team topic they switch the team
chat and only managers may use them; in a private chat they switch that
chat alone and managers, sensitive reviewers and global reviewers may use
them. `/case` is answered where it is sent (see the table). `/whatsup`
(the list) and `/help` are manager commands of the private chat. Answers in a private chat delete themselves after 30
seconds (`/whatsup` after 2 minutes); anyone else sending these commands in
a private chat gets the member menu hint.

| Command | Where | What it does |
|---|---|---|
| `/whatsup` | Private chat (managers) | Open team cases, one line each: reference, type, department, status, age in days. No submitter, no confidential case; at most 30 lines, then "and N more". |
| `/whatsup` | Team topic, anyone | The command is deleted and the pinned open-cases board is refreshed and pinned again. Nothing new is posted. |
| `/takeanap` | Team topic (managers) | Pause posting new cases to the team topic. New team cards, notices to team cards, card edits and board updates are held; members still get their key, and private-chat copies are not affected. |
| `/takeanap` | Private chat (managers and reviewers) | Hold this chat's new card copies and notices (confidential and global cases). The other reviewers receive theirs at once; nothing is ever moved to another chat. Card edits are not held. |
| `/wakeup` | Where the nap was set | Resume, posting what that chat held in the order it was held (in the topic also applying the card edits that waited and updating the board), for example "Awake. 3 held cases posted." Other chats' items are neither sent nor counted. It stops at the first failure; the hourly batch posts the rest in order. |
| `/shutup` | Team topic (managers), or private chat (managers and reviewers) | Silent mode for that chat: every bot message to it arrives without a notification sound. Other chats are not affected. |
| `/speak` | Same as `/shutup` | Notifications back on in that chat (the default). Edits, prompts, hints and the board stay silent. |
| `/vibecheck` | Same as `/shutup` | In the topic: the team chat's nap, silent mode and open team cases. In a private chat: this chat's nap and silent mode, and for a manager the team topic's too. |
| `/case UZ-XXXX` | Team topic (managers) | Post a team card again in the topic, with its buttons and details, and delete the previous card message, so the topic keeps one card per case. Any other reference gets "No case with that reference is available here." for 15 seconds, the same for unknown and confidential references. Works while napping too. |
| `/case UZ-XXXX` | Private chat | A manager sees a team card read-only, with a link to the live card in the topic (or a note that it is not posted yet); nothing is sent to the team chat. A sensitive or global reviewer gets their own card again, and the previous one is deleted. |
| `/help` | Both | In the private chat: the manager commands. In the topic: the commands usable there, for 30 seconds. |

In the topic every switch command is deleted and its answer is posted
silently and deletes itself after 15 seconds.

Hidden aliases keep working without appearing in any menu: `/pause`,
`/nap` and `/takeawalk` for `/takeanap`; `/resume` and `/gmvietnam` for
`/wakeup`; `/quiet` and `/shh` for `/shutup`; `/loud` and `/megaphone` for
`/speak`; `/cases` for `/whatsup`; `/settings` for `/vibecheck`; `/halp` for
`/help`.

- In the team topic, a switch or `/case` from anyone but a manager is
  deleted without an answer. Every command outside the topic is ignored.
- When the old card message cannot be deleted after `/case` (no "Delete
  messages" right, or older than 48 hours), it stays, and its buttons
  answer "This card was posted again. Use the newest card." without
  acting.
- The open-cases board is one pinned bot message in the topic: "📋 Open
  cases (N)", a line per open team case, and "Updated <date, time>". The
  bot edits that same message when a team case is released, changes status
  or closes, and posts a new one only when it was deleted. Its chat and
  message id are stored in `bot_settings`. To move it, delete the board
  message; the next change or `/whatsup` posts and pins a new one.
- While the team chat naps, team cards already posted and the board are not
  edited: a manager acting on a card gets "Saved. The card will update
  shortly.", and the card and board show the change after `/wakeup`.
- The settings are stored per chat in the `bot_settings` table and survive
  a restart, as do the held items (pending rows). The order of held items
  is kept in memory: after a restart during a nap they post by submission
  date.
- Implemented, Declined, Reply and Note on a team card post a prompt in the
  topic as a reply to the card, with a text mention of the manager who
  pressed the button and a selective force reply, and answer the button with
  "Reply to the bot’s message in the topic.". Only that manager's reply
  counts; text from anyone else replying to the prompt is deleted. The
  prompt and the answer are deleted once the card shows the change, so
  the bot needs the "Delete messages" right to keep the topic clean. These
  actions work for a manager who never started the bot. Seen and In
  progress only edit the card.
- A manager's direct reply to a card in the topic gets the hint "Use the
  buttons under the case to reply or add a note" in the private chat. The
  bot ignores every other message in the team chat.
- On any update from another group or channel (being added, a command, a
  button press on an old card, a message), the bot leaves at once without
  handling it, and logs only `left_unknown_chat`. When it was just added to
  such a group (not a channel), it first says "Hello, you're not authorized
  to add this bot to this group. Bye!", silently. Groups in `standbyChats`
  are ignored without leaving.
- Log events: `board_update_failed` (retried by the hourly batch),
  `board_pin_failed`, `manager_dm_failed`, `team_message_failed`.

`PERSON` and `COMPLIANCE` cases never reach this chat. They go to the
confidential group (below), or by private message to the reviewers in
`sensitiveReviewers` without one; "UzSU Global only" cases go by private
message to the reviewers in `globalReviewers`.

### Confidential group and topic

Confidential cases (`PERSON` and `COMPLIANCE`, "Confidential team") go to one
card in a forum topic of a private group that holds only the sensitive
reviewers and the bot. Without this group (`sensitive` left out of
`config/routing.json`) they go by private message to each sensitive
reviewer, as before.

1. Create a private group with only the Secretary-General, the Deputy
   Secretary-General and the UzSU Global Chairperson (the ids in
   `sensitiveReviewers`). Enable Topics and create a topic, for example
   "Confidential cases". Revoke invite links and keep "Add members" with the
   admins, so nobody else joins.
2. Put the group's chat id into `sensitive.chatId` and the topic id into
   `sensitive.topicId` (see "Finding chat and topic ids") and restart the
   bot before adding it, as for the team chat: a running bot leaves any
   group that is not configured. The group must not be the team chat and
   must not be in `standbyChats`; the bot refuses to start otherwise.
3. Add the bot and promote it to admin with the "Pin messages" and "Delete
   messages" rights (the board, and cleaning up prompts and commands).
4. Run `npm run smoke`: `confidential group members` must pass.

The group works like the team topic for confidential cases, with
`sensitiveReviewers` in place of `managers`: cards and their buttons,
text-action prompts under the card, `/case`, the switches (kept for this
chat), `/whatsup` and its own pinned board, and `/help`. Nothing of a
confidential case is ever posted in the team chat, and nothing of a team or
global case in the confidential group.

Membership guard. Before the bot posts or edits anything about a
confidential case in the group, it checks that the group holds exactly the
configured sensitive reviewers plus the bot (`getChatMemberCount` equals the
number of sensitive reviewers plus one, and each reviewer is a member,
administrator or creator). A passing result is reused for at most 5 seconds and is dropped at once on a `chat_member` or `my_chat_member` update for the group. When
the check fails or Telegram refuses it:

- the bot posts nothing in the group and edits nothing there;
- each confidential case that needs delivery goes by private message to
  every sensitive reviewer instead, with the usual pending and retry rules
  (each reviewer must have started the bot);
- each sensitive reviewer gets one private warning per failure episode:
  "The confidential group has members other than the three reviewers;
  confidential cases go by private message until this is fixed.";
- the log shows `sensitive_group_guard_failed` with `members`, `expected`
  and `missingReviewers` counts (or an error name and code), never ids.

To fix it, remove the extra member (or add the missing reviewer) in
Telegram. Within a minute the next delivery, or the hourly batch, finds the
group in order (`sensitive_group_guard_recovered`), posts the cards,
notices, edits and board that waited, and the warning is sent again only if
the group fails again. Cases sent privately meanwhile keep their private
copies as well. When `sensitiveReviewers` changes, change the group's
members in the same step, or the guard fails until they match.

### Commands and profile texts

Nothing is set by hand in BotFather. At every start the bot reads these
command menus and writes each one only when it differs from `src/copy/commands.ts`:

- every private chat: /new, /status, /mycases, /privacy, /myid, /cancel;
- each manager's private chat, one menu per id in `managers`: /whatsup,
  /takeanap, /wakeup, /shutup, /speak, /vibecheck, /case, /help, then the
  member commands;
- each sensitive or global reviewer's private chat who is not a manager,
  one menu per id: /takeanap, /wakeup, /shutup, /speak, /vibecheck, /case,
  then the member commands;
- the team chat, for everyone: /whatsup, /help;
- the team chat, for its admins: /whatsup, /takeanap, /wakeup, /shutup,
  /speak, /vibecheck, /case, /help;
- the confidential group, when configured: the same two menus as the team
  chat.

The same holds for its short description and description. A menu only
shows commands; only ids in the routing lists get an answer. Telegram may
refuse a manager's or reviewer's menu until that person has pressed Start;
a restart after they do sets it. A menu of an id removed from the routing
lists stays until it is cleared by hand (its commands no longer answer). A failure is logged by name and
code, never with an id (`commands_sync_failed`, `group_commands_sync_failed`,
`admin_commands_sync_failed`, `confidential_group_commands_sync_failed`,
`confidential_admin_commands_sync_failed`, `manager_commands_sync_failed`,
`reviewer_commands_sync_failed`,
`short_description_sync_failed`, `description_sync_failed`), and the bot
starts anyway.

### Handover to another bot

`HANDOVER_BOT` in `.env` holds the username, without @, of the bot that
feedback moved to. A restart with it set turns this bot into a signpost.

- Every private message gets one answer with an "Open Rais" button that
  opens `https://t.me/<HANDOVER_BOT>?start=feedback`. The message is not
  stored or logged. The old reply keyboard stays, and its buttons lead to the
  same answer.
- A press on an old card gets the toast "This case is in Rais now.". A press in
  the member's own flow, "Send" on a draft for example, gets "Nothing was sent
  or changed here. Feedback has moved to Rais.". The message loses its buttons.
  Groups get no other answer.
- At each start the bot takes the buttons off every stored card, changes each
  board to "Feedback is in Rais now.", unpins it, and leaves only /start in the
  command menus. It sends no message, so a restart repeats nothing visible. A
  message that is gone or refused is skipped and logged by name and code
  (events `handover_..._failed`). The membership check of the confidential group
  is off, since no case is written there any more and the other bot is in it.
- No card, push or hourly retry goes out. The daily deletion 12 months after
  closing keeps running.

The `command menu` and `confidential group members` lines of `npm run smoke` compare with the old menus and
fail while `HANDOVER_BOT` is set. So do its lines on the two descriptions of
the bot, which point to Rais as well.

To go back, first take the other bot out of the confidential group, or the
membership check fails there and its cards go to the reviewers privately. Then
remove the line and restart. The menus and descriptions return at the start and the
board text with the next hourly job; `/whatsup` pins the board again. A card
gets its buttons back with its next change or with `/case UZ-XXXX`. Cards and
pushes that were still waiting at the handover go out then.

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
failed. Pushes to named submitters are the one deliberate wait: a case's
status changes and public replies go out together once it has had no new
one for 60 seconds. At startup, and in the batch, every case whose pushes
are due is sent, so a restart loses none. Retention runs as a separate daily job. At startup the bot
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

Forced-reply prompts are the exception. A prompt for a team card is posted
in the team topic; a prompt for a confidential card goes to the reviewer's
private chat with the bot, and a reviewer who never started the bot gets an
alert on the button. Once a reviewer's answer is saved and the card shows
it, the bot deletes its prompt and the answer and confirms with a short
silent note in the same chat, deleted after 10 seconds; a prompt left
unanswered for 24 hours is deleted on the next one-minute purge. The same
reply or note sent again by the same reviewer within 2 minutes is dropped
with the note "Already saved." Short hints ("Please reply
with text.", "Use the buttons under the case to reply or add a note.") and
command answers are deleted after 30 seconds (`/whatsup` after 2 minutes).
In a private chat the bot may always do this; in the team topic, where
managers' command messages, the 15-second and 30-second fallback notes,
and the prompts and answers of text actions are deleted, it needs the "Delete messages" admin right (see above). Without
it, or after the 48-hour window, the delete fails silently and the message
stays. Prompts are held in memory: after a restart the bot no longer
purges prompts it sent before unanswered, but an answer to one is still
saved (and the prompt then deleted) within its 24 hours.

Telegram's flood control (429 with a wait time) is waited out and the call
repeated, at most 3 times and for waits up to 30 seconds, so a long
`/wakeup` keeps its order. If Telegram still refuses a card edit (for
example a longer rate limit or a network error), the copy is marked and the
hourly batch edits it again (`card_edit_failed` in the log, `refreshes` in
the "batch retried" line). A 403 (the reviewer blocked the bot) is given up
on at once (`card_edit_gave_up`), like a deleted card message.
While the acting reviewer's own copy is behind, their prompt and answer stay
in the chat (the topic, for a team card) with the hint "Saved. The card will
update shortly." sent to their private chat, and are deleted once the batch
has updated that copy.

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
- With a confidential group, the group's members must match
  `sensitiveReviewers` exactly; change both together (see "Confidential
  group and topic").

Team chat or topic:

- Cases store a route key (`team`, `sensitive`, `global`), not a chat, so
  moving the team chat or topic moves the open idea and feedback cases too.
- Cards in the previous topic stop accepting actions, and the bot sends
  nothing more there. In a previous chat, the first update the bot receives
  from it (a button press, a command) makes it leave that chat. The next time something happens on a case, the
  bot posts a fresh card in the new topic and sends the update there.
- Managers can call up any team case at once with `/case UZ-XXXX` in the
  new topic; the card is posted there.
- The open-cases board is stored with its chat: after a move the next
  change posts and pins a new board in the new topic.
- Put the new chat id into the config and restart before adding the bot to
  the new group; a running bot leaves any group that is not the configured
  team chat, and leaves the old group on the next update it gets from
  there. To keep the bot in the old group (for example while another team
  chat is tried), list its id in `standbyChats` in `config/routing.json`:
  the bot then ignores every update from that group without leaving it.

Departments and regions are labels on the case. Adding or renaming one
changes what members can choose; a removed department's open cases keep
working and show the stored key on their card. Members see the names and
descriptions from `memberDepartments` in `src/copy/common.ts`, keyed by the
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

`tests/bot/journeys.test.ts` holds the end-to-end journeys: a named idea from
submission to closing, an anonymous idea, confidential and global cases, nap
and wake up in the topic, silent mode in the topic and in a private chat, a
reviewer napping in their private chat, and (database run only) a restart
on the same database, with and without a private-chat nap. Each journey feeds updates into the real app on the stubbed
Telegram API and asserts every message, button, card edit and board edit
along the way. `tests/bot/confidential-group.test.ts` covers the
confidential group: routing, actions, prompts, `/case`, switches, the board,
the membership guard and the member copy. `tests/unit/smoke.test.ts` covers
the checks behind `npm run smoke`.

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and pull
request: `npm ci`, lint, typecheck, build, `npm test`, then `npm run test:db`
against a `postgres:14` service container. It uses no secrets and deploys
nothing.
