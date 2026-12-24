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
| `IDEA` | The problem noticed, then how to fix it (two prompts) | Team topic, with the chosen department on the card |
| `FEEDBACK` | Mostly positive or negative, then what happened | Team topic, with the chosen department (and region) on the card |
| `PERSON` ("Working with someone") | A conflict or concern involving a specific person, described as facts about the situation | Sensitive reviewers, in the confidential group's topic (or each by private message) |
| `COMPLIANCE` | Money, data protection, safety, unfair advantages, rules or elections | Sensitive reviewers, in the confidential group's topic (or each by private message) |

The type step describes each type in one line and states who reads ideas and
feedback and who reads confidential cases.

`PERSON` and `COMPLIANCE` offer "Confidential team" or "UzSU Global only", the latter routed
only to the global reviewers by private message, for cases that involve the
Secretary-General or the Deputy Secretary-General.

## Routing and who sees what

Three routes, stored on each case as its route key:

| Route key | Types | Where the card goes | Who may act |
|---|---|---|---|
| `team` | `IDEA`, `FEEDBACK` | One card in the leadership team chat, in its "Internal Feedback" forum topic | `managers` |
| `sensitive` | `PERSON`, `COMPLIANCE` | One card in the confidential group's forum topic (`routing.sensitive`); without that group, or while it fails its membership check, one card in the private chat of each `sensitiveReviewers` member (see "The confidential group") | `sensitiveReviewers` |
| `global` | `PERSON`, `COMPLIANCE` ("UzSU Global only") | One card in the private chat of each `globalReviewers` member | `globalReviewers` |

Membership, as set by the routing redesign:

- `sensitiveReviewers`: the UzSU Germany Secretary-General, the Deputy
  Secretary-General and the UzSU Global Chairperson.
- `globalReviewers`: the UzSU Global Chairperson only.
- `managers`: the UzSU Germany leadership team members who review ideas and
  feedback.

Nothing of a `sensitive` or `global` case reaches the team chat: no card, no
notice, no reference. Nothing of a `team` or `global` case reaches the
confidential group. The database enforces the copies: a case's copies must
match its route (`TEAM_CARD` for a team case; `SENSITIVE_CARD`, the card in
the confidential group, and `DM_CARD` for a sensitive case; `DM_CARD` only
for a global case), a case's type and route can never change after it is
created, and a `PERSON` or `COMPLIANCE` case can never hold a team-chat
copy. The department and region of an idea or feedback case are case
fields shown on its card; they do not select a chat.

What the member is told, in the type step, the reviewer choice, the preview
("Seen by") and `/privacy`:

- ideas and feedback: seen by the UzSU Executives & Leadership Team;
- `PERSON` and `COMPLIANCE`, with a confidential group configured: seen only
  by "a private group of the Secretary-General, the Deputy Secretary-General
  and the UzSU Global Chairperson", by private message if that group is not
  available; without one: seen only by the Secretary-General, the Deputy
  Secretary-General and the UzSU Global Chairperson, each by private message;
- "UzSU Global only": seen only by the UzSU Global Chairperson (with a
  confidential group configured the copy adds "by private message").

## The confidential group

`routing.sensitive` (`{ chatId, topicId }`, the same shape as `team`) names a
forum topic of a private group that holds the sensitive reviewers and the
bot only. It is optional: without it, confidential cases go by private
message as described under "Reviewer flow". It must not be the team chat
and must not be listed in `standbyChats`; the config validation refuses
both.

With it, a `sensitive` case gets one card in that topic instead of one card
per reviewer. The card, its buttons, the text-action prompts (Implemented,
Declined, Reply, Note: a prompt under the card addressed to the presser,
answered by the presser only, cleaned up after the answer, with the short
confirmation, and recovered after a restart), `/case` (repost with deletion
of the old card, the bare `/case` prompt, the uniform "no case" reply), the
switches (`/takeanap`, `/wakeup`, `/shutup`, `/speak`, `/vibecheck`, kept for
this chat) and a pinned board work there exactly as in the team topic, with
`sensitiveReviewers` in place of `managers`. The team chat never sees
anything of a confidential case, and the confidential group never sees a
team or global case: a reference to a team case there, or to a confidential
case in the team topic, gets the uniform "no case" reply. "UzSU Global only"
cases always go by private message to `globalReviewers`.

Membership guard. Before the bot posts or edits anything about a
confidential case in the group (a card, a repost, a notice, a card edit, a
prompt, the board), it checks that the group holds exactly the configured
`sensitiveReviewers` plus the bot: `getChatMemberCount` must equal the number
of sensitive reviewers plus one, and `getChatMember` must find each reviewer
as member, administrator or creator. Since the bot is a member itself, an
equal count with every reviewer present leaves room for nobody else. A
passing result is reused for at most 5 seconds and is dropped at once on a
`chat_member` or `my_chat_member` update for the group, so each delivery
re-checks within seconds. When the check fails, or Telegram refuses one of the reads:

- nothing is posted or edited in the group (the copy there keeps what it
  owes as pending, and every other call that would post there is refused
  before it reaches Telegram, logged as `SensitiveGroupBlockedError`);
- the case is delivered by private message to each sensitive reviewer, on
  the private-message path with its pending and retry rules: a private copy
  is added for every sensitive reviewer, and from then on the case keeps its
  private copies besides the group copy, and every action updates both;
