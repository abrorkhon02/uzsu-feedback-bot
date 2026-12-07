# Security and code-quality audit: uzsu-feedback-bot

- Audited commit: `c515176025f06f2e09c90d488186172fc7047240` (origin/main, "Merge pull request #1 from abrorkhon02/docs/readme").
- Production branch: not stated in the repository. docs/DEPLOY.md:8 requires deployment "from a reviewed, tagged commit"; the default branch (`main`) was audited.
- Date: 2026-12-07. Scope: all of `src/`, `prisma/`, `scripts/`, `.github/`, `config/`, `docs/`, and the test suites as evidence.
- Method: full read of the application source under `src/` (7010 lines) and of the schema and migrations; secret scan of the current tree and all 68 commits; `npm audit` against the lockfile; `npm test` and `npm run test:db` executed locally on a throwaway PostgreSQL instance; no request to Telegram or any production host; the bot was not run.

## Summary

| Severity | Count |
|---|---|
| critical | 0 |
| high | 0 |
| medium | 2 |
| low | 8 |

The code is carefully built for its stated threat model. No committed secret and no injection path were found, and the authorization and anonymity rules hold up on a full read. The two medium findings concern abuse resistance (no eligibility gate) and the polling nature of the confidential-group guard.

## Secrets (location only)

- `.env` and `config/routing.json` are git-ignored (`.gitignore:4-7`). Neither exists in the tree or in any commit (checked with a bot-token pattern, API-key patterns and a filename scan over `git log --all`).
- `.env.example:6` holds an empty `BOT_TOKEN`; `.env.example:9` holds a placeholder database password (`CHANGE_ME`), not a real value.
- `config/routing.example.json` holds invented Telegram ids. No real id is committed.
- The bot token is read once from `process.env` (`src/main.ts:11`, `src/smoke.ts:274`), validated by shape (`src/config.ts:8-10`) and passed to grammY (`src/app.ts:89`). It is not logged: `src/main.ts:63-71` prints the error name only, and `src/smoke.ts:20-45` redacts token and database URL shapes from any printed error.
- Real secrets live on the server only: `.env` (mode 600, docs/DEPLOY.md:61) and `config/routing.json` (mode 600, docs/DEPLOY.md:79). Not verifiable from the repository.

## Entry points and who may call them

| Entry point | File:line | Caller |
|---|---|---|
| `/start`, `/start case_<ref>` | src/bot/member.ts:49 | any Telegram user, private chat |
| `/new`, menu "new case" | src/bot/member.ts:59-60 | any user, private chat |
| `/myid`, `/privacy`, `/cancel` | src/bot/member.ts:63-74 | any user |
| `/status [key]`, key typed in chat | src/bot/member.ts:76, 334 | any user holding a key (80 bits) |
| `/mycases` and `m:mine:*` buttons | src/bot/member.ts:82, 119-141 | owner of a named case only (`memberActions.ts:203-207`) |
| `m:*` builder buttons | src/bot/member.ts:85-290 | any user; bound to a per-flow token (`memberScreens.ts:108`) |
| member text input | src/bot/member.ts:292-341 | any user, private chat |
| non-text refusal | src/bot/member.ts:343 | any user |
| `r:<action>:<caseId>` buttons | src/bot/reviewer.ts:116 | `allowedActors(route)` in the right place (`reviewerAccess.ts:29-44`) |
| reviewer `/start case_`, `/case` (private) | src/bot/reviewer.ts:191-205 | `isStaff` only; others fall through to the member flow |
| forced-reply answers (group, private) | src/bot/reviewer.ts:351, 399 | the user who pressed the button, re-checked by `mayAnswer` |
| team commands (private) | src/bot/team.ts:226 | staff for switches, managers for the rest |
| group commands | src/bot/team.ts:239 | in the group's own topic; `/case` and switches need `isActor`; `/whatsup` and `/help` are open to any topic member (documented, docs/SPEC.md:595, 602) |
| join and leave handling | src/bot/team.ts:63, 97 | Telegram `my_chat_member` updates |
| fallback callback | src/app.ts:207 | any callback; answers "stale" |
| hourly delivery retry, daily retention, session purge | src/main.ts:27-31 | in-process timers |
| `npm run smoke` | src/smoke.ts | operator, read-only |

There is no HTTP server, webhook or inbound port. Updates arrive over long polling with `allowed_updates` limited to `message`, `callback_query`, `my_chat_member` (src/main.ts:58).

