# Google Classroom Deadlines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user authorize Google Classroom once and get all assignment due dates as real Study Manager deadlines, mapped to their courses and kept in sync hourly.

**Architecture:** A read-only Google OAuth connection per user stores encrypted tokens server-side. A pg-boss job lists Classroom courses, converts published coursework with due dates into deadlines via a pure mapping function, and upserts them idempotently so tick-offs survive. A new section in Settings → Calendar handles connect, course mapping, sync and disconnect.

**Tech Stack:** Node 24 built-in `fetch`, Fastify, Drizzle/Postgres, pg-boss, Zod, React/Vite, Vitest, Docusaurus. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-11-29-google-classroom-deadlines-design.md`

## Global Constraints

- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are optional; when either is absent the feature is disabled and hidden.
- Redirect URI is derived: `${SITE_URL}/api/integrations/google/callback`.
- Scopes, exactly: `classroom.courses.readonly`, `classroom.coursework.me` (changed from the read-only coursework scope after the operator's Google Cloud project would not register it). Authorization URL always has `access_type=offline`; reconnect adds `prompt=consent`.
- OAuth `state`: random, only its hash stored, single-use, ~10 minute expiry. The callback has no Study Manager auth header — the state row is the user binding.
- Tokens: AES-256-GCM at rest, key = SHA-256 of `study-manager/google-oauth:` + `APP_SECRET`; never returned by an API or logged.
- Import key: `(userId, googleCourseId, courseworkId)` — Google ids are unique only per course.
- Deadlines get `source` = `'google_classroom'` (manual rows default `'manual'`); imported deadlines are read-only in the UI.
- All-day deadlines keep Google's literal course-local due date, not shifted into the instance's `TZ`.
- Hourly sync at `37 * * * *` plus a startup send with a singleton key.
- English and German strings both required; test fixtures must be invented, never real course data.
- One commit per task, with the exact conventional-commit prefix shown in each task. Every commit message is English, lower case, no full stop, authored from the GitHub noreply address, and carries `Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>`.
- New operator settings require `BREAKING CHANGE:` in the Task 1 commit body, plus entries in `.env.example`, `docker-compose.yml`, `infra/compose/dev.yml` and `apps/docs/docs/admin/configuration.mdx`.
- Before **every** commit, all three checks are green: `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test`. Only claim done when they are.
- Web UI only uses `@study/ui` building blocks: no bare HTML controls, no hex/`rgb()`/`hsl()` colours; `ui-gate.mjs` enforces it.
- UI strings go into `en.ts` (source) and `de.ts`, German informal "du" with umlauts and fixed glossary terms (course = *Fach*, deadline = *Deadline*, task = *Aufgabe*, calendar subscription = *Kalender-Abo*). Hooks before early returns.
- Interface changes are checked at laptop and phone width and with the Playwright suite; docs use invented addresses (`study.example.org`, `example.org`) and internal links without trailing slashes.

## Check commands

- Server test file: `docker compose --project-directory . -f infra/compose/dev.yml exec server sh -c "cd apps/server && pnpm exec vitest run test/<file>"`
- Web test file: `docker compose --project-directory . -f infra/compose/dev.yml exec web pnpm --filter @study/web exec vitest run <file>`
- Typecheck: `pnpm typecheck`; UI gate: `node infra/scripts/ui-gate.mjs`; all unit tests: `pnpm test`.
- Below, `SERVER_TEST <file>` and `WEB_TEST <file>` mean those commands with `<file>` filled in.

## Review Focus

- A Google callback has no `Authorization` header: it must work with a valid single-use state and reject replayed/expired state — pinned in Task 4.
- Two courses can have coursework with the same id: importing both must create two deadlines — pinned in Task 5.
- A rejected refresh token (`invalid_grant`) must mark the connection `reconnect_required` without touching existing deadlines — pinned in Task 5.
- Changing, skipping and re-enabling a course mapping must not duplicate deadlines or lose `deadlineDone` — pinned in Task 5.
- All-day coursework in a different course timezone must keep Google's literal date, so Today/planner do not shift a day — pinned in Task 3.

---

## File Structure

| File | Responsibility |
|---|---|
| `apps/server/src/config.ts` | Optional Google credential config fields |
| `.env.example`, `infra/compose/dev.yml` | Document/pass through the new env vars |
| `apps/server/src/db/schema.ts` | New tables + `deadlines.source` |
| `apps/server/drizzle/0010_google_classroom.sql` + `meta/` | Generated migration |
| `apps/server/src/domain/google/tokens.ts` | AES-256-GCM token encryption helpers |
| `apps/server/src/domain/google/client.ts` | Typed Google API client + authorize URL; injectable for tests |
| `apps/server/src/domain/googleCoursework.ts` | Pure coursework → deadline draft conversion |
| `apps/server/src/domain/googleClassroom.ts` | OAuth lifecycle, mappings, sync orchestration |
| `apps/server/src/services.ts`, `src/index.ts` | Wire config and the injectable client into services |
| `apps/server/src/http/routes/google.ts`, `src/http/app.ts`, `src/http/routes/me.ts` | Routes, registration, `googleEnabled` in `/api/config` |
| `apps/server/src/jobs/scheduler.ts` | Hourly sync job + startup send |
| `packages/shared/src/index.ts` | Types shared with the web client |
| `apps/server/test/support.ts` | Truncate list + stub Google client options |
| `apps/web/src/lib/api.ts` | Client functions/types |
| `apps/web/src/views/GoogleClassroomSettings.tsx`, `src/views/SettingsView.tsx` | Settings UI section |
| `apps/web/src/i18n/en.ts`, `src/i18n/de.ts` | Strings in both languages |
| `apps/docs/docs/users/google-classroom.mdx`, `admin/configuration.mdx`, `developers/*` | Docs |

---

### Task 1: Config, schema and migration

**Files:**
- Modify: `apps/server/src/config.ts`, `.env.example`, `docker-compose.yml`, `infra/compose/dev.yml`, `apps/server/src/db/schema.ts`
- Create: `apps/server/drizzle/0010_google_classroom.sql` and regenerated `apps/server/drizzle/meta/*` (via `db:generate`)
- Test: `apps/server/test/googleSchema.test.ts`

**Interfaces:**
- Consumes: `world()` from `test/support.ts` → `{ db, services, user, close }`.
- Produces: config fields `GOOGLE_CLIENT_ID?: string`, `GOOGLE_CLIENT_SECRET?: string`; table exports `googleConnections`, `googleOauthStates`, `googleCourseMappings`, `googleCoursework`; column `deadlines.source` with default `'manual'`.

- [ ] **Step 1: Write the failing test**

In `apps/server/test/googleSchema.test.ts`, using `world()`:
```ts
it("defaults deadlines to manual and has the Google tables", async () => {
  const w = await world();
  try {
    const userId = await w.user("Ana");
    const [row] = await w.db.insert(deadlines)
      .values({ ownerId: userId, title: "X", allDay: true, date: "2026-12-01" }).returning();
    expect(row!.source).toBe("manual");
    expect(await w.db.select().from(googleConnections)).toEqual([]);
    expect(await w.db.select().from(googleOauthStates)).toEqual([]);
    expect(await w.db.select().from(googleCourseMappings)).toEqual([]);
    expect(await w.db.select().from(googleCoursework)).toEqual([]);
  } finally { await w.close(); }
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `SERVER_TEST test/googleSchema.test.ts`
Expected: FAIL — module/table exports missing.

- [ ] **Step 3: Add config fields**

In `config.ts`, add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` next to the other optional integrations, each `z.string().optional().transform((v) => v || undefined)` so an empty Compose substitution stays "unset". Add a commented block to `.env.example` describing the two vars and that both are needed, and the same note in `apps/docs/docs/admin/configuration.mdx` (written out in Task 7). In both `docker-compose.yml` and `infra/compose/dev.yml`, add `GOOGLE_CLIENT_ID: ${GOOGLE_CLIENT_ID:-}` and `GOOGLE_CLIENT_SECRET: ${GOOGLE_CLIENT_SECRET:-}` to the `server.environment` block. Do not change generated secrets in `infra/scripts/setup.mjs` — these credentials are supplied by the operator.

- [ ] **Step 4: Add the tables and column**

In `db/schema.ts`, following the existing table style in that file:
- `googleConnections`: `userId` uuid PK + FK profiles cascade, `accessToken` text, `refreshToken` text, `expiresAt` timestamp tz, `scope` text, `status` text not null default `active`, `error` text, `lastSyncedAt` timestamp tz, `createdAt`/`updatedAt`.
- `googleOauthStates`: `stateHash` text PK, `userId` uuid FK cascade, `expiresAt` timestamp tz not null.
- `googleCourseMappings`: `userId` uuid + `googleCourseId` text + `googleCourseName` text + `courseId` uuid nullable FK courses on delete set null + `import` boolean not null default true, PK (`userId`, `googleCourseId`).
- `googleCoursework`: `userId` uuid, `googleCourseId` text, `courseworkId` text, `deadlineId` uuid FK deadlines on delete cascade, `title` text, `dueAt` timestamp tz, `url` text, `googleUpdatedAt` text, PK (`userId`, `googleCourseId`, `courseworkId`).
- `deadlines`: add `source: text("source").notNull().default("manual")`.

- [ ] **Step 5: Generate and apply the migration**

Run: `docker compose --project-directory . -f infra/compose/dev.yml exec -T server pnpm --filter @study/server db:generate`
Expected: a new `0010_google_classroom.sql` plus journal/snapshot entries. Do not hand-edit `meta/`.

- [ ] **Step 6: Run the test and typecheck**

Run the test from Step 2 → PASS. Run `pnpm typecheck` and `pnpm test` → PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/server/src/config.ts .env.example infra/compose/dev.yml apps/server/src/db/schema.ts apps/server/drizzle apps/server/test/googleSchema.test.ts
git commit -m 'feat(server)!: add Google Classroom config and schema' \
  -m 'BREAKING CHANGE: New optional GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET; operators who want Classroom must create a Google OAuth client and register ${SITE_URL}/api/integrations/google/callback.' \
  -m 'Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>'
```

---

### Task 2: Token encryption and Google API client

**Files:**
- Create: `apps/server/src/domain/google/tokens.ts`, `apps/server/src/domain/google/client.ts`
- Test: `apps/server/test/googleTokens.test.ts`, `apps/server/test/googleClient.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `encryptToken(plain: string, secret: string): string`, `decryptToken(cipher: string, secret: string): string`.
  - `GoogleCourse { id: string; name: string; timeZone: string }`.
  - `GoogleCoursework { id: string; courseId: string; title: string; description?: string; dueDate?: { year: number; month: number; day: number }; dueTime?: { hours: number; minutes: number }; alternateLink?: string; updateTime?: string; state?: string }`.
  - `GoogleTokens { accessToken: string; refreshToken?: string; expiresIn?: number; scope?: string }`.
  - `GoogleClient` with `authorizeUrl(state: string, redirectUri: string, reconnect: boolean): string`, `exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens>`, `refresh(refreshToken: string): Promise<GoogleTokens>`, `listCourses(accessToken: string): Promise<GoogleCourse[]>`, `listCoursework(accessToken: string, courseId: string): Promise<GoogleCoursework[]>`, `revoke(accessToken: string): Promise<void>`.
  - `googleClient(clientId: string, clientSecret: string, fetchImpl?: typeof fetch): GoogleClient`.

- [ ] **Step 1: Write failing token tests**

`googleTokens.test.ts`: assert round-trip of `"refresh-token-abc"`; cipher string does not contain the plaintext; changing one character of the cipher throws; decrypting with a different secret throws.

- [ ] **Step 2: Write failing client tests**

`googleClient.test.ts`: `authorizeUrl("state-1", "https://study.test/api/integrations/google/callback", false)` contains `client_id=test-id`, `access_type=offline`, `state=state-1`, encoded redirect URI, and both scope strings; with reconnect `true` it also contains `prompt=consent`. With a fake `fetchImpl`, `listCourses` follows `nextPageToken` and returns both pages with `Authorization: Bearer token` on each request; `refresh` posts `grant_type=refresh_token` and the stored refresh token.

- [ ] **Step 3: Run both tests to verify they fail**

Run: `SERVER_TEST test/googleTokens.test.ts test/googleClient.test.ts` → FAIL, modules missing.

- [ ] **Step 4: Implement `tokens.ts`**

AES-256-GCM: key = `createHash("sha256").update("study-manager/google-oauth:" + secret).digest()`, random 12-byte IV, output base64 of `iv || tag || ciphertext`; `decryptToken` authenticates before decrypting and throws on tampering or wrong key.

- [ ] **Step 5: Implement `client.ts`**

Fixed endpoints only: `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://classroom.googleapis.com/v1`, `https://oauth2.googleapis.com/revoke`. Use `URLSearchParams`, `AbortSignal.timeout(15_000)`, and a `fetchImpl` defaulting to global `fetch`. Paginate `nextPageToken`. Define an exported `GoogleApiError` carrying `status` and `code` so `invalid_grant` can be recognized by Task 5.

- [ ] **Step 6: Run tests and typecheck**

Both test files PASS; server typecheck PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/server/src/domain/google apps/server/test/googleTokens.test.ts apps/server/test/googleClient.test.ts
git commit -m "feat(server): add encrypted tokens and Google Classroom client" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

### Task 3: Pure coursework → deadline conversion

**Files:**
- Create: `apps/server/src/domain/googleCoursework.ts`
- Test: `apps/server/test/googleCoursework.test.ts`

**Interfaces:**
- Consumes: `GoogleCourse`, `GoogleCoursework` from Task 2; `DeadlineDraft` from `@study/shared`.
- Produces: `courseworkDeadline(item: GoogleCoursework, course: GoogleCourse, mapping: { courseId: string | null; import: boolean }): DeadlineDraft | null`.

- [ ] **Step 1: Write failing tests**

Cases with invented data:
- Timed: `dueDate: {year:2026,month:12,day:1}`, `dueTime: {hours:23,minutes:59}`, `timeZone: "America/New_York"` → `startsAt` = `2026-12-02T04:59:00.000Z` (EST), `allDay: false`, `date: null`.
- All-day: same `dueDate`, no `dueTime`, `timeZone: "Asia/Tokyo"` → `{ allDay: true, date: "2026-12-01" }` — the literal Google date (Review Focus item 5).
- No `dueDate` → `null`.
- Private mapping (`courseId: null`) → `courseId: null` and title starts with the Google course name; notes contain `alternateLink`.
- Mapped course uses the given `courseId` and title is the trimmed coursework title.

- [ ] **Step 2: Run to verify failure**

Run: `SERVER_TEST test/googleCoursework.test.ts` → FAIL.

- [ ] **Step 3: Implement the function**

Convert `dueDate`/`dueTime` in the course's IANA `timeZone` to a UTC instant using `Intl.DateTimeFormat` parts and a two-pass offset correction (the same technique as `wallClockToInstant` in `domain/feeds.ts`). For all-day, do not convert. Cap title at the `deadlineDraftSchema` limit and keep the alternate link in `notes`. Return `null` when there is no due date or `import` is false.

- [ ] **Step 4: Run tests and typecheck** → PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/domain/googleCoursework.ts apps/server/test/googleCoursework.test.ts
git commit -m "feat(server): convert Classroom coursework into deadline drafts" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

### Task 4: OAuth lifecycle, routes and service wiring

**Files:**
- Modify: `apps/server/src/services.ts`, `src/index.ts`, `src/http/app.ts`, `src/http/routes/me.ts`, `src/http/routes/calendar.ts` (only if a route name collides; normally unchanged), `test/support.ts`, `packages/shared/src/index.ts`
- Create: `apps/server/src/domain/googleClassroom.ts` (connection/mapping state, lifecycle methods only), `apps/server/src/http/routes/google.ts`, `apps/server/test/googleAuth.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3; `buildServices` option `googleClient?: GoogleClient`.
- Produces (shared types in `packages/shared/src/index.ts`): `GoogleMappingDraft = { googleCourseId: string; courseId: string | null; import: boolean }`; `GoogleStatus = { connected: boolean; status: "active" | "reconnect_required" | null; lastSyncedAt: string | null; error: string | null; courses: { googleCourseId: string; name: string; courseId: string | null; import: boolean; suggestedCourseId: string | null }[]; availableCourses: { id: string; title: string }[]; imported: number }`.
- Produces on `services.googleClassroom`: `start(userId): Promise<{ url: string }>`, `callback(state: string, code: string): Promise<void>` (throws `invalid`/`notFound` AppError on bad state), `status(userId): Promise<GoogleStatus>`, `saveMappings(userId, drafts: GoogleMappingDraft[]): Promise<void>`, `sync(userId): Promise<void>`, `syncAll(): Promise<void>`, `disconnect(userId): Promise<void>`.
- `buildServices` also exposes `googleEnabled: boolean`.

- [ ] **Step 1: Write failing route tests** (`googleAuth.test.ts`, using `world()` with `googleClient` stub and `googleClientId`/`googleClientSecret` dummy values in `buildServices`)

  - `GET /api/integrations/google/start` with `Bearer user:<id>` returns a URL containing a state; a `googleOauthStates` row exists for that user.
  - `GET /api/integrations/google/callback?state=<state>&code=abc` with **no Authorization header** stores an encrypted token row and redirects to `https://study.test/einstellungen/kalender?google=connected` (Review Focus item 1).
  - Reusing the same state returns 400; unknown and expired states return 400.
  - `GET /api/integrations/google/status` before connecting returns `{ connected: false, ... }`; after connecting `status === "active"`.
  - `DELETE /api/integrations/google` removes connection/state/mapping/coursework rows and soft-deletes imported deadlines but keeps `deadlineDone`; the fake client's `revoke` is called. When `revoke` throws, the DELETE still succeeds and local rows are gone.
  - `GET /api/config` returns `googleEnabled: true` with credentials configured and `false` without.

- [ ] **Step 2: Run to verify failure**

Run: `SERVER_TEST test/googleAuth.test.ts` → FAIL (routes/services missing).

- [ ] **Step 3: Wire services**

In `services.ts`, add optional `googleClientId`, `googleClientSecret`, `appSecret?: string`, `googleClient?: GoogleClient` to `ServiceOptions`; build `googleClient` from the fake when provided, else `googleClient(id, secret)` from Task 2; expose `googleClassroom: googleClassroomOf(db, { client, clientId, clientSecret, siteUrl, appSecret })`, `googleEnabled: !!(id && secret)`. In `index.ts`, pass `config.GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `config.APP_SECRET`. In `test/support.ts`, extend `world()` to accept an options object with a stub `GoogleClient` and pass dummy client id/secret plus a test `appSecret`; add the four new tables to the truncate list.

- [ ] **Step 4: Implement lifecycle methods in `googleClassroom.ts`**

  - `start`: generate `randomBytes(32).toString("base64url")`; insert `createHash("sha256").update(state).digest("hex")` with userId and 10-minute expiry; return `client.authorizeUrl(state, redirectUri, status?.status === "reconnect_required")`.
  - `callback`: hash state, load row, require not expired, delete row, then `exchangeCode`; store encrypted access/refresh tokens and expiry; on success call `sync(userId)`; throw `invalid("bad_state")` / `notFound("unknown_state")` otherwise. Handle `?error=` from Google by throwing `invalid("google_denied")`.
  - `status`: return the shape above; `courses` from mappings, `availableCourses` from the user's non-deleted courses, `imported` from `googleCoursework`.
  - `disconnect`: best-effort `client.revoke(accessToken)`, then delete connection/mappings/states/coursework and soft-delete the linked deadlines; leave `deadlineDone`.
  - `saveMappings`: validate every `courseId` belongs to the user with editor/owner role; upsert mappings.

- [ ] **Step 5: Implement routes in `google.ts` and register them in `app.ts`**

Routes from the spec; callback is public (no `who()`), all others call `who(request)`. Callback redirects with `?google=connected` or `?google=error`. Add `googleEnabled` to `/api/config` in `me.ts`.

- [ ] **Step 6: Run tests and typecheck** → PASS. Add shared types so the web client can import them.

- [ ] **Step 7: Commit**

```bash
git add apps/server/src apps/server/test packages/shared/src
git commit -m "feat(server): connect and disconnect Google Classroom" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

### Task 5: Course mapping, hourly sync and failure handling

**Files:**
- Modify: `apps/server/src/domain/googleClassroom.ts`, `apps/server/src/jobs/scheduler.ts`, `apps/server/test/schedulerStartup.test.ts`, `apps/server/test/support.ts`
- Create: `apps/server/test/googleSync.test.ts`

**Interfaces:**
- Consumes: `courseworkDeadline` (Task 3), `GoogleClient` (Task 2), `googleCoursework` table (Task 1).
- Produces: completed `sync(userId)` / `syncAll()`; routes `POST /api/integrations/google/mappings` and `POST /api/integrations/google/sync`.

- [ ] **Step 1: Write failing tests** (`googleSync.test.ts`, stubbed Google client with invented courses/coursework)

  - Sync imports both courses even when each has coursework id `"1"` — two deadlines, distinct ids (Review Focus item 2).
  - A second sync creates no new rows and preserves a `deadlineDone` mark on the first imported deadline.
  - Changing a mapping to another course repoints the *same* deadline id; setting `import: false` soft-deletes it; re-enabling revives the same id with its done mark.
  - Removing coursework from the fake response soft-deletes its deadline; restoring it revives the same row id.
  - A coursework item losing its `dueDate` soft-deletes its deadline.
  - A `refresh()` that rejects with `invalid_grant` sets connection `status = "reconnect_required"`, stores the error, and leaves imported deadlines untouched (Review Focus item 3).
  - `saveMappings` rejects a courseId belonging to another user.
  - `POST /api/integrations/google/sync` triggers the stub and returns imported counts.

- [ ] **Step 2: Run to verify failure**

Run: `SERVER_TEST test/googleSync.test.ts` → FAIL (sync is still a stub).

- [ ] **Step 3: Implement sync in `googleClassroom.ts`**

  - Refresh when the token is near expiry (`expiresAt` minus 60s); on `invalid_grant` set `status = reconnect_required`, set `error`, return — never delete deadlines. Re-encrypt and save a rotated refresh token when Google returns one.
  - `listCourses`, upsert mappings; new courses get `suggestCourse(name, userCourses)` (from `domain/feeds.ts`) and `import = true`.
  - For each imported mapping, `listCoursework`; use `courseworkDeadline` then upsert by `(userId, googleCourseId, courseworkId)`. Reuse the linked deadline row: update in place, clear `deletedAt` when reviving, never insert a second row. Soft-delete when missing/no due date. Preserve `deadlineDone` and do not write activity-log entries for sync.
  - Set `lastSyncedAt`, clear `error` on success; on other failures set `error` without deleting anything. `syncAll` processes connections sequentially.

- [ ] **Step 4: Add the job**

In `jobs/scheduler.ts`, add `"google-classroom-sync": { cron: "37 * * * *" }` to `JOBS`, a `boss.work` handler calling `services.googleClassroom.syncAll()` with a log of counts, and `boss.send("google-classroom-sync", {}, { singletonKey: "startup-google-sync" })`. Update `schedulerStartup.test.ts` to expect the third startup job and singleton key.

- [ ] **Step 5: Run tests and typecheck** → PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/domain/googleClassroom.ts apps/server/src/jobs apps/server/test
git commit -m "feat(server): sync Classroom coursework into deadlines" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

### Task 6: Settings UI in both languages

**Files:**
- Modify: `apps/web/src/lib/api.ts`, `apps/web/src/views/SettingsView.tsx`, `apps/web/src/i18n/en.ts`, `apps/web/src/i18n/de.ts`
- Create: `apps/web/src/views/GoogleClassroomSettings.tsx`, `apps/web/src/i18n/messages.test.ts`

**Interfaces:**
- Consumes: `GoogleStatus`, `GoogleMappingDraft` from `@study/shared`; `/api/config.googleEnabled`.
- Produces: client calls `googleStart(): Promise<{ url: string }>`, `googleStatus(): Promise<GoogleStatus>`, `googleSaveMappings(mappings: GoogleMappingDraft[]): Promise<void>`, `googleSync(): Promise<void>`, `googleDisconnect(): Promise<void>`; component `GoogleClassroomSettings`.

- [ ] **Step 1: Write failing i18n test**

`messages.test.ts`: assert `Object.keys(en.settings)` equals `Object.keys(de.settings)` recursively and that `en.settings.googleClassroom` exists with non-empty strings for `title`, `text`, `connect`, `connected`, `syncNow`, `disconnect`, `reconnect`, `mapping`, `skip`, `private`, `saved`, `error`.

- [ ] **Step 2: Run to verify failure**

Run: `WEB_TEST src/i18n/messages.test.ts` → FAIL (keys missing).

- [ ] **Step 3: Add API client and strings**

In `api.ts`, add the calls above using the existing `get/post/del` helpers. Add the `googleClassroom` strings block to `en.ts` and `de.ts` in the same `settings` object as `feeds`/`claude`.

- [ ] **Step 4: Build the settings section**

`GoogleClassroomSettings.tsx`: fetch `googleStatus()` on mount; if `googleEnabled` is false render nothing. When disconnected show the connect button (`googleStart()` then `window.location.assign(url)`). When connected show last sync, a list of Google courses each with a `Select` of the user's courses plus "private"/"skip", a Save button calling `googleSaveMappings`, "Sync now", "Disconnect" (with `ConfirmDialog`), and a `Notice tone="warning"` with a reconnect button when `status === "reconnect_required"` (do not call start automatically). Render imported-count and error text. Follow the existing `Section`/`Card` patterns; imported deadlines need no edit UI (read-only in `planning.ts` already gates via `source`).

- [ ] **Step 5: Mount the component**

In `SettingsView.tsx`, render `<GoogleClassroomSettings />` inside the existing `kalender` settings route, after the feeds section.

- [ ] **Step 6: Run checks**

Run `WEB_TEST src/i18n/messages.test.ts`, `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test` → all PASS. Check the new settings section in the browser at laptop **and** phone width (breakpoint 900 px). Run `./infra/test/stack.sh e2e` for the Playwright suite; if the stack cannot be built here, say so explicitly rather than claiming it passed.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src
git commit -m "feat(web): Google Classroom settings section" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

### Task 7: Documentation

**Files:**
- Create: `apps/docs/docs/users/google-classroom.mdx`
- Modify: `apps/docs/docs/admin/configuration.mdx`, `apps/docs/docs/developers/connecting-universities.mdx`, `apps/docs/docs/developers/architecture.mdx`

**Interfaces:**
- Consumes: the shipped feature; no code interface.

- [ ] **Step 1: Write the user page**

`google-classroom.mdx`: connect once in *Settings → Calendar → Google Classroom*, map courses (auto-suggested), where deadlines appear (Today, planner, phone subscription), "Sync now", the read-only nature of imported deadlines, and the Testing-mode weekly reconnect. Add a `sidebar_position` consistent with the other user pages. The sidebar is autogenerated — no `sidebars.ts` edit.

- [ ] **Step 2: Write the admin section**

In `admin/configuration.mdx`: create a Google Cloud project, enable the Classroom API, configure the OAuth consent screen in Testing mode, add test users, create a Web OAuth client with authorized redirect URI `${SITE_URL}/api/integrations/google/callback`, set `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, and note the scopes and that public deployment needs Google verification.

- [ ] **Step 3: Update developer docs**

In `developers/connecting-universities.mdx`, add a row for Google Classroom deadlines pointing to `feeds.ts::suggestCourse`, `domain/googleCoursework.ts` and the new settings page; in `architecture.mdx`, mention the new hourly sync job alongside feeds-refresh.

- [ ] **Step 4: Build the docs site**

Run: `pnpm --filter @study/docs build` (or the workspace equivalent) → PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/docs
git commit -m "docs: Google Classroom connection and setup" -m "Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>"
```

---

## Final verification (after all tasks)

- `node infra/scripts/ui-gate.mjs` → green.
- `pnpm typecheck` → green.
- `pnpm test` (workspace, excluding e2e) → all green.
- `git log --oneline dev..HEAD` shows one commit per task plus the design/plan commits.
