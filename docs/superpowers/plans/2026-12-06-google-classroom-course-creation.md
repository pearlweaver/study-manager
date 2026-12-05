# Google Classroom Course Creation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create a Study Manager course directly from a connected Google Classroom course, in the settings and through MCP tools.

**Architecture:** The shared semester helper moves into `@study/shared`. A domain method on `googleClassroom` creates the course through the existing `courses.create` and points the course mapping at it. A new route exposes it, two MCP tools wrap it, and the settings list gets a create button.

**Tech Stack:** TypeScript, Fastify, Drizzle, Zod, React/Vite, Vitest, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-06-google-classroom-course-creation-design.md`

## Global Constraints

- Permissions stay in the domain, never only in the UI.
- Titles from Google are trimmed to the 200-character `courseDraftSchema` limit; semester is the current one.
- Every MCP tool has an English description; tool names never change once shipped.
- UI strings in `en.ts` and `de.ts`, only `@study/ui` building blocks, German informal "du" with the glossary terms.
- Before every commit: `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test` (dev container for the server suite).
- Commits: English, lower-case description, no full stop, trailer `Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>`.

## Review Focus

- Creating from a Google course already mapped must not create a duplicate.
- A user must never create a course from another user's mapping.
- MCP tools act with the signed-in user's rights only.
- The semester at a year boundary (January ⇒ WiSe of the previous year).

---

### Task 1: Shared semester helper and domain creation

**Files:**
- Modify: `packages/shared/src/index.ts`, `apps/web/src/i18n/index.ts`
- Modify: `apps/server/src/domain/googleClassroom.ts`, `apps/server/src/http/routes/google.ts`
- Test: `apps/server/test/googleAuth.test.ts` (or a new `apps/server/test/googleCourseCreate.test.ts`), `packages/shared` test location if one exists

**Interfaces:**
- Produces: `semesterOf(date?: Date): string` in `@study/shared`; `services.googleClassroom.createCourse(userId: string, googleCourseId: string): Promise<CourseView>`; `POST /api/integrations/google/courses` body `{ googleCourseId: string }`.

- [ ] **Step 1: Write the failing tests**

`semesterOf(new Date("2026-10-01")) === "WiSe26-27"`, `semesterOf(new Date("2027-01-15")) === "WiSe26-27"`, `semesterOf(new Date("2027-04-01")) === "SoSe27"`.

Domain test with `world()`: connect a user (stub Google client returning one course), sync, then `createCourse` creates a course titled after the Google course with the user as owner, and `googleStatus.courses[0].courseId` is that course. A second call rejects `already_linked`. An unknown id is `unknown_google_course`. A second user cannot create from the first user's mapping.

- [ ] **Step 2: Run to verify failure**

Run: `SERVER_TEST test/googleCourseCreate.test.ts` → FAIL (method missing).

- [ ] **Step 3: Move `semesterOf` into shared**

Copy the function from `apps/web/src/i18n/index.ts` into `packages/shared/src/index.ts`, export it, and in the web i18n import and re-export it (`export { semesterOf } from "@study/shared";`) so existing imports keep working.

- [ ] **Step 4: Implement `createCourse` in the domain**

Load the mapping by (`userId`, `googleCourseId`) → `notFound("unknown_google_course")`; `invalid("already_linked")` if `courseId`; `courses.create(userId, { title: name.slice(0, 200), semester: semesterOf() })`; update the mapping's `courseId`; return the course.

- [ ] **Step 5: Add the route**

`app.post("/api/integrations/google/courses", ...)` with a zod body, calling `who(request)` and the domain method.

- [ ] **Step 6: Run tests, typecheck, commit**

`SERVER_TEST ...`, `pnpm typecheck`, `pnpm test`, `node infra/scripts/ui-gate.mjs`.
Commit: `feat(server): create study courses from google classroom`

---

### Task 2: MCP tools

**Files:**
- Modify: `apps/server/src/mcp/server.ts`
- Test: `apps/server/test/mcp.test.ts`

**Interfaces:**
- Consumes: `services.googleClassroom.status(userId)` and `createCourse(userId, googleCourseId)` from Task 1.
- Produces: tools `list_google_courses` (read-only) and `create_course_from_google`.

- [ ] **Step 1: Write the failing MCP test**

In `mcp.test.ts`, with a stub Google client injected into the services (follow how other tests build services), call `list_google_courses` → returns the connected courses; call `create_course_from_google` with a course id → a course appears in `list_courses`. With no connection, `list_google_courses` returns a helpful "not connected" answer instead of an error.

- [ ] **Step 2: Run to verify failure** → unknown tool.

- [ ] **Step 3: Implement both tools**

`list_google_courses`: `services.googleClassroom.status(user)` → `{ connected, courses, availableCourses }` or `{ connected: false, hint: "Connect Google Classroom in Settings → Calendar first." }`.
`create_course_from_google`: `{ google_course_id: z.string().min(1) }` → `services.googleClassroom.createCourse(user, google_course_id)`.

- [ ] **Step 4: Run, typecheck, commit**

Commit: `feat(mcp): create courses from google classroom`

---

### Task 3: Settings UI and docs

**Files:**
- Modify: `apps/web/src/views/GoogleClassroomSettings.tsx`, `apps/web/src/i18n/en.ts`, `apps/web/src/i18n/de.ts`, `apps/web/src/lib/api.ts`
- Modify: `apps/docs/docs/users/google-classroom.mdx`
- Test: `apps/web/src/i18n/messages.test.ts`

**Interfaces:**
- Consumes: `POST /api/integrations/google/courses`.

- [ ] **Step 1: Write the failing i18n test**

Add the new keys (`createCourse`, `created`, plus any hint) to `messages.test.ts`'s required non-empty list.

- [ ] **Step 2: Run to verify failure** (`WEB_TEST src/i18n/messages.test.ts`).

- [ ] **Step 3: Add the client call and UI**

`api.googleCreateCourse(googleCourseId): Promise<Course>`; in each mapping row next to the Select, a small button (shown when `courseId` is null and `import`) that creates the course, reloads status, and shows a success chip. Handle errors with the existing Notice.

- [ ] **Step 4: Docs**

In `users/google-classroom.mdx`, under Matching your courses: if no Study Manager course fits, choose **Create course** and it is created with the current semester and mapped at once.

- [ ] **Step 5: Run checks, commit**

`WEB_TEST`, `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test`.
Commit: `feat(web): create courses from google classroom in settings`

## Final verification

- `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test`, docs build.
- E2E stack if time allows.