## User data stored and where

- PostgreSQL, the bot's own database (prisma/schema.prisma). Named cases: Telegram user id, chat id, username, display name, full timestamps (`Submitter`, schema lines 91-99; `Case.submittedAt`). Anonymous cases: no identity, date only, enforced by CHECK constraint `cases_identity_matches_anonymity` and trigger `case_events_anonymous_date_only` (migration 20261003211657_init).
- Case text (`Case.body`, `Case.solution`, event `text`) is stored in clear.
- Access key: only the SHA-256 of the normalized 80-bit key (src/domain/keys.ts:53-57).
- Reviewer events store the reviewer Telegram id and display name (`CaseEvent.actorReviewerId`, `actorName`).
- `bot_settings`: per-chat nap and quiet switches and the board message id.
- Memory only: drafts and status contexts (6 h TTL, src/bot/context.ts:3), forced-reply prompts (24 h), rate-limit buckets (HMAC under a daily random key).
- Logs: pino with a redaction list and error summaries (name and code only), src/logger.ts. No payloads are logged.
- Backups: `scripts/backup.sh` writes daily gzip dumps, mode 600, 14 days.

## Input handling

- All Telegram-bound text goes through `escapeHtml` in the copy modules and the card renderer. Spot checks of `copy/reviewer.ts`, `copy/member.ts`, `copy/team.ts` and `services/card.ts` found no unescaped user value. Names and usernames are escaped (`copy/reviewer.ts:73-74`).
- Callback data is matched by anchored regexes with UUID or enum patterns (`member.ts:17-18, 143, 187-207`; `reviewer.ts:33`). Department keys and region indexes are looked up in the loaded config.
- Text length limits: members 1200 (`domain/limits.ts:1`), reviewers 800. Non-text messages are refused (`member.ts:343`).
- Database access uses the Prisma client; the two `$queryRaw` calls (src/smoke.ts:284, 287) are constant SELECTs.
- No file handling, no outbound HTTP other than Telegram, no `eval`, no child process in `src/`.
- Config is validated by zod with `.strict()` objects at boot (src/config.ts); errors name paths only.

## Findings

### FB-01 · medium · src/bot/member.ts:49-60, src/domain/rateLimiter.ts:7-60 · No eligibility gate; per-account limits are bypassed by extra accounts

- What: any Telegram account can talk to the bot. Abuse limits are per Telegram id: 5 new cases per Berlin day (`limits.ts:3`) and 10 details per case per day (`limits.ts:11`). Nothing ties a submitter to UzSU membership.
- Trigger: a person creates several Telegram accounts, or one account keeps many open cases and adds 10 details to each every day. Each new case posts a notifying card (`delivery.ts:462`, `announce: true`) and each detail posts a notice.
- Who: any Telegram user who finds the bot username.
- Impact: flooding of the leadership topic or the confidential reviewers with spam or abusive text, including on the confidential route; reviewer fatigue; harassment of named reviewers through card text. Anonymity prevents attribution. Reviewers can only mute with `/takeanap`.
- Fix: gate submission on a verifiable member signal (Portal/Verify link, invite code, or an allowlist of verified ids), or add a global daily cap and a cross-case daily cap on additions; add an abuse switch for reviewers.
- Confidence: proven by reading.

### FB-02 · medium · src/services/sensitiveGuard.ts:11, 72-73, src/main.ts:58 · The confidential-group guard is a polled check with a 60 s pass cache and no push signal

- What: confidential cards are posted only while `getChatMemberCount` equals reviewers plus one and each reviewer is present. A pass is reused for 60 s (`GUARD_CACHE_MS`). The bot does not subscribe to `chat_member` updates (`allowed_updates` has only `my_chat_member`), so a join is noticed only at the next check. The guard also cannot see whether chat history is visible to later joiners or whether an invite link exists.
- Trigger: a group admin or an existing member adds or invites an extra account; a case posted in the next 60 s lands in a group with an unlisted member. A member added later can read earlier cards if the group's history is visible to new members.
- Who: anyone able to add members to the confidential group (group admins, or members when invites are allowed).
- Impact: disclosure of a PERSON or COMPLIANCE case body and the named submitter's name and username to an unlisted account.
- Fix: invalidate the cache on `chat_member` updates (request them in `allowed_updates`) or re-check immediately before each post; document and verify that the group has hidden history, restricted invites and only the bot and reviewers as admins; shorten the pass cache for the confidential group.
- Confidence: proven by reading (window and update list); actual exposure depends on group settings, which were not verifiable.

