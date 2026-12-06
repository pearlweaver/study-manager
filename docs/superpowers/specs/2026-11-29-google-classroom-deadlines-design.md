# Design: Google Classroom assignment deadlines

Date: 2026-11-29
Branch: `feat/google-classroom-deadlines`

## Intent and why

A student uses Google Classroom for several courses. Classroom puts each course's
work in its own calendar, so Study Manager's iCal subscription would have to be
added once per course. Worse, Study Manager's subscriptions turn feed events into
timetable `session`/`event` items (`apps/server/src/domain/calendar.ts:214–249`),
not into deadlines. The user wants assignment due dates **as real deadlines**,
grouped under the right Study Manager courses, without copying a feed per course.

They are the only person using their instance, so they accept the practical cost
of Google's "Testing" OAuth mode (test-user cap, reconnect roughly weekly when a
refresh token expires). No other Google data is wanted.

## Goals

- One "Connect Google Classroom" action authorises all current and future courses.
- Assignment due dates appear in Study Manager as ordinary deadlines, with the
  course mapping and a tick-off, and show up in Today, the planner and the phone
  calendar subscription.
- New/changed/removed assignments are picked up automatically by an hourly job;
  a "Sync now" button is available.
- Disconnecting removes the integration and its imported deadlines.
- Works when Google credentials are not configured: the feature is simply hidden.

## Non-goals

- Importing course materials, files, rosters, grades, submissions or announcements.
- Writing anything back to Google Classroom (two-way sync).
- Reading all of Google Calendar, or generic iCal feeds from Classroom.
- Teacher-facing features (managing coursework, students). The scopes requested
  are the student's own (`classroom.coursework.me`; the read-only variant could not be registered in the operator's Google Cloud project, so the broader scope is used for read-only calls).
- Multiple Google accounts per Study Manager user, or a shared admin account.
- Any AI involvement (Study Manager deliberately runs none).

## Anti-goals (what would make this a failure)

- Duplicating deadlines on repeated syncs, or losing a user's tick-off.
- Overwriting or deleting manually created deadlines.
- A failed token refresh wiping existing imported deadlines.
- Exposing tokens through the API or logs.

## Constraints

- Existing stack: Fastify + Drizzle/Postgres, pg-boss jobs, Supabase Auth for
  sign-in, React/Vite web app, i18n in English and German, Docusaurus docs.
- `APP_SECRET` (32+ chars) already exists in config — use it to derive an AES key
  for tokens at rest. No new runtime dependency; Node 24 has `fetch`.
- Google APIs are called only at fixed endpoints (no user-supplied URLs), so the
  existing `publicFetch` SSRF rules do not apply.
- Google Classroom scopes are sensitive/restricted: a public app needs OAuth
  verification (weeks, demo video, possibly a security assessment). Testing mode
  is acceptable here; document the weekly reconnect clearly.
- The user's Google courses rarely have titles identical to their Study Manager
  courses, so a one-time mapping review is needed rather than blind matching.

## Approaches considered

1. **Google Classroom API with one OAuth connection** — chosen. One grant, list
   all courses, pull coursework with due dates, write real deadlines, sync hourly.
   Gives exactly what was asked: genuine deadlines + automatic discovery.
   Trade-off: Google Cloud OAuth client setup and periodic reconnect, accepted by
   the user.
2. **Google Calendar API instead** — one grant, read events on all Classroom
   calendars. Lighter scope (`calendar.readonly` is sensitive, not restricted),
   but events are less structured than coursework: assignment names must be
   guessed from titles/descriptions and non-assignment events filtered out.
   Rejected: the user asked for assignment deadlines, not calendar events.
3. **Bulk-fill iCal feeds with a browser script** — no Cloud project, but it is a
   repeated snapshot, brittle against Google's UI, and still lands as events
   rather than deadlines. Rejected: does not meet the goal.

## How it will be built (decided here)

### 1. Configuration and security

