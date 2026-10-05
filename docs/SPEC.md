# UzSU Germany Feedback Bot: v1 specification

Status: approved for build on 2026-10-03. Owner: UzSU Global IT.

## Purpose

A Telegram bot through which UzSU Germany members send feedback, named or
anonymous, and a small ticket workflow through which the team answers it. It
ships ahead of UzRS; its case model is kept simple enough to migrate into UzRS
later.

## Submission types

| Type | Member prompt | Routed to |
|---|---|---|
| `IDEA` | Problem, then proposed solution (two prompts) | Team topic, with the chosen department on the card |
| `FEEDBACK` | Positive or negative, then the message | Team topic, with the chosen department (and region) on the card |
| `PERSON` | Feedback or a conflict involving someone. Framed as describing a situation, not reporting a person | Sensitive reviewers, each by private message |
| `COMPLIANCE` | Money, data protection, safety, conflicts of interest, statute or election rules, misuse of the UzSU name | Sensitive reviewers, each by private message |

`PERSON` and `COMPLIANCE` also offer "Send to UzSU Global instead", routed
only to the global reviewers by private message, for cases that involve the
Secretary-General or the Deputy Secretary-General.

## Routing and who sees what

Three routes, stored on each case as its route key:

| Route key | Types | Where the card goes | Who may act |
|---|---|---|---|
| `team` | `IDEA`, `FEEDBACK` | One card in the leadership team chat, in its "Internal Feedback" forum topic | `managers` |
| `sensitive` | `PERSON`, `COMPLIANCE` | One card in the private chat of each `sensitiveReviewers` member | `sensitiveReviewers` |
| `global` | `PERSON`, `COMPLIANCE` ("Send to UzSU Global instead") | One card in the private chat of each `globalReviewers` member | `globalReviewers` |

Membership, as set by the routing redesign:

- `sensitiveReviewers`: the UzSU Germany Secretary-General, the Deputy
  Secretary-General and the UzSU Global Chairperson.
- `globalReviewers`: the UzSU Global Chairperson only.
- `managers`: the UzSU Germany leadership team members who review ideas and
  feedback.

Nothing of a `sensitive` or `global` case reaches the team chat: no card, no
notice, no reference. The database enforces this: a case's copies must match
its route, a case's type and route can never change after it is created,
and a `PERSON` or `COMPLIANCE` case can never hold a team-chat copy. The
department and region of an idea or feedback case are case fields
shown on its card; they do not select a chat.

What the member is told, in the preview and in `/privacy`:

- ideas and feedback: seen by the UzSU Germany leadership team;
- `PERSON` and `COMPLIANCE`: seen only by the Secretary-General, the Deputy
  Secretary-General and the UzSU Global Chairperson;
- "Send to UzSU Global instead": seen only by the UzSU Global Chairperson.

## Departments

Taken from the UzSU Germany structure page (last updated 2026-06-30). Each
department is reviewed by its executive; names stay out of the repo.

| Key | Label | Reviewer role | Sub-choice |
|---|---|---|---|
| `OPERATIONS` | Operations and Events | Operations Executive | Region: Bayern, Hamburg-SH, Hessen, Berlin, Other |
| `INFOCOM` | InfoCom (content and social media) | InfoCom Executive | none |
| `FINANCE` | Finance and Cooperation | Finance and Cooperation Executive | none |
| `IT` | IT (website, apps, Verify) | IT Executive | none |
| `GENERAL` | Office and leadership | Secretary-General | none |

Departments and regions, the team chat id and its forum topic id (both
required: managers act only from that topic), and the three reviewer lists (Telegram user ids) live in `config/routing.json`, validated
at boot. Each list must be non-empty; one person may sit on several lists
(the Chairperson is on both `sensitiveReviewers` and `globalReviewers`).
Changing any of it is a config edit and a restart.

## Member flow

1. `/start` explains the bot in two lines and offers "New case", "Check a case"
   and "Privacy".
2. New case: type, then department (and region for Operations) for ideas
   and feedback, or the reviewer choice for `PERSON` and `COMPLIANCE`; then
   anonymous or named. The anonymous choice shows the anonymity notice.
3. Message text (two prompts for `IDEA`), a preview that states who will see
   the case, then Send or Cancel.
4. On send the member receives:
   - a public case reference, for example `UZ-7KQ2`, which reviewers also see;
   - a private access key, for example `K7QF-2M9X-H4TR-8WPD`, shown once and
     known only to the submitter.
5. `/status <key>` shows the case, its status and every public reply. The
   member can add detail or withdraw the case from there.
6. Text only in v1. Photos, files, voice and stickers are refused with a short
   explanation, because they can carry identifying metadata.
7. `/myid`, in a private chat only, replies with the sender's own Telegram
   id, so a future reviewer can give it to the bot administrator. The id is
   neither stored nor logged.

The member flow is English only. All member-facing copy lives in one module so
translation later is a copy change.

## Case lifecycle

`RECEIVED` -> `SEEN` -> `IN_PROGRESS` -> `IMPLEMENTED` | `DECLINED`, plus
`WITHDRAWN` by the submitter from any open status.

- Reviewers may move a case forward and may skip steps (for example
  `RECEIVED` -> `DECLINED`), but never move it back. Closed statuses are
  final.
- `IMPLEMENTED` requires a result text; `DECLINED` requires a reason. Both
  texts are public: the submitter sees them in `/status`, and a named
  submitter also receives them as a push.
- A named submitter's withdrawal applies at once. An anonymous submitter's
  withdrawal is recorded and applies at the next hourly batch, from whatever
  open status the case then has. If a reviewer closed the case first, the
  case keeps that status and the withdrawal is recorded as superseded; the
  submitter sees this in `/status`.
