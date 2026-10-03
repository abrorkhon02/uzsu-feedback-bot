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
| `IDEA` | Problem, then proposed solution (two prompts) | Chosen department |
| `FEEDBACK` | Positive or negative, then the message | Chosen department |
| `PERSON` | Feedback or a conflict involving someone. Framed as describing a situation, not reporting a person | Sensitive group |
| `COMPLIANCE` | Money, data protection, safety, conflicts of interest, statute or election rules, misuse of the UzSU name | Sensitive group |

`PERSON` and `COMPLIANCE` also offer "Send to UzSU Global instead", routed to
the global chat, for cases that involve the sensitive group itself.

Membership, decided 2026-10-03:

- Sensitive group: the UzSU Germany Secretary-General and the UzSU Global
  Chairperson.
- Global chat: the UzSU Global Chairperson only.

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

Departments, regions, and each route's Telegram chat id and optional forum
topic id live in `config/routing.json`, validated at boot. Changing them is a
config edit and a restart.

## Member flow

1. `/start` explains the bot in two lines and offers "New case", "Check a case"
   and "Privacy".
2. New case: type, then department (and region for Operations), then
   anonymous or named. The anonymous choice shows the anonymity notice.
3. Message text (two prompts for `IDEA`), a preview, then Send or Cancel.
4. On send the member receives:
   - a public case reference, for example `UZ-7KQ2`, which reviewers also see;
   - a private access key, for example `K7QF-2M9X-H4TR-8WPD`, shown once and
     known only to the submitter.
5. `/status <key>` shows the case, its status and every public reply. The
   member can add detail or withdraw the case from there.
6. Text only in v1. Photos, files, voice and stickers are refused with a short
   explanation, because they can carry identifying metadata.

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

- Each route is a private Telegram group (a forum topic per department is
  supported). The bot is an admin there.
- A case card is posted per case with buttons: Seen, In progress,
  Implemented, Declined, Reply, Note. Text-requiring actions ask for the text
  with a forced reply in the group. The card is edited to show the current
  status.
- Authorization: membership of the route's chat. A button press counts only
  when it comes from the chat the card belongs to and the presser is a current
  member of it (checked with `getChatMember`). Group admins control who
  reviews.
- `/case <reference>` in a reviewer chat reposts the card for a case routed to
  that chat.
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
- Before deleting a case, the job makes a best-effort attempt to delete the
  case's current card in the reviewer chat. Telegram lets a bot delete a
  message only within 48 hours of sending it, even as an admin, so for a
  year-old card the attempt normally fails.
- Cards and every other copy in the reviewer groups (forced-reply prompts,
  notices and the reviewers' own messages) are cleared by the group admins,
  by hand or with the group's auto-delete timer. `/privacy` says so.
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