### FB-03 · low · src/services/sensitiveGuard.ts:43, 86 · After a restart a failed check treats no reviewer as absent

- What: `absent` starts empty and a check that Telegram refuses keeps the previous value. During a Telegram error after a restart, the fallback sends confidential cases by private message to every sensitive reviewer, including one who has left the group.
- Trigger: bot restart followed by a failing `getChatMember` call while a confidential case is delivered.
- Who: no external actor; a platform error.
- Impact: a reviewer who left the group to stop seeing cases receives a case privately.
- Fix: on a thrown check, send nothing privately until one check completes, or persist the last absent set.
- Confidence: proven by reading.

### FB-04 · low · src/services/retention.ts:15-16, src/store/prismaStore.ts:386-399 · Open cases with submitter identity never expire

- What: the daily job deletes only closed cases 12 months after closing. A case left in RECEIVED, SEEN or IN_PROGRESS keeps the named submitter's id, chat id, username and name indefinitely.
- Trigger: a reviewer never closes a case.
- Who: operational drift.
- Impact: unbounded retention of personal data; the privacy notice (`copy/member.ts:105`) states retention for closed cases only.
- Fix: add a maximum age for open cases (auto-close or alert after N months) and state it in the privacy notice.
- Confidence: proven by reading.

### FB-05 · low · src/bot/reviewer.ts:189, 246-248 · `caseViews` map grows without bound

- What: the closure-level `Map` keyed by `chatId:caseId` is never pruned.
- Trigger: reviewers open many distinct cases over the process lifetime.
- Who: staff.
- Impact: slow memory growth in a long-running single process; bounded by staff count times cases.
- Fix: bound the map or expire entries with the existing purge timer.
- Confidence: proven by reading.

### FB-06 · low · src/domain/rateLimiter.ts:10, 54-60 · Rate-limit state is lost on every restart

- What: counters live in memory and reset on restart. PM2 restarts the process on crash and on each deploy (`ecosystem.config.cjs:12-14`).
- Trigger: a restart; an attacker able to crash the process gains a fresh 5-case allowance.
- Who: any user, combined with a crash trigger.
- Impact: weakens FB-01; documented (docs/SPEC.md:535).
- Fix: accept and document, or persist the daily count in the database keyed by a salted hash that rotates daily.
- Confidence: proven by reading.

### FB-07 · low · package.json:19-34, package-lock.json · Dependency advisories (npm audit against the lockfile)

- Totals: 16 (1 critical, 6 high, 9 moderate); with `--omit=dev`, 5 high.
- Runtime relevant: `zod` 4.6.5 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized constrained collections; fixed in 4.6.6). The bot parses zod only on its own trusted `.env` and `routing.json`, so it is not remotely reachable.
- Prisma CLI chain (`prisma`, `@prisma/config`, `effect`, `deepmerge-ts`, ReDoS and stack exhaustion; the fix needs prisma 7, a major upgrade): used at build and migrate time, not on the request path.
- Dev only: `vitest` and `@vitest/mocker` (fix 4.1.12), `vite`, `cross-spawn` (the critical, Windows-only command injection), `typescript-eslint` and `minimatch`.
- Fix: bump `zod` to 4.6.7 and `vitest` to 4.1.12 now; plan the Prisma 7 migration.
- Confidence: proven by running (`npm audit --package-lock-only`).

### FB-08 · low · scripts/backup.sh:27-31, docs/DEPLOY.md:210-236 · Backups are unencrypted and kept on the database host

- What: `pg_dump | gzip` to `$HOME/backups`, mode 600, 14 days, on the same server and Linux user as the database. Dumps contain named identities and case text.
- Trigger: host loss or compromise of the `feedbackbot` account.
- Who: an attacker with access to that account; a disk failure.
- Impact: loss of both live data and backups together; plaintext personal data at rest.
- Fix: encrypt the dump (age or gpg) and copy it off-host; test a restore.
- Confidence: proven by reading.

### FB-09 · low · .github/workflows/ci.yml:37-42 · CI does not scan dependencies and pins actions by tag

- What: `actions/checkout@v4` and `actions/setup-node@v4` are tag-pinned and the workflow has no `npm audit` step, so FB-07 stays invisible until someone runs it.
- Trigger: a moved tag or a new advisory.
- Who: supply chain.
- Impact: low; `permissions: contents: read` limits the blast radius.
- Fix: pin actions to commit SHAs and add `npm audit --omit=dev --audit-level=high` (non-blocking at first).
- Confidence: proven by reading.