- each sensitive reviewer is warned once per failure episode by private
  message: "The confidential group has members other than the three
  reviewers; confidential cases go by private message until this is
  fixed."; the episode ends with the next check that passes
  (`sensitive_group_guard_recovered` in the log), and a later failure warns
  again. The episode is kept in memory: after a restart the first failure
  warns again;
- the failure is logged as `sensitive_group_guard_failed` with counts only
  (`members`, `expected`, `missingReviewers`), or by error name and code,
  never with ids or names;
- a text action pressed on the group card answers with an alert ("The
  confidential group has other members right now. The case was sent to
  your private chat with the bot.") and the case goes to each reviewer
  privately; `/case` in the group sends it privately too, and posts nothing.

Once the group passes again, the hourly batch posts the group cards,
notices and edits that waited, and the board. A case that never reached the
group (its card waited while the check failed) is posted there then, and
also keeps its private copies.

## Departments

Taken from the UzSU Germany structure page (last updated 2026-06-30). Each
department is reviewed by its executive; names stay out of the repo.

| Key | Card label (config) | Member name (copy) | Reviewer role | Sub-choice |
|---|---|---|---|---|
| `OPERATIONS` | Operations and Events | Events and regions | Operations Executive | Region: Bayern, Hamburg-SH, Hessen, Berlin, Other |
| `INFOCOM` | InfoCom (content and social media) | Content and social media | InfoCom Executive | none |
| `FINANCE` | Finance and Cooperation | Finance and partners | Finance and Cooperation Executive | none |
| `IT` | IT (website, apps, Verify) | IT and apps | IT Executive | none |
| `GENERAL` | Office and leadership | Leadership and general | Secretary-General | none |

Members see each department by its member name with an emoji and a one-line
description of what belongs there (`memberDepartments` in `src/copy/common.ts`,
keyed by the department key), in the department step, the preview and
`/status`. Reviewer cards show the config label. A department without a
member entry is shown to members by its config label.

Departments and regions, the team chat id and its forum topic id (both
required: managers act only from that topic), the optional confidential
group (`sensitive`: chat id and topic id), and the three reviewer lists (Telegram user ids) live in `config/routing.json`, validated
at boot. Each list must be non-empty; one person may sit on several lists
(the Chairperson is on both `sensitiveReviewers` and `globalReviewers`).
Changing any of it is a config edit and a restart.

## Member flow

1. `/start` sends one message: a two-line introduction and the type buttons
   (Idea, Feedback, Working with someone, Compliance concern). A persistent
   menu under the chat ("New case" and "Check a case" on the first row, "My
   cases" and "Privacy" on the second) comes with
   the bot's next message that has no inline buttons, for example the
   silent "Use the menu below for a new case or to check one." that follows
   the confirmation; a message carries only one keyboard. The private chat's
   command menu lists /new, /status, /mycases, /privacy, /myid and /cancel, so the
   member never needs /start again. Builder buttons carry a token of their
   flow, so a delayed button from an earlier draft never acts on a later
   one, even when the later draft reuses the same message.
2. New case: type, then department (and region for Operations) for ideas
   and feedback, or the reviewer choice for `PERSON` and `COMPLIANCE`; then
   anonymous or named. The department step for ideas and feedback says that
   the UzSU Germany leadership team sees the case and points cases about a
   specific person to "Working with someone". The anonymous choice shows the
   anonymity notice.
3. Message text (two prompts for `IDEA`), a preview that states who will see
   the case, then Send.
4. The builder is one message, edited in place for each choice. Each step
   shows "Step N of M" and, after the first, Back and Cancel. A typed answer
   moves the builder to a new message below it, and the old one loses its
   buttons. When the flow ends (Send, Cancel, /cancel) no buttons are left.
5. On send the member receives:
   - a public case reference, for example `UZ-7KQ2`, which reviewers also see;
   - a private access key, for example `K7QF-2M9X-H4TR-8WPD`, shown once and
     known only to the submitter. It is shown as tap-to-copy code, and the
     confirmation (named and anonymous) carries one button, "📋 Copy key",
     that copies the key. The key is never logged and is stored only as a
     hash.
6. `/status <key>`, "Check a case", or a key pasted while no step expects
   text, shows the case: its status, its details, and its history with one
   entry per status change, added detail and the withdrawal ("5 Oct: 🛠 In
   progress"; a result or reason follows the status line after a blank
   line, as "Result:" or "Reason:" on its own line and the text in a
   blockquote). Public replies follow in their own section, "💬 Replies
   from the UzSU Germany team" in bold, each reply as one blockquote holding
   the text and, on its last line, the date in italics, with a blank line
   between replies.
   Reviewer text is always escaped. A view longer than one message is split
   between entries only, so a quoted text is never cut across two messages.
   After a wrong key the bot keeps waiting for a key. An open case offers
   Add detail and Withdraw; every view offers "Check another case" and
   "Main menu". "Check another case" opens the My cases list (6a), never
   anything tied to the case just viewed; the "Check a case" menu button
   stays the key entry. After Add detail or Withdraw the updated view is
   shown again.
6a. `/mycases` or "📂 My cases" lists the sender's own NAMED cases, newest
   first, one button per case ("👀 UZ-XXXX · Idea · Seen"), 10 per page
   with "◀ Prev" and "Next ▶" that edit the list in place. The cases are
   matched by the Telegram user id stored with named cases (the
   `submitters` row); anonymous cases have no such row, so they never
   appear and nothing new is stored about anyone. A member without named
   cases gets "You have no cases sent with your name. Anonymous cases are
   never listed here: check them with their access key.". The list and the
   empty state end with a "🔑 Use an access key" row that starts the key
   entry. Tapping a case opens the same status view as `/status <key>`, without
   the key. The button carries the case id only; every tap checks that the
   case is named and that its submitter is the presser, and any other case
   (someone else's, an anonymous one, or one that no longer exists) gets the
   toast "Case not found" and nothing else.
7. An old button never leaves the member stuck. A button whose step is over
   answers "That step expired, starting fresh", loses its buttons, and the
   bot shows the current step again, or the menu when nothing is in
   progress (also after a restart, which clears drafts). A type button always
   starts a new draft. A status button whose view expired asks for the key
   again.
8. Text only in v1. Photos, files, voice and stickers are refused with a short
   explanation, because they can carry identifying metadata.
9. `/myid`, in a private chat only, replies with the sender's own Telegram
   id, so a future reviewer can give it to the bot administrator. The id is
   neither stored nor logged.

All messages use Telegram's HTML parse mode. Every member and reviewer text
is escaped before it is sent; references and keys are shown in code style,
field labels in bold, and dates as "5 Oct 2026".

The member flow is English only. All member-facing copy lives in one module so
translation later is a copy change.

## Case links

Every case reference the bot writes is a link, chosen by where the message
goes (`caseRef` in `src/text.ts`, the one place this is decided):

- in a private chat (the confirmation, pushes, the status view, `/whatsup`
  in a manager's private chat, reviewers' private-chat prompts, relays and
  notices, and the read-only view a manager or a sensitive reviewer gets
  from `/case`): a link
  to `https://t.me/<bot username>?start=case_<REF>`, with the bot's own
  username from its getMe answer (read at startup before anything is
  sent);
- in a group the bot works in, the team chat or the confidential group (the
  pinned board and its fallback list, prompts and saved notes in the topic,
  and notices under a card there): a link to the case's live card message
  in that same group,
  `https://t.me/c/<chat id without -100>/<topic id>/<message id>`, so a tap
  stays in the group. A link is made only to a card in the chat the message
  goes to, never into another group. A case without a live card message
  there (held by a nap or pending delivery) is plain text; a confidential
  case is never named in the team chat at all, and a team case never in the
  confidential group. The board looks the card messages up in one query;
- on a card itself: plain text.

Telegram cannot combine code and a link, so the reference is plain link
text; the access key stays in code with its copy button. Link previews are
off for every message and edit unless a call sets them. Length limits count
the visible text, so the links do not shorten the cards, the board or the
views.

`/start case_<REF>` in a private chat:

- from a reviewer (a manager, a sensitive or a global reviewer): the same
  as `/case <REF>` in that private chat. This wins when the reviewer is
  also the named submitter of the case;
- from anyone else: their own named case (named, and submitted by this
  Telegram user) opens its status view, without the key. Anything else (an
  anonymous case, someone else's, an unknown or malformed reference) opens
  the key prompt, exactly as "Check a case" does, with no hint whether the
  case exists.

`/start` without a payload, or with any other payload, starts a new case as
before.

## Case lifecycle

`RECEIVED` -> `SEEN` -> `IN_PROGRESS` -> `IMPLEMENTED` | `DECLINED`, plus
`WITHDRAWN` by the submitter from any open status.

Wherever the bot shows a status (pushes, the member's status view and
history, the card's Status and Last action lines, the board, `/whatsup` and
toasts), an emoji precedes its label: 📥 Received, 👀 Seen, 🛠 In progress,
✅ Implemented, ❌ Declined, ↩️ Withdrawn. The emojis are defined once, next
to the labels (`statusEmoji` and `statusText` in `src/copy/common.ts`).

- Reviewers may move a case forward and may skip steps (for example
  `RECEIVED` -> `DECLINED`), but never move it back. Closed statuses are
  final.
- `IMPLEMENTED` requires a result text; `DECLINED` requires a reason. Both
  texts are public: the submitter sees them in `/status`, and a named
  submitter also receives them as a push.
- A withdrawal, named or anonymous, applies at once, in one transaction
  that changes the status only if it is still the one the bot read. If a
  reviewer closed the case first, the withdrawal is refused and the
  submitter is told the case is closed.
- Reviewers can post a public reply (the submitter sees it) or an internal
  note (the submitter never sees it) at any status.
- Every status change and public reply is pushed to a named submitter's chat,
  combined per case: the push goes out once the case has had no new status
  change or public reply for 60 seconds (each new one starts the 60 seconds
  again), as one message with every pending update of the case in order.
  A single update keeps its own wording ("Update on your case UZ-XXXX: the
  status is now 👀 Seen." or "Reply on your case UZ-XXXX:" with the reply
  in a blockquote). Two or more read "Updates on your case UZ-XXXX:", then
  one block per update ("• Status: 🛠 In progress"; "• Status: ✅
  Implemented", a blank line, then "Result:" on its own line and the text
  in a blockquote; "• Reply:" with the text in a blockquote), separated by
  blank lines, and the signature. A single closing push puts "Result:" or
  "Reason:" after a blank line, on its own line, and the text in a
  blockquote as well.
  A combined message longer than Telegram allows is split into several, in
  order, without leaving an update out. A pending status is left out only
  when a later status or the withdrawal already overtook it outside this
  message, so the member never receives an outdated status on its own.
  Notes, added details and withdrawals are never pushed.
- Pending pushes are stored on the events (`push_pending`), so a restart
  loses none: at startup, and in the hourly batch, every case whose newest
  pending update is at least 60 seconds old is pushed; the in-memory timer
  only makes it prompt. A refused send keeps its updates pending for the
  batch; a blocked bot (403) drops them.
  Anonymous submitters are never pushed to: they read updates with
  `/status <key>`, and the bot tells them so when the case is created.
- Public replies are signed "UzSU Germany team", never with a reviewer's name.

## Reviewer flow

- A card is posted per case. A `team` case has one card in the team topic.
  A `sensitive` case has one card in the confidential group's topic when
  one is configured (see "The confidential group"). A `global` case, and a
  `sensitive` case without a confidential group or while the group fails
  its membership check, has its own copy of the card in each reviewer's
  private chat with the bot.
- The card shows the reference and type, the department and region (or who
  a confidential case was sent to), the status, the submitter (or
  "Anonymous" with the date), the text, the closing result or reason, every
  public reply and every internal note each with the reviewer's name, and a
  last line "Last action: <action> by <name>" (for example "Last action:
  ✅ Implemented by Rita"). It stays within Telegram's
  4096-character limit by leaving out the oldest notes first ("(n earlier
  notes)"), then the oldest replies, then shortening the texts.
- The buttons offer only forward moves for the current status (Seen, In
  progress, Implemented, Declined), plus Reply and Note. A closed case keeps
  Reply and Note.
- Reviewer names are the first and last name, or the @username when the
  first name is shorter than two characters.
- Text-requiring actions ask for the text with a forced reply, where the
  card is:
  - a `team` card: the prompt is posted in the team topic as a silent reply
    to the card. It opens with a text mention of the manager who pressed
    the button and carries a selective force reply, so only that manager
    gets the reply box. The button answers with a short toast ("Reply to
    the bot’s message in the topic."). The answer counts only when it is
    sent in the team chat, in the topic, as a reply to that prompt, by the
    same manager and while still in `managers`. Text from anyone else
    replying to the prompt is deleted and ignored, without a message about
    it. Buttons on a card reposted with `/case` behave the same way. The
    manager does not need to have started the bot;
  - a card in the confidential group: the same as a team card, in that
    group's topic, for the sensitive reviewer who pressed the button;
  - a card in a reviewer's private chat (`sensitive` or `global`): the
    prompt goes to the reviewer's private chat with the bot, and nothing is
    posted in a group. A reviewer who never started the bot gets an alert
    on the button.
  Once the answer is saved and the card shows it, the bot deletes its prompt
  and the reviewer's answer and sends one short silent note in the same
  chat (the topic thread for a team prompt), deleted after 10 seconds:
  "Public reply saved on UZ-XXXX.", "Internal note saved on UZ-XXXX.",
  "Marked ✅ Implemented on UZ-XXXX." or "Marked ❌ Declined on UZ-XXXX.". After
  that only the card and the board remain in the topic. When Telegram
  refuses the card edit, the prompt and the answer stay with the note
  "Saved. The card will update shortly." instead. An answer that cannot be
  used (not text, too long, a case that was closed meanwhile) is deleted
  from the topic and the manager gets a short self-deleting note in their
  private chat, or in the topic when that chat is closed. A prompt left
  unanswered for 24 hours is deleted, and an answer to a prompt that
  expired, was answered already, or cannot be recognised is deleted from
  the topic too, with a short private note to the manager.
  Prompts are held in memory and survive a restart without storage: an
  answer that replies to a bot message not in memory has its prompt
  rebuilt from that message. The message must be from the bot, its text
  must be one of the bot's own prompt texts for that chat (built from the
  same copy, so a wording change cannot break it), and it names the case
  reference and the action. In the topic the presser is the user in the
  mention at the start of the prompt, as Telegram returns it (a
  `text_mention` entity, or a `text_link` to `tg://user?id=`); without it
  the prompt is not recovered. It expires 24 hours after the message date.
  The usual authorization then applies unchanged. A prompt message that
  was already answered is not recovered again while the bot runs.
- A public reply or internal note whose text equals the same reviewer's
  previous event of that kind on the same case, saved less than 2 minutes
  before, is not saved again and nothing is sent: the prompt and the answer
  are deleted and the note "Already saved." shows for 10 seconds where the
  answer was. The same text later, or from another reviewer, is saved.
- A text reply to the card itself from someone who may act on it gets the
  hint "Use the buttons under the case to reply or add a note", deleted after
  30 seconds; it changes nothing. Anyone else gets no answer.
- Every copy is edited to show the current status. When one reviewer acts on
  a private-chat card, the other reviewers' copies are edited too and each of
  them also receives a short reply under their copy naming who did what (a
  status change, a public reply with its text, or an internal note with its
  text), since an edit alone does not show them the change. The reply is silent.
- Authorization is by allowlist and by place, never by group membership:
  - a `team` card only from the team topic, by a user in `managers`;
  - a `sensitive` card in the confidential group only from its topic, by a
    user in `sensitiveReviewers`;
  - a `sensitive` card in a private chat only from the reviewer's own
    private chat with the bot, by a user in `sensitiveReviewers`;
  - a `global` card only from the reviewer's own private chat, by a user in
    `globalReviewers`.
  A press from anyone else, or from anywhere else, gets a short "not
  authorized" answer and changes nothing. A forced-reply answer counts only
  where the prompt was posted: for a team card in the topic, from the
  manager who pressed the button; for a confidential card in the reviewer's
  own private chat, from a reviewer still allowed to act on the case. In
  the team chat, card replies and actions from anyone but a
  manager in the topic are ignored without an answer, anonymous group
  admins included.
- `/case <reference>` is answered in the chat it is sent in:
  - in the team topic, by a manager, for a team case: the command is
    deleted and the card is posted again in the topic as a lasting
    message, with its buttons and followed by every detail the submitter
    added that reviewers have received so far. The new message is recorded
    on the copy, and then the previous card message is deleted, so the
    topic holds one card per case. Nothing else is posted. For any other
    reference (confidential, global, unknown, not yet released, or
    deleted by retention) a manager gets "No case with that reference is
    available here." in the topic, silent, deleted after 15 seconds: the
    same text for an unknown and a confidential reference, so it reveals
    nothing. A malformed reference gets the usage line the same way.
    Anyone else's command is deleted without an answer;
  - in a manager's private chat, for a team case: the card is shown there
    read-only, without buttons, as it reads now, followed by a link to
    the live card in the topic
    (`https://t.me/c/<chat id without -100>/<topic id>/<message id>`), or,
    when the card has no live message yet (held by a nap or waiting for a
    delivery retry), a note saying so. The card is shortened the same way
    as at Telegram's limit, so the card and the line after it fit in one
    message. Nothing is sent to the team chat and no copy is recorded. A repeated `/case` for the same case deletes
    the previous view while the bot still remembers it (memory only);
  - in the confidential group's topic, by a sensitive reviewer, for a
    confidential case: as in the team topic (the card posted again, the old
    card message deleted; any other reference gets the uniform reply);
  - in a sensitive or global reviewer's private chat, for a case of their
    route with a private copy for them: their copy is posted again there
    with its buttons and the details, and the previous card message of that
    copy is deleted; a confidential case that lives only in the confidential
    group is shown read-only, as a manager sees a team card, with a link to
    the live card in the group ("Open the live card in the confidential
    group");
  - any other request from a reviewer in a private chat gets one uniform
    answer that reveals nothing about the case; someone who reviews
    nothing gets the member flow's usual answer;
  - a bare `/case` (no reference, or only spaces: Telegram clients send a
    command the moment it is picked from the command menu) asks for the
    reference instead, and the answer runs `/case <answer>` exactly as if
    typed. In the team topic, from a manager, the command is deleted and a
    silent prompt is posted in the topic, not as a reply, opening with a
    text mention of the manager and carrying a selective force reply:
    "Rita, reply with the case reference, for example UZ-XXXX.". Only that
    manager's reply in the topic counts; anyone else's reply to it is
    deleted without an answer. In a reviewer's private chat the prompt is
    "Send the case reference, for example UZ-XXXX." with a force reply.
    A reference closes the prompt: the prompt and the answer are deleted,
    then `/case` runs, so a confidential or unknown reference gets the same
    generic reply in the topic as a typed one. Any other answer gets the
    usage line (in the topic, deleted after 15 seconds, and the answer is
    deleted) and the prompt stays answerable. The prompt expires after 24
    hours and is recovered after a restart like the text-action prompts; a
    reply to an expired or answered one gets "This prompt has expired.
    Send /case again." (in the topic: the reply is deleted and the note goes
    to the manager's private chat).
  Deleting the previous card message is best effort. When it fails (no
  "Delete messages" right, or past 48 hours) the old message stays, and its
  buttons answer "This card was posted again. Use the newest card." without
  acting: a button counts only on the card message recorded for the copy.
- Delivery is tracked per copy and per item. Each copy's card, and each
  notice owed to that copy (an added detail, the withdrawal, another
  reviewer's action), stays pending until Telegram accepts it, and the hourly
  batch retries whatever is still pending. A copy's notices go out in the
  order of the case history; a failed one holds back the later ones for that
  copy only. A copy delivered late, or reposted with `/case`, receives the
  details added before through the same path. Notice rows carry no
  timestamps.
- A card edit is tracked per copy too. Every change to a case (a reviewer
  action, an added detail, the withdrawal) first marks each delivered copy
  as behind, and each copy is cleared once Telegram accepts its edit. The
  hourly batch retries the copies still behind. While the acting reviewer's
  own copy is behind, their prompt and answer stay in the chat (the topic,
  for a team card) and they get "Saved. The card will update shortly." as a
  short note in their private chat; both are deleted once the batch
  updates that copy (held in memory, so a restart leaves them in place). A
  card message that no longer exists, or a chat the bot may no longer write
  to (403: the reviewer blocked the bot), is given up on and logged as
  `card_edit_gave_up`.
- Telegram's flood control (429 with a wait time) is waited out and the
  call repeated, at most 3 times and only for waits up to 30 seconds, so
  messages keep their order; anything longer counts as a failure for the
  hourly batch.
- A reviewer, managers included, must have started the bot (`/start`)
  before it can send them a private message. At startup the bot logs only the number of failing
  reviewer copies and notices and of reviewers concerned, never their ids.
- Every reviewer action is written to the case event log with the reviewer's
  Telegram id and display name, for accountability inside the team.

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
  precision only: the database holds no time of day for them, and the
  reviewer card and `/status` show the date only. Named cases are stored
  with full timestamps.
- Delivery is immediate for every case and every submitter action, named or
  anonymous (decided by the product owner; the earlier hourly delay for
  anonymous items was removed). Reviewers therefore see in Telegram when an
  anonymous message arrived, and every event takes its place in the case
  history when it is written. The hourly job only retries deliveries that
  failed; retention runs as its own daily job.
- Identifiers are random (UUID v4 primary keys, random references), never
  sequential, so ordering does not reveal timing.
- The private access key has at least 80 bits of entropy and is stored only as
  a SHA-256 hash.
- Rate limiting (5 new cases per member per day) runs in memory, keyed by an
  HMAC of the Telegram id with a key regenerated daily and never written to
  disk.
- The bot is open to any Telegram account, so totals per Berlin day apply
  across all accounts, in memory and without identity: 100 new cases, of which
  at most 20 on the confidential route, and 300 added details. Beyond a total,
  a submission is refused with "The bot has reached its limit of submissions for
  today. Please try again tomorrow." and reaches no reviewer.
- A case accepts at most 10 added details per Berlin calendar day, counted
  from the stored event dates, so no identity is involved. A detail over the
  cap is refused with "You can add up to 10 details to a case per day. Please
  try again tomorrow." and reaches no reviewer.
- Logs never include update payloads, user ids, chat ids, usernames or message
  text. Errors are logged by name and code only.
- The anonymity notice tells the member that the team receives the case at
  once, that writing style, small details, very small departments and the
  moment a message arrives can still identify them, and that operators with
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
  current copy of its card, in the team topic, in the confidential group and
  in reviewers' private chats. Telegram lets a bot delete a message only within 48 hours of sending
  it, so for a year-old card the attempt normally fails.
- Cards, notices and the reviewers' other messages in the team chat, in the
  confidential group and in reviewers' private chats are cleared by the
  group admins and by the reviewers, by hand or with Telegram's auto-delete
  timer. `/privacy` says
  so. Forced-reply prompts, the answers to them and short hints are deleted
  by the bot where it may (see Reviewer flow).
- `/privacy` shows the privacy notice: what is stored for named and anonymous
  cases, who reads which type, retention, and a contact for deletion requests.

## Managing the bot in the team chat

The team chat holds the leadership and executives only. The switches
(`/takeanap`, `/wakeup`, `/shutup`, `/speak`, `/vibecheck`) are kept per
chat and act on the chat they are sent in: the team topic is one chat, the
confidential group another, and each reviewer's private chat with the bot
is its own. Everything below about the team topic holds for the
confidential group's topic too, for confidential cases and with
`sensitiveReviewers` in place of `managers` (see "The confidential group"):
there `/takeanap` answers "Taking a nap. New cases in this topic wait until
/wakeup. Private-chat cases are not affected.", `/shutup` answers for "this
chat", `/vibecheck` counts the open confidential cases, and `/help` names
the reviewers. `/case` is
answered where it is sent too. The open cases list and every other answer
meant for one manager live in that manager's private chat with the bot, so
each manager opens the bot and presses Start once. The team topic keeps the
switches, `/whatsup`, `/case`, `/help` and one pinned board.

| Command | Hidden aliases | Team topic | Private chat |
|---|---|---|---|
| `/whatsup` | `/cases` | Anyone: refresh the pinned open-cases board | Managers: the open cases list |
| `/takeanap` | `/pause`, `/nap`, `/takeawalk` | Managers: hold new team cards and notices | Managers and reviewers: hold new copies and notices in this chat |
| `/wakeup` | `/resume`, `/gmvietnam` | Managers: post what the topic held | Managers and reviewers: post what this chat held |
| `/shutup` | `/quiet`, `/shh` | Managers: silent mode in the team chat | Managers and reviewers: silent mode in this chat |
| `/speak` | `/loud`, `/megaphone` | Managers: notifications back on | Managers and reviewers: notifications back on in this chat |
| `/vibecheck` | `/settings` | Managers: the team chat's settings | Managers and reviewers: this chat's settings (managers also see the team topic's) |
| `/case UZ-XXXX` | | Managers: post a team card again here, replacing the old one | Managers: a team card read-only with a link to the live card; reviewers: their confidential card again, replacing the old one |
| `/help` | `/halp` | Anyone: the commands usable there | Managers: the manager commands |

"Reviewers" here means the sensitive and global reviewers.

In the team topic (anywhere else in the team chat commands are ignored):

- `/whatsup`, from anyone in the topic: the command is deleted (with the
  "Delete messages" right), the board is brought up to date and pinned
  again; no new board is posted. A short silent message, "📋 The pinned
  board is updated. Tap here to see it.", follows as a reply to the board
  message, so tapping its quote jumps to the board, and deletes itself
  after 30 seconds. When the board cannot be pinned (no "Pin messages"
  right), the list is posted once and deletes itself after 2 minutes, and
  no pointer is sent.
- `/takeanap`, `/wakeup`, `/shutup`, `/speak` and `/vibecheck`, from
  managers only: the command is deleted, the switch applies to the whole
  team chat, and the answer is posted silently in the topic and deletes
  itself after 15 seconds. From anyone else (an anonymous admin included)
  the command is deleted without an answer.
- `/help`: the command is deleted and the commands usable there are posted,
  deleted after 30 seconds.
- `/case UZ-XXXX`, from managers only: the command is deleted and a team
  card is posted again in the topic, replacing the old card message; any
  other reference gets the uniform "no case" reply for 15 seconds (see
  Reviewer flow). A bare `/case` asks the manager for the reference with a
  forced-reply prompt in the topic (see Reviewer flow). From anyone else
  the command is deleted without an answer.
- Every other message is ignored, except a manager's direct reply to a
  card or to a prompt (see Reviewer flow).

In a manager's private chat every manager command works; in the private
chat of a sensitive or global reviewer who is not a manager, the switches
work. The answers stay there, silent and self-deleting (after 2 minutes
for `/whatsup`, after 30 seconds otherwise). Anyone else sending one of
these commands in a private chat gets the member flow's usual answer.

- `/takeanap` in the team topic: new team cards, and notices to team cards
  (added details, withdrawals, relays), are held as pending instead of
  posted. Members are not affected and still receive their key;
  confidential cases in private chats are not held by it. Edits of team
  cards and of the board wait too: a card already posted keeps its old
  text until `/wakeup`, and a manager acting on it meanwhile gets "Saved.
  The card will update shortly.". `/wakeup` in the topic posts what was
  held, in the order it was held, applies the waiting edits and then
  updates the board. It touches the team card only: copies in private
  chats are neither sent nor counted.
- `/takeanap` in a reviewer's private chat: that reviewer's new card copies
  of confidential and global cases, and notices to their copies (added
  details, withdrawals, relays of the other reviewers' actions), are held
  as pending in that chat. The other reviewers receive theirs at once, and
  the team chat is never involved: a held copy stays with its own chat and
  is never sent anywhere else. Edits of copies already delivered are not
  held, since they make no sound. `/wakeup` in that chat posts what it
  held, in the order it was held; a card delivered late carries every
  detail added before and shows the current status and last action.
  Other chats' copies, napping or failed, are neither sent nor counted.
- For either: `/wakeup` stops at the first failure, so a later case never
  overtakes an earlier one, and the hourly batch posts the rest in the
  same order; the hourly batch never posts anything a napping chat holds.
  Held items are pending rows in the database and the nap is stored in
  `bot_settings`, so both survive a restart. The hold order is kept in
  memory only; after a restart during a nap the held items post by
  submission date. Cards already posted may still be acted on, and `/case`
  still posts a card on request.
- Notifications. Every message the bot sends to reviewers is silent
  (`disable_notification`), in the team chat, the confidential group and
  reviewers' private chats alike: notices about added details and
  withdrawals, relays, `/case` re-posts, the board and its pointer,
  `/help`, `/vibecheck`, the switch confirmations, welcomes, group-guard
  warnings, prompts and hints. The one exception is the message that
  delivers a new case: the team card, the confidential group card and each
  reviewer DM card notify. A card released by `/wakeup` is such a delivery
  and notifies; notices released by `/wakeup` stay silent. Messages to
  members (confirmations, status updates, replies) notify, also when the
  member is a reviewer.
  The rule is applied where the message is sent. The delivery code marks
  only a new case's first card as announcing; the API layer makes a message
  to the team chat or the confidential group silent unless the call
  announces, and each reviewer-facing call to a private chat is marked
  silent at its call site, because a reviewer's private chat also receives
  member messages.
- `/shutup` in the team topic: an announcing card to the team chat is sent
  without a notification. In a reviewer's or manager's private chat: every
  bot message to that chat that would notify (announcing cards and member
  messages) is sent without a notification. Other chats are not affected.
  With `/speak` (the default) new case cards notify. Edits never notify.
- `/whatsup` lists the open team cases (received, seen, in progress), one
  line each: reference, type, department, status and age in days. It never
  shows a submitter or a confidential case. At most 30 lines, then
  "and N more".
- `/vibecheck` in the topic shows whether the team chat naps, whether it is
  silent, and the number of open team cases. In a private chat it shows
  "This chat" (napping, silent) and, for a manager, "Team topic" (napping,
  silent, open cases) below it; a reviewer who is not a manager sees only
  their own chat.
- `/help` lists the manager commands and what works in the team topic.

The open-cases board:

- One bot message in the team topic, posted and pinned silently, and one
  in the confidential group's topic for confidential cases (the same
  format, without the department column, since confidential cases have
  none; its totals count the closed confidential cases). It reads
  "📋 Open cases (N)", then one line per open team case whose card is in
  the topic (reference, type, department, status, age in days, author), at
  most 30 lines and then "and N more". The author is the submitter's
  display name (cut to 32 characters) for a named case, as on the team
  card, and "anonymous" otherwise; usernames and ids never appear. Each
  reference links to that case's card message in the topic (see "Case
  links").
- Then "Closed in the last 30 days": team cases (Implemented, Declined,
  Withdrawn) whose card is in the topic and whose close date (`closed_on`,
  a Berlin calendar date) is today or one of the 29 days before, newest
  close date first (then by reference), one line each (reference, type,
  department, status, author), at most 10 lines and then "+N more closed
  in the last 30 days", or "No cases closed in the last 30 days.".
- Then the totals of closed team cases kept in the database (the last 12 months), for
  example "Last 12 months: ✅ 12 implemented · ❌ 4 declined · ↩️ 2 withdrawn",
  and "Updated 5 Oct 2026, 18:04". Closed cases are deleted 12 months after
  closing (see "Retention and privacy"), so the totals cover what retention
  keeps.
- The board never lists a confidential case. Cases of the same day are
  ordered by reference, never by submission time, and an anonymous case's
  line shows no more about timing than its card. When the whole message
  would exceed Telegram's 4096 characters, the open list is cut further
  ("and N more").
- The bot edits this same message whenever a team case is released, changes
  status or closes; a change that leaves every line as it was (a note, a
  reply, an added detail) does not edit it. It never posts a second board
  while the stored one exists. The board's chat and message id are kept in
  `bot_settings`, so a restart keeps editing the same message. If the edit
  fails because the message is gone, a new board is posted and pinned; any
  other refused edit is retried by the hourly batch.
- The hourly batch also edits the stored board when its text changed since
  it was last shown (a case left the 30-day window, an age moved on). This
  is an edit of the same message, silent and without a pin; the batch never
  posts a board, also not when none is stored or the stored one is gone,
  and does nothing while the team chat naps.
- While the team chat naps, board updates are held like card edits,
  `/whatsup` in the topic included, and applied on `/wakeup` there. A nap
  in a private chat never holds the board.

Command menus, set at startup and written only when they differ:

- every private chat: /new, /status, /mycases, /privacy, /myid, /cancel;
- each manager's private chat (one menu per id in `managers`): /whatsup,
  /takeanap, /wakeup, /shutup, /speak, /vibecheck, /case, /help, then the
  member commands;
- each sensitive or global reviewer's private chat who is not a manager
  (one menu per id, once for an id in both lists): /takeanap, /wakeup,
  /shutup, /speak, /vibecheck, /case, then the member commands;
- the team chat: /whatsup and /help for everyone, and /whatsup, /takeanap,
  /wakeup, /shutup, /speak, /vibecheck, /case and /help for its admins;
- the confidential group, when configured: the same two menus as the team
  chat.

A menu only shows commands; who may use them is decided by the routing
lists. The hidden aliases keep working but appear in no menu. A failing menu
is logged by name and code, never with an id.

Other rules for managers:

- The per-chat switches and the boards are stored in the `bot_settings`
  table and survive a restart: `paused:<chat id>` and `quiet:<chat id>`
  per chat, `team_board` for the team topic's board and
  `board:<chat id>` for the confidential group's. Before the switches were kept per chat, the
  team chat's were stored as `team_paused` and `team_quiet`; those rows
  still apply to the team chat until its per-chat key is first written.
- Text actions on a team card (Implemented, Declined, Reply, Note) are
  asked for in the topic (see "Reviewer flow"): a silent prompt under the
  card, addressed to the manager who pressed the button by a text mention,
  with a selective force reply. The answer is accepted only in the topic,
  as a reply to that prompt, from the same manager while still in
  `managers`; the prompt and the answer are deleted once the card shows
  the change. Seen and In progress answer with a toast ("Status set to
  👀 Seen.") and edit the card;
  nothing is posted.
- A manager's text reply to a card in the topic gets the hint "Use the
  buttons under the case to reply or add a note" in their private chat (in
  the topic for 30 seconds if the private chat is not open).
- On any update from a group or channel other than the configured team chat
  and confidential group (being added, a command, a button press on an old
  card, a message), the bot leaves it at once without posting or handling
  the update, and logs only that it did, never the chat id. This covers an
  old team chat after a move. A group in `standbyChats` is ignored without
  leaving.

## Runtime

- Node 20 (matches the host), TypeScript, grammY, Prisma, PostgreSQL 14.
- Long polling, so no domain, nginx or inbound port.
- Two in-process jobs: an hourly job that only retries failed deliveries
  (cards, notices, submitter actions and pushes), and a daily retention job.
  A one-minute timer drops expired sessions and deletes expired reviewer
  prompts.
- At startup the bot sets its command menus (private chats, each manager's
  and each reviewer's private chat, the team chat and its admins, the
  confidential group and its admins), its
  short description and
  its description, each only when it differs from the current one.
- With `HANDOVER_BOT` set the bot is only a signpost to the bot that feedback
  moved to: no member or reviewer flow, no card, push or hourly retry. The
  daily retention job keeps running. It stays silent in a group it does not
  know and does not leave it, and the membership check of the confidential
  group is off. See [DEPLOY.md](DEPLOY.md), "Handover to
  another bot".
- Updates received: messages, button presses, and the bot's own membership
  changes (to leave unknown groups).
- The `bot_settings` table holds the per-chat pause and silent mode flags
  (the team chat, the confidential group, and the private chats of managers
  and reviewers; never a member's chat) and each board's chat and message
  id only: no member identities, no case data. While a chat naps, the hourly job leaves the
  items held for it alone; `/wakeup` there posts them.
- Host: the UzSU Hetzner server, under its own Linux user, its own PM2 process
  and its own database and role. It shares nothing with the Verify app.
- Secrets (`BOT_TOKEN`, `DATABASE_URL`) live only in the server `.env`.
- Daily `pg_dump` backup of the bot database.

## Not in v1

Web dashboard, attachments, languages other than English, push updates for
anonymous cases, statistics, UzRS integration.