- Reviewers can post a public reply (the submitter sees it) or an internal
  note (the submitter never sees it) at any status.
- Every status change and public reply is pushed to a named submitter's chat.
  Anonymous submitters are never pushed to: they read updates with
  `/status <key>`, and the bot tells them so when the case is created.
- Public replies are signed "UzSU Germany team", never with a reviewer's name.

## Reviewer flow

- A card is posted per case with buttons: Seen, In progress, Implemented,
  Declined, Reply, Note. A `team` case has one card in the team topic. A
  `sensitive` or `global` case has its own copy of the card in each
  reviewer's private chat with the bot.
- Text-requiring actions ask for the text with a forced reply where the card
  lives: in the team topic addressed to the presser (selective), or in the
  reviewer's private chat.
- Every copy is edited to show the current status. When one reviewer acts on
  a private-chat card, the other reviewers' copies are edited too and each of
  them also receives a short reply under their copy naming who did what (a
  status change, a public reply with its text, or an internal note with its
  text), since an edit alone does not notify them.
- Authorization is by allowlist and by place, never by group membership:
  - a `team` card only from the team topic, by a user in `managers`;
  - a `sensitive` card only from the reviewer's own private chat with the
    bot, by a user in `sensitiveReviewers`;
  - a `global` card only from the reviewer's own private chat, by a user in
    `globalReviewers`.
  A press from anyone else, or from anywhere else, gets a short "not
  authorized" answer and changes nothing. The same rule applies to
  forced-reply answers and `/case`. Replies sent as an anonymous group admin
  are refused.
- `/case <reference>` reposts the card where the sender may act on it (the
  team topic, or the sender's private chat), followed by every detail the
  submitter added that reviewers have received so far. Anyone else gets one
  uniform answer that reveals nothing about the case.
- Delivery is tracked per copy and per item. Each copy's card, and each
  notice owed to that copy (an added detail, the withdrawal, another
  reviewer's action), stays pending until Telegram accepts it, and the hourly
  batch retries whatever is still pending. A copy's notices go out in the
  order of the case history; a failed one holds back the later ones for that
  copy only. A copy delivered late, or reposted with `/case`, receives the
  details added before through the same path. Notice rows carry no
  timestamps, and one for an anonymous detail exists only after its batch.
- A reviewer must have started the bot (`/start`) before it can send them a
  private message. At startup the bot logs only the number of failing
  reviewer copies and notices and of reviewers concerned, never their ids.
- Every reviewer action is written to the case event log with the reviewer's
  Telegram id, for accountability inside the team.

## Anonymity guarantees

Telegram delivers the sender's account to the bot with every update, so the
bot cannot be technically blind. The guarantee is that an anonymous case is
never stored or logged with anything that identifies its sender:

- No Telegram user id, chat id, username or name is persisted for an anonymous
  case, its events, or any submitter action on it. There is no table or column
  that could join them.
- Drafts live in in-memory session storage only. A restart mid-draft loses the
  draft.
- Anonymous cases and anonymous submitter actions are stored with date
  precision only and reach reviewers in an hourly batch, never immediately.
  An anonymous submitter action takes its place in the case history only at
  that batch, after every reviewer action recorded before it, so its
  position among timestamped reviewer actions does not reveal its time.
  Named cases are delivered immediately with full timestamps.
- Identifiers are random (UUID v4 primary keys, random references), never
  sequential, so ordering does not reveal timing.
- The private access key has at least 80 bits of entropy and is stored only as
  a SHA-256 hash.
- Rate limiting (5 new cases per member per day) runs in memory, keyed by an
  HMAC of the Telegram id with a key regenerated daily and never written to
  disk.
- Logs never include update payloads, user ids, chat ids, usernames or message
  text. Errors are logged by name and code only.
- The anonymity notice tells the member that writing style, small details and
  very small departments can still identify them, and that operators with
  server access are trusted not to change the code.

Accepted limit: an operator with root access could modify the code or inspect
database internals. Mitigation is process (reviewed commits only, deploy from
a tagged commit), not cryptography.

## Named cases

Store Telegram user id, chat id, username and display name, with the time of
submission. Reviewers see name, username and timestamp on the card.

## Retention and privacy

- Cases in `IMPLEMENTED`, `DECLINED` or `WITHDRAWN` are deleted 12 months after
  closing, with their events. A daily job enforces it.
- Before deleting a case, the job makes a best-effort attempt to delete every
  current copy of its card, in the team topic and in reviewers' private
  chats. Telegram lets a bot delete a message only within 48 hours of sending
  it, so for a year-old card the attempt normally fails.
- Cards and every other message in the team chat and in reviewers' private
  chats (forced-reply prompts, notices and the reviewers' own messages) are
  cleared by the team chat admins and by the reviewers, by hand or with
  Telegram's auto-delete timer. `/privacy` says so.
- `/privacy` shows the privacy notice: what is stored for named and anonymous
  cases, who reads which type, retention, and a contact for deletion requests.

## Runtime

- Node 20 (matches the host), TypeScript, grammY, Prisma, PostgreSQL 14.
- Long polling, so no domain, nginx or inbound port.
- Host: the UzSU Hetzner server, under its own Linux user, its own PM2 process
  and its own database and role. It shares nothing with the Verify app.
- Secrets (`BOT_TOKEN`, `DATABASE_URL`) live only in the server `.env`.
- Daily `pg_dump` backup of the bot database.

## Not in v1

Web dashboard, attachments, languages other than English, push updates for
anonymous cases, statistics, UzRS integration.
