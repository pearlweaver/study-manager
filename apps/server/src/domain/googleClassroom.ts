// The Google Classroom connection: OAuth lifecycle, mapping choices, sync and
// disconnect. Imported deadlines are ordinary deadline rows with a source tag.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { deadlineDraftSchema, semesterOf, type DeadlineDraft, type GoogleMappingDraft, type GoogleStatus } from "@study/shared";
import type { Db } from "../db/client.ts";
import {
  courses,
  courseMembers,
  deadlineDone,
  deadlines,
  files,
  googleConnections,
  googleCourseMappings,
  googleCoursework,
  googleOauthStates,
} from "../db/schema.ts";
import { requireRole, roleIn } from "./access.ts";
import type { coursesOf } from "./courses.ts";
import type { filesOf } from "./files.ts";
import { invalid, notFound } from "./errors.ts";
import { suggestCourse } from "./feeds.ts";
import type { GoogleClient, GoogleCoursework } from "./google/client.ts";
import { GoogleApiError } from "./google/client.ts";
import { courseworkDeadline, materialFileName } from "./googleCoursework.ts";
import { decryptToken, encryptToken } from "./google/tokens.ts";

const STATE_MINUTES = 10;
const DEFAULT_EXPIRY_SECONDS = 3600;
const REFRESH_SKEW_MS = 60_000;
const ERROR_MAX = 500;

export interface GoogleClassroomOptions {
  client: GoogleClient;
  clientId: string;
  clientSecret: string;
  siteUrl: string;
  appSecret: string;
  /** Creating a Study Manager course from a Google one goes through it. */
  courseService: ReturnType<typeof coursesOf>;
  /** Materials are imported as documents through it. */
  fileService: ReturnType<typeof filesOf>;
  filesDir: string;
}

/** What one sync did; `imported` counts the deadlines active afterwards. */
export interface GoogleSyncCounts {
  imported: number;
  removed: number;
}

export interface GoogleSyncSummary extends GoogleSyncCounts {
  connections: number;
  failed: number;
}

