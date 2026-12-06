# Design: Course deletion with restore and purge

Date: 2026-12-06
Branch: `feat/google-classroom-deadlines`

## Intent and why

Deleting a course only sets `courses.deleted_at`: the course and all its data stay
in the database and on disk forever, there is no way back, and a Google Classroom
mapping keeps pointing at the invisible course. The student asked whether deletion
works properly, and chose to add a restore and a 30-day purge.

## Goals

- Deleting still hides the course for everyone at once.
- An owner can see their deleted courses and restore one.
- Courses deleted more than 30 days ago are physically removed, including their files on disk.
- Deleting a course detaches its Google Classroom mapping so the mapping never points at a hidden course.

## Non-goals

- Per-member undelete or a full audit trail of the purge.
- Restoring the Google Classroom mapping (it is re-chosen after a restore).
- Changing who may delete (owners only) or leave (everyone else).

## Anti-goals

- Purging a course deleted less than 30 days ago (restore must still be possible).
- Leaving files of purged courses on disk.
- Letting a member who is not an owner restore a course.
- Deleting a course whose trash entry belongs to someone else.

## Constraints

- No migration: `courses.deleted_at` exists; a purge needs no new column.
- Permissions in the domain (`apps/server/src/domain`).
- The purge runs in the existing `trash-purge` pg-boss job at 3:45 (no new schedule).
- Files on disk are removed before the row (the row cascades everything else).
- Activity entries of the course cascade with it; that loss is accepted for a purge.

## Approaches considered

1. **Purge in the course domain (chosen).** `courses.purge(days)` finds old deleted
   courses, unlinks their files, deletes the rows; the existing trash-purge job
   calls it. Keeps course data lifetime in one place and is easy to test.
2. **A separate course-purge job.** Clearer in the log, but another pg-boss
   wiring and a second schedule for the same nightly cleanup. Rejected.
3. **No purge, only restore.** Simplest, but disk and database keep growing.
   Rejected by the student.

## The design

1. `coursesOf(db, filesDir)` (filesDir is new, from the service options):
   - `trash(userId)`: deleted courses where the user is an owner still
     (`id`, `title`, `deletedAt`), newest first.
   - `restore(userId, courseId)`: owner membership is checked without the
     `deleted_at` filter; sets `deletedAt` to null and records `course.restored`.
   - `purge(days = 30)`: for each course with `deleted_at < now - 30 days`,
     unlink every file path in `files` (force), then delete the course row
     (cascades documents, deadlines, notes, decks, recordings, memberships,
     activity). Returns the number purged.
   - `remove` additionally sets `google_course_mappings.course_id` to null for
     this course, so the mapping becomes private/skip instead of pointing into
     the trash.
2. Routes: `GET /api/courses/trash`, `POST /api/courses/:id/restore`.
3. The `trash-purge` job calls `services.courses.purge()` and logs its count.
4. Web: on the *Courses* page a "Deleted courses" section (owners only, hidden
   when empty) with title, deletion date, "Deleted after 30 days" hint and a
   Restore button; strings in English and German.
5. Docs: the user page on courses and the admin operations page (what the
   nightly job removes).

## Tests

- Domain: delete → trash lists it for its owner, not for others; restore brings
  it back with its members; a non-owner cannot restore; purge removes a course
  deleted 31 days ago including its files on disk, keeps one deleted today.
- Classroom: deleting a course sets its mapping's `course_id` to null.
- HTTP: trash and restore routes; 404 for another user.
- Web: i18n parity for the new strings.
- Scheduler: the trash-purge handler calls the course purge.

## Decisions left to the builder

- Exact wording and where the trash section sits on the page (below the
  semesters, as a page section).
