# Design: Create courses from Google Classroom

Date: 2026-12-06
Branch: `feat/google-classroom-deadlines` (the Google Classroom work)

## Intent and why

The Classroom connection already imports deadlines and maps Google courses to
existing Study Manager courses. A student whose Classroom course has no Study
Manager counterpart had to leave the settings, create the course by hand, come
back and map it. They asked to create the course directly from Classroom, and
that Claude can do the same through MCP.

## Goals

- One action per Google course in the settings: create the matching Study
  Manager course and map it at once.
- MCP tools so the user's Claude can list the connected Google courses and
  create one as a Study Manager course.
- The created course is a normal course: the creator is its owner, the semester
  is the current one, and every later Classroom deadline for that course lands
  in it.

## Non-goals

- Importing Classroom materials, rosters, teachers or grades.
- Creating from archived/inactive Google courses (only what the sync lists).
- Deleting or renaming the Study Manager course when the Google course goes.
- An OAuth flow through MCP (connecting needs a browser; Claude may only use an
  existing connection).

## Anti-goals

- A duplicate course when the Google course is already mapped.
- A course created without its owner membership.
- Creating a course for another user's connection or mapping.

## Constraints

- Permissions in the domain (`apps/server/src/domain`), not only the UI.
- `courseDraftSchema` needs a semester; the semester helper currently lives in
  `apps/web/src/i18n/index.ts` (`semesterOf`). Move it into `@study/shared` and
  import it from both web and server, so WiSe/SoSe rules stay in one place.
- Titles come from Google (up to 300 chars); `courseDraftSchema` caps at 200, so
  trim the title to fit.

## The design

1. Shared: `semesterOf(date)` moves to `packages/shared/src/index.ts`; the web
   i18n re-exports it so existing imports keep working.
2. Domain `googleClassroom.createCourse(userId, googleCourseId)`:
   - Loads the user's mapping; `notFound("unknown_google_course")` if absent.
   - If `mapping.courseId` is set: `invalid("already_linked")`.
   - Creates the course through `services.courses.create` with the Google
     course name (trimmed to 200) and the current semester; then sets
     `mapping.courseId` (keeping `import`).
   - Returns the course view.
3. HTTP: `POST /api/integrations/google/courses` with
   `{ googleCourseId: string }` (zod), registered with the other Google routes.
4. MCP tools (in `apps/server/src/mcp/server.ts`):
   - `list_google_courses` (read-only): connected Google courses with mapping
     state and suggestions, or a note that no Classroom account is connected.
   - `create_course_from_google` (write): `{ google_course_id }` → the new course;
     the description says it creates a shared course and maps it, and to ask the
     user before if unsure.
5. Web (`GoogleClassroomSettings.tsx`): each unmapped Google course gets a
   "Create course" button that calls the API, reloads the status and shows the
   new mapping. Strings in `en.ts` and `de.ts`.
6. Docs: the user page gets a sentence about creating a course from Classroom;
   the admin page is unchanged.

## Tests

- Domain/HTTP (`googleAuth.test.ts` or `googleSync.test.ts`): creates a course
  with owner membership and maps it; second call returns `already_linked`;
  unknown Google course is 404; another user's mapping is not reachable.
- Shared: a `semesterOf` unit test with the WiSe/SoSe boundary dates.
- MCP (`mcp.test.ts`): both tools appear and create a course.
- Web: i18n parity covers the new strings.

## Decisions left to the builder

- Exact button placement and copy; follow the existing settings section.
- Whether `list_google_courses` reuses `status()` verbatim (it should, minus
  the HTML-only fields).
