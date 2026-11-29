// The Google Classroom connection: OAuth lifecycle, mapping choices and
// disconnect. Sync itself is filled in by the import task.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { GoogleMappingDraft, GoogleStatus } from "@study/shared";
import type { Db } from "../db/client.ts";
import {
  courses,
  courseMembers,
  deadlines,
  googleConnections,
  googleCourseMappings,
  googleCoursework,
  googleOauthStates,
} from "../db/schema.ts";
import { requireRole } from "./access.ts";
import { invalid } from "./errors.ts";
import { suggestCourse } from "./feeds.ts";
import type { GoogleClient } from "./google/client.ts";
import { decryptToken, encryptToken } from "./google/tokens.ts";

const STATE_MINUTES = 10;
const DEFAULT_EXPIRY_SECONDS = 3600;

export interface GoogleClassroomOptions {
  client: GoogleClient;
  clientId: string;
  clientSecret: string;
  siteUrl: string;
  appSecret: string;
}

export function googleClassroomOf(db: Db, options: GoogleClassroomOptions) {
  const redirectUri = `${options.siteUrl}/api/integrations/google/callback`;
  const stateHash = (state: string) => createHash("sha256").update(state).digest("hex");
  const connectionOf = (userId: string) => db.query.googleConnections.findFirst({ where: eq(googleConnections.userId, userId) });

  // Filled in by the sync task; the routes already need a stable method.
  async function sync(userId: string): Promise<void> {
    void userId;
  }

  async function syncAll(): Promise<void> {}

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
      const [row] = await db.select().from(googleOauthStates).where(eq(googleOauthStates.stateHash, hash));
      if (!row) throw invalid("unknown_state");
      // Single use: the state is gone before Google is called, even on failure.
      await db.delete(googleOauthStates).where(eq(googleOauthStates.stateHash, hash));
      if (row.expiresAt.getTime() <= Date.now()) throw invalid("bad_state");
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
      const availableCourses = await db
        .select({ id: courses.id, title: courses.title })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        .where(and(eq(courseMembers.userId, userId), isNull(courses.deletedAt)))
        .orderBy(courses.title);
      const mappings = await db.select().from(googleCourseMappings)
        .where(eq(googleCourseMappings.userId, userId))
        .orderBy(googleCourseMappings.googleCourseName);
      const [count] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(googleCoursework)
        .where(eq(googleCoursework.userId, userId));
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

    async saveMappings(userId: string, drafts: GoogleMappingDraft[]): Promise<void> {
      // Check every subject before writing, so one forbidden course changes nothing.
      for (const draft of drafts) if (draft.courseId) await requireRole(db, userId, draft.courseId, "editor");
      for (const draft of drafts) {
        const [existing] = await db.select().from(googleCourseMappings).where(and(
          eq(googleCourseMappings.userId, userId),
          eq(googleCourseMappings.googleCourseId, draft.googleCourseId),
        ));
        await db.insert(googleCourseMappings).values({
          userId,
          googleCourseId: draft.googleCourseId,
          googleCourseName: existing?.googleCourseName ?? draft.googleCourseId,
          courseId: draft.courseId,
          import: draft.import,
        }).onConflictDoUpdate({
          target: [googleCourseMappings.userId, googleCourseMappings.googleCourseId],
          set: { courseId: draft.courseId, import: draft.import },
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