### FB-10 · low · quality · Comment policy violations

The rulebook keeps a comment only when it carries what the code cannot show. About 370 of 7010 lines in `src/` are comments. Most security rationale is allowed. The following are narration or restated behaviour and should be removed or moved into names and types:

- src/services/delivery.ts:14-22, 47-52, 59-63, 117-120, 157-164, 179-184, 388-397, 417, 531-543, 592-594: long class and method docblocks that restate what the code does (80 comment lines in the file).
- src/services/sensitiveGuard.ts:20-36, 57-62, 111: a 17-line class docblock describing the algorithm.
- src/app.ts:102-108, 163-164, 30-34: multi-line behaviour narration.
- src/bot/team.ts:61-62, 95-96, 129, 134, 237; src/bot/reviewer.ts:34, 88, 207, 235, 271; src/bot/member.ts:16, 27, 48, 62, 97, 132: narration.
- src/bot/reviewerAccess.ts:8-14: a 7-line file header restating the functions below it.
- Functions that need a comment to be understood (refactor, not comment): `Delivery.guardGroupCopy` (delivery.ts:544) and `PromptBook.recover` (reviewerPrompts.ts:133).
- Fix: strip to the allowed categories (security-check rationale, vendor workaround with link, public API contract).
- Confidence: proven by reading.

### FB-11 · low · quality · Oversized units

- src/bot/member.ts:85-290: one callback handler of about 205 lines with an if-ladder over 14 callback shapes; each shape is a candidate for its own handler.
- src/services/delivery.ts: 656 lines, one class mixing reconcile, send, edit, notice, guard and batch logic.
- src/bot/reviewer.ts:37-440: `reviewerFlow` is a 400-line closure holding several handlers and shared state.
- Fix: split by use case, one handler per callback or route.
- Confidence: proven by reading.

## Checked and found sound (no finding)

- Authorization: reviewer actions require allowlist membership, the right chat and topic, the recorded card message, and for text answers the same user who pressed the button (`reviewerAccess.ts`, `reviewer.ts:116-187, 351-437`). Anonymous admins are rejected (`reviewerAccess.ts:25`).
- Anonymity: anonymous identity never reaches the service or store (`memberActions.ts:112`, `prismaStore.ts:65-67`) and is enforced again in SQL.
- Route isolation: database trigger `case_cards_match_route` (migration 20261011120000) blocks a confidential case from reaching a team card.
- Unknown-reference handling: a non-owner gets the key prompt with no existence hint (`member.ts:49-58`); reviewers get one generic reply (`reviewer.ts:207-233`).
- Unknown groups: the bot leaves any chat that is not a work group or standby chat (`team.ts:97-117`).
- Access key: 80 bits from `crypto.randomBytes`, SHA-256 stored, lookup by unique index.

## Validation run

- `npm ci`, `npm run typecheck`, `npm run lint`: clean.
- `npm test`: 24 files, 395 passed, 2 skipped (the skipped tests need the Prisma store and run in `test:db`).
- `npm run test:db` on a throwaway local PostgreSQL 16: 15 files, 319 passed.

## Coverage

Checked: every application file in `src/` was read; `src/*.types.ts` and `src/copy/*` were read selectively for escaping and wording. Prisma schema and all four migrations (trigger and constraint definitions confirmed by grep and partial read), `scripts/backup.sh`, `ecosystem.config.cjs`, the CI workflow, `.gitignore`, `.env.example`, the example config, README, docs/SPEC.md and docs/DEPLOY.md (read selectively and cross-checked against code on routing, retention, commands and rate limits). Both suites ran green. The secret scan over the current tree and all commits found no secret.

Not checked, and why:

- The live server (file modes, PM2 setup, firewall, database role grants, the real `routing.json`, Telegram group settings such as hidden history, invite links and admin lists): outside the repository, no production access permitted.
- Runtime behaviour against Telegram (flood control, message-delete window, `getChatMemberCount` semantics): no Telegram requests permitted.
- The branches `feat/docker-image` and `ci/d122-rules`: not the audited commit.
- docs/SPEC.md was not compared line by line with every test; tests were treated as evidence of intent.
- Git history was scanned for secret shapes and filenames, not for personal data in test fixtures.