export function googleClassroomOf(db: Db, options: GoogleClassroomOptions) {
  const redirectUri = `${options.siteUrl}/api/integrations/google/callback`;
  const stateHash = (state: string) => createHash("sha256").update(state).digest("hex");
  const connectionOf = (userId: string) => db.query.googleConnections.findFirst({ where: eq(googleConnections.userId, userId) });
  const userCourses = (userId: string) => db
    .select({ id: courses.id, title: courses.title })
    .from(courseMembers)
    .innerJoin(courses, eq(courses.id, courseMembers.courseId))
    .where(and(eq(courseMembers.userId, userId), isNull(courses.deletedAt)))
    .orderBy(courses.title);
  const key = (googleCourseId: string, courseworkId: string) => JSON.stringify([googleCourseId, courseworkId]);
  const errorMessage = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)).slice(0, ERROR_MAX);
  const invalidGrant = (failure: unknown) => failure instanceof GoogleApiError && failure.code === "invalid_grant";
  const syncLockKey = (userId: string) => `google-classroom-sync:${userId}`;

  /**
   * Decrypt and, when needed, refresh under the same per-user lock as the
   * write phase: two near-expiry syncs must not spend one rotating token twice.
   */
  async function accessTokenFor(userId: string, connection: typeof googleConnections.$inferSelect): Promise<string> {
    if (connection.expiresAt.getTime() - REFRESH_SKEW_MS > Date.now()) {
      return decryptToken(connection.accessToken, options.appSecret);
    }
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${syncLockKey(userId)}))`);
      const [current] = await tx.select().from(googleConnections).where(eq(googleConnections.userId, userId));
      if (!current || current.status !== "active") throw new Error("google_connection_unavailable");
      // The first sync may have refreshed while we waited for the lock.
      if (current.expiresAt.getTime() - REFRESH_SKEW_MS > Date.now()) {
        return decryptToken(current.accessToken, options.appSecret);
      }
      const currentRefreshToken = decryptToken(current.refreshToken, options.appSecret);
      const tokens = await options.client.refresh(currentRefreshToken);
      const accessToken = tokens.accessToken;
      const nextRefreshToken = tokens.refreshToken ?? currentRefreshToken;
      await tx.update(googleConnections).set({
        accessToken: encryptToken(accessToken, options.appSecret),
        refreshToken: encryptToken(nextRefreshToken, options.appSecret),
        expiresAt: new Date(Date.now() + (tokens.expiresIn ?? DEFAULT_EXPIRY_SECONDS) * 1000),
        scope: tokens.scope ?? current.scope,
        updatedAt: new Date(),
      }).where(eq(googleConnections.userId, userId));
      return accessToken;
    });
  }

  /**
   * The files attached to coursework are downloaded and added to the mapped
   * course as documents. Only where the user may upload; a document already
   * there by name is not added again.
   */
  async function importMaterials(
    userId: string,
    accessToken: string,
    mappings: (typeof googleCourseMappings.$inferSelect)[],
    itemsByCourse: Map<string, GoogleCoursework[]>,
  ): Promise<void> {
    for (const mapping of mappings) {
      if (!mapping.import || !mapping.courseId) continue;
      const role = await roleIn(db, userId, mapping.courseId);
      if (role !== "editor" && role !== "owner") continue;
      const taken = new Set(
        (await db.select({ name: files.name }).from(files)
          .where(and(eq(files.courseId, mapping.courseId), isNull(files.deletedAt))))
          .map((row) => row.name),
      );
      for (const item of itemsByCourse.get(mapping.googleCourseId) ?? []) {
        for (const material of item.materials ?? []) {
          const drive = material.driveFile?.driveFile;
          if (!drive?.id) continue;
          const file = await options.client.downloadFile(accessToken, drive.id);
          const name = materialFileName(drive.title || file.name, file.mime);
          if (taken.has(name)) continue;
          const tempPath = join(options.filesDir, `.upload-${randomUUID()}`);
          await writeFile(tempPath, file.bytes);
          try {
            await options.fileService.upload(userId, mapping.courseId, "sonstiges", {
              tempPath,
              name,
              size: file.bytes.byteLength,
              mime: file.mime,
              sha256: createHash("sha256").update(file.bytes).digest("hex"),
            });
            taken.add(name);
          } catch (failure) {
            await rm(tempPath, { force: true });
            throw failure;
          }
        }
      }
    }
  }

  async function sync(userId: string): Promise<GoogleSyncCounts> {
    const connection = await connectionOf(userId);
    if (!connection || connection.status !== "active") return { imported: 0, removed: 0 };

    let accessToken: string;
    try {
      accessToken = await accessTokenFor(userId, connection);
    } catch (failure) {
      await db.update(googleConnections).set({
        ...(invalidGrant(failure) ? { status: "reconnect_required" } : {}),
        error: errorMessage(failure),
        updatedAt: new Date(),
      }).where(eq(googleConnections.userId, userId));
      // A failed refresh must never touch existing deadlines.
      return { imported: 0, removed: 0 };
    }

    try {
      const googleCourses = await options.client.listCourses(accessToken);
      const availableCourses = await userCourses(userId);
      for (const course of googleCourses) {
        const [existing] = await db.select().from(googleCourseMappings).where(and(
          eq(googleCourseMappings.userId, userId),
          eq(googleCourseMappings.googleCourseId, course.id),
        ));
        // A new Google course gets its Study Manager course at once: an
        // exactly named one is merged into, otherwise a new one is made.
        // Existing mappings keep whatever the user chose (course, private, skip).
        let courseId = existing?.courseId ?? null;
        if (!existing) {
          const name = (course.name.trim() || `Google course ${course.id}`).slice(0, 200);
          const match = availableCourses.find((candidate) => candidate.title.trim().toLowerCase() === name.toLowerCase());
          courseId = match?.id ?? (await options.courseService.create(userId, { title: name, semester: semesterOf() })).id;
          availableCourses.push({ id: courseId, title: name });
        }
        await db.insert(googleCourseMappings).values({
          userId,
          googleCourseId: course.id,
          googleCourseName: course.name,
          courseId,
          import: existing?.import ?? true,
        }).onConflictDoUpdate({
          target: [googleCourseMappings.userId, googleCourseMappings.googleCourseId],
          set: { googleCourseName: course.name },
        });
      }

      const mappings = await db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
      const courseById = new Map(googleCourses.map((course) => [course.id, course]));
      const planned = new Map<string, { googleCourseId: string; item: GoogleCoursework; draft: DeadlineDraft; submitted: boolean }>();
      const itemsByCourse = new Map<string, GoogleCoursework[]>();
      for (const mapping of mappings) {
        const course = courseById.get(mapping.googleCourseId);
        if (!mapping.import || !course) continue;
        const items = await options.client.listCoursework(accessToken, mapping.googleCourseId);
        itemsByCourse.set(mapping.googleCourseId, items);
        for (const item of items) {
          const draft = courseworkDeadline(item, course, mapping);
          if (!draft) continue;
          // A draft that fails validation must not be treated as vanished:
          // the existing deadline and its tick-off stay until Google is fixed.
          const parsed = deadlineDraftSchema.safeParse(draft);
          if (!parsed.success) {
            const details = parsed.error.issues.map((issue) => issue.message).join("; ");
            throw new Error(`Invalid Google Classroom coursework ${course.id}/${item.id}: ${details}`);
          }
          // Handed in means done; anything else leaves the deadline as it is,
          // so a tick the user set themselves is never removed.
          const submissions = await options.client.listSubmissions(accessToken, mapping.googleCourseId, item.id);
          const submitted = submissions.some((submission) => submission.state === "TURNED_IN" || submission.state === "RETURNED");
          planned.set(key(mapping.googleCourseId, item.id), {
            googleCourseId: mapping.googleCourseId,
            item,
            draft: parsed.data,
            submitted,
          });
        }
      }

      // Read the API completely before writing: a later Google failure must
      // not leave half the deadlines soft-deleted.
      const now = new Date();
      const counts = await db.transaction(async (tx) => {
        // Two syncs for one user may overlap (manual button plus the hourly
        // job). Serialize them and read the links only after taking the lock,
        // so the loser sees the winner's row instead of inserting a duplicate.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${syncLockKey(userId)}))`);
        const existingLinks = await tx.select().from(googleCoursework).where(eq(googleCoursework.userId, userId));
        const linkByKey = new Map(existingLinks.map((link): [string, typeof link] => [
          key(link.googleCourseId, link.courseworkId), link,
        ]));
        let imported = 0;
        let removed = 0;
        for (const [identity, plannedItem] of planned) {
          const { googleCourseId, item, draft } = plannedItem;
          const values = {
            courseId: draft.courseId,
            ownerId: draft.courseId ? null : userId,
            title: draft.title,
            allDay: draft.allDay,
            date: draft.allDay ? draft.date ?? null : null,
            startsAt: draft.allDay ? null : draft.startsAt ? new Date(draft.startsAt) : null,
            endsAt: draft.allDay || !draft.endsAt ? null : new Date(draft.endsAt),
            notes: draft.notes ?? null,
            source: "google_classroom",
            deletedAt: null,
            deletedBy: null,
            updatedAt: now,
          };
          const existing = linkByKey.get(identity);
          let deadlineId = existing?.deadlineId;
          if (deadlineId) {
            // Update in place: a new id would lose the user's tick-off.
            await tx.update(deadlines).set(values).where(eq(deadlines.id, deadlineId));
          } else {
            const [created] = await tx.insert(deadlines).values({ ...values, createdBy: userId }).returning();
            deadlineId = created!.id;
          }
          const linkValues = {
            userId,
            googleCourseId,
            courseworkId: item.id,
            deadlineId,
            title: item.title,
            dueAt: draft.allDay ? null : new Date(draft.startsAt!),
            url: item.alternateLink ?? null,
            googleUpdatedAt: item.updateTime ?? null,
          };
          await tx.insert(googleCoursework).values(linkValues).onConflictDoUpdate({
            target: [googleCoursework.userId, googleCoursework.googleCourseId, googleCoursework.courseworkId],
            set: {
              deadlineId,
              title: linkValues.title,
              dueAt: linkValues.dueAt,
              url: linkValues.url,
              googleUpdatedAt: linkValues.googleUpdatedAt,
            },
          });
          if (plannedItem.submitted) {
            await tx.insert(deadlineDone).values({ deadlineId, userId }).onConflictDoNothing();
          }
          imported++;
        }
        for (const link of existingLinks) {
          if (planned.has(key(link.googleCourseId, link.courseworkId))) continue;
          const [hidden] = await tx.update(deadlines)
            .set({ deletedAt: now, deletedBy: userId, updatedAt: now })
            .where(and(eq(deadlines.id, link.deadlineId), isNull(deadlines.deletedAt)))
            .returning({ id: deadlines.id });
          if (hidden) removed++;
        }
        await tx.update(googleConnections).set({ lastSyncedAt: now, error: null, updatedAt: now })
          .where(eq(googleConnections.userId, userId));
        return { imported, removed };
      });
      // Materials are files, not part of the deadline transaction: a failure
      // here is recorded but does not undo the imported deadlines.
      try {
        await importMaterials(userId, accessToken, mappings, itemsByCourse);
      } catch (failure) {
        await db.update(googleConnections).set({ error: errorMessage(failure), updatedAt: new Date() })
          .where(eq(googleConnections.userId, userId));
      }
      return counts;
    } catch (failure) {
      await db.update(googleConnections).set({ error: errorMessage(failure), updatedAt: new Date() })
        .where(eq(googleConnections.userId, userId));
      return { imported: 0, removed: 0 };
    }
  }

  async function syncAll(): Promise<GoogleSyncSummary> {
    const connections = await db.select({ userId: googleConnections.userId })
      .from(googleConnections)
      .where(eq(googleConnections.status, "active"));
    let imported = 0;
    let removed = 0;
    let failed = 0;
    // Sequential: one access token at a time, and an error cannot affect the next.
    for (const { userId } of connections) {
      try {
        const counts = await sync(userId);
        imported += counts.imported;
        removed += counts.removed;
        // `sync` records API failures on the connection instead of throwing.
        const [state] = await db.select({ error: googleConnections.error })
          .from(googleConnections)
          .where(eq(googleConnections.userId, userId));
        if (state?.error) failed++;
      } catch {
        failed++;
      }
    }
    return { connections: connections.length, imported, removed, failed };
  }

  return {
    async start(userId: string): Promise<{ url: string }> {
      const state = randomBytes(32).toString("base64url");
      await db.insert(googleOauthStates).values({
        stateHash: stateHash(state),
        userId,
        expiresAt: new Date(Date.now() + STATE_MINUTES * 60_000),
      });
      const connection = await connectionOf(userId);
      return { url: options.client.authorizeUrl(state, redirectUri, connection?.status === "reconnect_required") };
    },

    async callback(state: string, code: string): Promise<void> {
      if (!state) throw invalid("bad_state");
      const hash = stateHash(state);
      // Consume the state atomically: only one callback can claim the row.
      // Unknown, expired and replayed states are indistinguishable to callers.
      const [row] = await db.delete(googleOauthStates)
        .where(eq(googleOauthStates.stateHash, hash))
        .returning();
      if (!row || row.expiresAt.getTime() <= Date.now()) throw invalid("unknown_state");
      if (!code) throw invalid("google_denied");

      const tokens = await options.client.exchangeCode(code, redirectUri);
      const previous = await connectionOf(row.userId);
      if (!tokens.refreshToken && !previous) throw invalid("missing_refresh_token");
      const accessToken = encryptToken(tokens.accessToken, options.appSecret);
      const refreshToken = tokens.refreshToken
        ? encryptToken(tokens.refreshToken, options.appSecret)
        : previous!.refreshToken;
      const values = {
        accessToken,
        refreshToken,
        expiresAt: new Date(Date.now() + (tokens.expiresIn ?? DEFAULT_EXPIRY_SECONDS) * 1000),
        scope: tokens.scope ?? previous?.scope ?? "",
        status: "active",
        error: null,
      };
      await db.insert(googleConnections)
        .values({ userId: row.userId, ...values })
        // A fresh grant replaces tokens only; mappings, deadlines and done marks stay.
        .onConflictDoUpdate({ target: googleConnections.userId, set: { ...values, updatedAt: new Date() } });
      await sync(row.userId);
    },

    async status(userId: string): Promise<GoogleStatus> {
      const connection = await connectionOf(userId);
      const availableCourses = await userCourses(userId);
      const mappings = await db.select().from(googleCourseMappings)
        .where(eq(googleCourseMappings.userId, userId))
        .orderBy(googleCourseMappings.googleCourseName);
      const [count] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(googleCoursework)
        .innerJoin(deadlines, eq(deadlines.id, googleCoursework.deadlineId))
        .where(and(eq(googleCoursework.userId, userId), isNull(deadlines.deletedAt)));
      return {
        connected: !!connection,
        status: connection ? (connection.status as "active" | "reconnect_required") : null,
        lastSyncedAt: connection?.lastSyncedAt?.toISOString() ?? null,
        error: connection?.error ?? null,
        courses: mappings.map((mapping) => ({
          googleCourseId: mapping.googleCourseId,
          name: mapping.googleCourseName,
          courseId: mapping.courseId,
          import: mapping.import,
          suggestedCourseId: suggestCourse(mapping.googleCourseName, availableCourses),
        })),
        availableCourses,
        imported: count?.n ?? 0,
      };
    },

    /**
     * Makes the Study Manager course a Google course lacked and maps it, so
     * later Classroom deadlines land in it. The mapping is the user's, so a
     * Google course someone else mapped stays out of reach.
     */
    async createCourse(userId: string, googleCourseId: string) {
      const mapping = await db.query.googleCourseMappings.findFirst({
        where: and(eq(googleCourseMappings.userId, userId), eq(googleCourseMappings.googleCourseId, googleCourseId)),
      });
      if (!mapping) throw notFound("unknown_google_course");
      if (mapping.courseId) throw invalid("already_linked");
      const course = await options.courseService.create(userId, {
        title: mapping.googleCourseName.slice(0, 200),
        semester: semesterOf(),
      });
      await db
        .update(googleCourseMappings)
        .set({ courseId: course.id })
        .where(and(eq(googleCourseMappings.userId, userId), eq(googleCourseMappings.googleCourseId, googleCourseId)));
      return course;
    },

    async saveMappings(userId: string, drafts: GoogleMappingDraft[]): Promise<void> {
      // Check every subject before writing, so one forbidden course changes nothing.
      for (const draft of drafts) if (draft.courseId) await requireRole(db, userId, draft.courseId, "editor");
      for (const draft of drafts) {
        const [existing] = await db.select().from(googleCourseMappings).where(and(
          eq(googleCourseMappings.userId, userId),
          eq(googleCourseMappings.googleCourseId, draft.googleCourseId),
        ));
        let courseId = draft.courseId;
        if (draft.create) {
          const name = (existing?.googleCourseName ?? draft.googleCourseId).trim().slice(0, 200);
          const match = (await userCourses(userId)).find((course) => course.title.trim().toLowerCase() === name.toLowerCase());
          courseId = match?.id ?? (await options.courseService.create(userId, { title: name, semester: semesterOf() })).id;
        }
        await db.insert(googleCourseMappings).values({
          userId,
          googleCourseId: draft.googleCourseId,
          googleCourseName: existing?.googleCourseName ?? draft.googleCourseId,
          courseId,
          import: draft.import,
        }).onConflictDoUpdate({
          target: [googleCourseMappings.userId, googleCourseMappings.googleCourseId],
          set: { courseId, import: draft.import },
        });
      }
    },

    sync,
    syncAll,

    async disconnect(userId: string): Promise<void> {
      const connection = await connectionOf(userId);
      if (connection) {
        try {
          await options.client.revoke(decryptToken(connection.accessToken, options.appSecret));
        } catch {
          // Google may be offline; local cleanup must not depend on it.
        }
      }
      await db.delete(googleOauthStates).where(eq(googleOauthStates.userId, userId));
      await db.delete(googleCoursework).where(eq(googleCoursework.userId, userId));
      await db.delete(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
      await db.update(deadlines).set({ deletedAt: new Date(), deletedBy: userId }).where(and(
        eq(deadlines.createdBy, userId),
        eq(deadlines.source, "google_classroom"),
        isNull(deadlines.deletedAt),
      ));
      await db.delete(googleConnections).where(eq(googleConnections.userId, userId));
    },
  };
}