- Add optional `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to
  `apps/server/src/config.ts`, plus `.env.example`, compose env lists and the
  admin config docs. If either is missing the feature is disabled.
- Redirect URI is derived, not configured: `${SITE_URL}/api/integrations/google/callback`.
- Scopes: `classroom.courses.readonly`, `classroom.coursework.me` (the read-only coursework scope was not registrable in the operator's project) and `drive.readonly` (for the files attached to coursework). No
  identity/email scopes — the connection belongs to the signed-in Study Manager
  user, and we avoid verifying an ID token.
- OAuth `state` is a random token; only its hash is stored, in a new
  `google_oauth_states` table with `userId` and a ~10 minute expiry. A browser
  callback from Google carries no Study Manager auth header, so the state row is
  the link to the user: the callback looks it up by hash, checks expiry, deletes
  it before use (single-use), and uses its `userId` for the token grant. The
  authorization URL includes `access_type=offline`; reconnect adds
  `prompt=consent` so Testing mode issues a fresh refresh token. A fresh grant
  replaces tokens only — mappings, imported deadlines and tick-offs stay, and
  the callback runs an immediate sync.
- Access and refresh tokens are stored encrypted (AES-256-GCM, key derived from
  `APP_SECRET` with a domain-separated label). Never returned by any API.
- Google calls use a small typed `GoogleClient` with fixed URLs, an
  `AbortSignal.timeout`, and JSON size checking. Injectable in tests.

### 2. Data model (new Drizzle migration, generated with drizzle-kit)

- `google_connections`: `userId` (PK, FK → profiles cascade), `accessToken`,
  `refreshToken`, `expiresAt`, `scope`, `status` (`active` |
  `reconnect_required`), `error`, `lastSyncedAt`, `createdAt`, `updatedAt`.
- `google_course_mappings`: `userId`, `googleCourseId`, `googleCourseName`,
  `courseId` (nullable FK → courses, on delete set null), `import` boolean,
  primary key (`userId`, `googleCourseId`). Created on first sync from Google's
  course list, with a suggested Study Manager course from `suggestCourse`.
- `google_oauth_states`: `stateHash` (PK), `userId` (FK → profiles cascade),
  `expiresAt`. Single-use OAuth state, never a raw token.
- `google_coursework`: `userId`, `courseworkId`, `googleCourseId`, `deadlineId`
  (FK → deadlines cascade), `title`, `dueAt`, `url`, `googleUpdatedAt`,
  primary key (`userId`, `googleCourseId`, `courseworkId`) — Google guarantees
  a coursework id is unique only within its course. Tracks what was imported so
  syncs are idempotent and removals can be detected.
- `deadlines` gains `source` text not null default `'manual'` (`'manual'` |
  `'google_classroom'`) and an index on (`ownerId`, `source`). Imported
  deadlines are read-only in the UI; `deadlineDone` still works normally.
- Imported deadlines are attached to the mapped Study Manager course
  (`courseId` set, `ownerId` null, `createdBy` = importing user); when a Google
  course is mapped to "private/no course", use `ownerId` = user and put the
  Google course name in the title. Keep the Google URL in `notes`.

### 3. Sync algorithm (`apps/server/src/domain/googleClassroom.ts`)

- For each active connection: refresh the access token if near expiry. On
  `invalid_grant` set `status = reconnect_required`, keep existing deadlines and
  stop that connection.
- `GET /v1/courses?courseStates=ACTIVE` (paginated) → upsert course mappings;
  new courses get an auto-suggestion and `import = true`.
- For each imported mapping:
  `GET /v1/courses/{id}/courseWork?courseWorkStates=PUBLISHED` (paginated).
  Only items with a `dueDate` become deadlines. Convert `dueDate` + optional
  `dueTime` from the Google course's `timeZone` to a UTC instant; without a
  `dueTime` make an all-day deadline, storing Google's literal due date in
  `date` (not shifted into the instance's `TZ`) — that is what the assignment
  says, and courses are normally in the student's own zone. Map through
  `deadlineDraftSchema`.
- Upsert `google_coursework` + its `deadline` by
  (`userId`, `googleCourseId`, `courseworkId`). Always reuse the linked deadline
  row: when a vanished coursework or due date returns, clear `deletedAt` rather
  than inserting, so its id and `deadlineDone` survive. Changing a mapping
  repoints that same deadline to the new course, or sets `ownerId` and clears
  `courseId` for private; `import = false` soft-deletes its deadlines (rows and
  done marks remain); re-enabling revives them. No duplicate rows in any case.
- Do not write activity-log entries for sync changes (would flood the history).
- Update `lastSyncedAt`, clear `error`; record a short error on the connection
  without deleting anything when a call fails.
- Integrate with existing helpers: `suggestCourse` from `feeds.ts`,
  `deadlineView`/`planning` for deadline shape, `record` only for explicit user
  actions (connect/disconnect/mapping changes).

### 4. Jobs

- Add `"google-classroom-sync"` to `JOBS` in `jobs/scheduler.ts` at `37 * * * *`
  (different minute from `feeds-refresh`), plus a startup send with a singleton
  key. Handler calls `services.googleClassroom.syncAll()`, processes
  connections sequentially, logs counts.

### 5. HTTP and web

- New `apps/server/src/http/routes/google.ts`, registered in `http/app.ts`:
  - `GET /api/integrations/google/start` → `{ url }` for the consent screen.
  - `GET /api/integrations/google/callback` → public; validates state, exchanges
    code, stores tokens, redirects to
    `${SITE_URL}/einstellungen/kalender?google=connected|error`.
  - `GET /api/integrations/google/status` → connection status, course mappings
    with available Study Manager courses, last sync and error.
  - `POST /api/integrations/google/mappings` → save mapping choices (validate
    course ownership/role).
  - `POST /api/integrations/google/sync` → force sync.
  - `DELETE /api/integrations/google` → disconnect: best-effort call to Google's
    revocation endpoint, then delete connection, mappings, oauth states and
    coursework rows; soft-delete imported deadlines and leave `deadlineDone`
    rows intact. Local cleanup happens even if revocation fails.
  - `GET /api/config` gains `googleEnabled` so the web app can hide the feature.
- Web: extend the existing *Settings → Calendar* page (`SettingsView.tsx`) with
  a "Google Classroom" section: connect button, connected state, mapping list
  (Google course → Study Manager course / private / skip), "Sync now",
  "Disconnect", and a reconnect notice on `reconnect_required`. Add client
  functions/types to `apps/web/src/lib/api.ts` and strings to both `i18n/en.ts`
  and `i18n/de.ts`, reusing `Section`, `Button`, `Notice`, `Select`, `Chip`.
- A browser redirect with `?google=connected|error` only shows a toast/status;
  it never carries tokens or codes.

### 6. Tests and docs

- Unit tests for the pure conversion (due date/time + course timezone → deadline
  draft, all-day case, title/URL/notes) and for sync idempotency, mapping changes
  and removal of vanished coursework, using a fake `GoogleClient`.
- HTTP tests using `world()` with a stubbed Google client; add the new tables to
  the truncate list in `test/support.ts`; check OAuth state validation, mapping
  validation, and that disconnect removes only imported data.
- A scheduler test extension that the new job is registered.
- Docs: user page `apps/docs/docs/users/google-classroom.mdx` (connect, mapping,
  where deadlines show, weekly reconnect), admin setup (create OAuth client,
  redirect URI, scopes, test users, env vars), developer note in
  `connecting-universities.mdx` and `architecture.mdx`.

## Builder review: decisions made here (all mine, correctable)

1. **OAuth state / callback auth:** the browser callback has no Study Manager
   auth header, so a new single-use, hashed state row is the only signal that
   binds the redirect to a user. No cookie or signed state needed.
2. **Coursework id scope:** Google only guarantees uniqueness inside a course,
   so the import key includes `googleCourseId`.
3. **Mapping changes:** repoint the existing deadline instead of creating a
   duplicate; "private" moves it to the user, "skip" soft-deletes it. Done marks
   survive both.
4. **Reappearing coursework / due date:** revive the same soft-deleted deadline
   row (same id, same `deadlineDone`), never insert a second one.
5. **Reconnect:** replaces tokens only, keeps mappings and deadlines, then syncs
   immediately; `prompt=consent` gets a fresh refresh token in Testing mode.
6. **Disconnect:** best-effort revocation at Google, but local cleanup is
   unconditional; imported deadlines are soft-deleted, not forgotten.
7. **All-day deadlines:** keep Google's literal course-local due date rather
   than converting to the server's `TZ`, since that is what was assigned.

## Decisions left to the builder (minor)

- Exact UI strings, component prop details and CSS classes; follow the existing
  settings sections and the "Snug Simple" design system.
- Exact fixture course/coursework data for tests (must be invented, not real).
- Regenerate Drizzle journal/snapshot with `drizzle-kit generate` rather than
  hand-editing metadata.
- Commit split (already agreed): design doc; OAuth/config/schema; mapping/sync
  job; web UI; docs; tests — each change with its own tests.
