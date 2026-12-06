// Subjects and who is in them.
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { COLORS, courseDraftSchema, type CourseDraft, type CourseRole, type Locale } from "@study/shared";
import type { Db } from "../db/client.ts";
import { courseInvites, courseMembers, courses, files, googleCourseMappings, modules, profiles } from "../db/schema.ts";
import { requireRole } from "./access.ts";
import { changes, record } from "./activity.ts";
import { invalid, notFound } from "./errors.ts";

export interface CourseView {
  id: string;
  title: string;
  number: string | null;
  credits: number | null;
  semester: string;
  moduleId: string | null;
  role: CourseRole;
  color: string | null;
  memberCount: number;
  /** The language of what is written into the course. */
  locale: Locale;
}

export interface MemberView {
  userId: string;
  displayName: string;
  email: string;
  role: CourseRole;
  joinedAt: string;
}

/** Days an invitation link stays valid. */
const INVITE_DAYS = 14;

/** How long a deleted course can be restored before it is purged. */
export const COURSE_TRASH_DAYS = 30;

export function coursesOf(db: Db, filesDir: string) {
  const view = async (userId: string, courseIds?: string[]): Promise<CourseView[]> => {
    const rows = await db
      .select({
        id: courses.id,
        title: courses.title,
        number: courses.number,
        credits: courses.credits,
        semester: courses.semester,
        moduleId: courses.moduleId,
        locale: courses.locale,
        role: courseMembers.role,
        color: courseMembers.color,
        memberCount: sql<number>`(select count(*)::int from ${courseMembers} m where m.course_id = ${courses.id})`,
      })
      .from(courseMembers)
      .innerJoin(courses, eq(courses.id, courseMembers.courseId))
      .where(
        and(
          eq(courseMembers.userId, userId),
          isNull(courses.deletedAt),
          courseIds ? inArray(courses.id, courseIds) : undefined,
        ),
      )
      .orderBy(sql`${courses.semester} desc`, courses.title);
    return rows;
  };

  const ownerCount = async (courseId: string, tx: Pick<Db, "select"> = db) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(courseMembers)
      .where(and(eq(courseMembers.courseId, courseId), eq(courseMembers.role, "owner")))
      .then((rows) => rows[0]?.n ?? 0);

  /** Hold the memberships steady while checking whether this is the last owner. */
  const lockMembers = (tx: Pick<Db, "execute">, courseId: string) => tx.execute(sql`select 1 from course_members where course_id = ${courseId} for update`);

  const nameOf = async (userId: string) =>
    (await db.query.profiles.findFirst({ where: eq(profiles.id, userId) }))?.displayName ?? "";

  return {
    list: (userId: string) => view(userId),

    async get(userId: string, courseId: string): Promise<CourseView> {
      await requireRole(db, userId, courseId, "viewer");
      const [course] = await view(userId, [courseId]);
      return course!;
    },

    async create(userId: string, draft: CourseDraft): Promise<CourseView> {
      const data = courseDraftSchema.parse(draft);
      let { title, number, credits } = data;
      if (data.moduleId) {
        const module = await db.query.modules.findFirst({ where: eq(modules.id, data.moduleId) });
        if (!module) throw notFound("unknown_module");
        title = module.title;
        number = module.number;
        credits = module.credits;
      }
      // The course speaks its creator's language, also when Claude creates it.
      const creator = await db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
      const [course] = await db
        .insert(courses)
        .values({
          title,
          number: number ?? null,
          credits: credits ?? null,
          semester: data.semester,
          moduleId: data.moduleId ?? null,
          createdBy: userId,
          locale: creator?.locale ?? "en",
        })
        .returning();
      await db.insert(courseMembers).values({ courseId: course!.id, userId, role: "owner" });
      await record(db, { courseId: course!.id, actorId: userId, action: "course.created", subjectId: course!.id, subject: title, details: { semester: data.semester } });
      return this.get(userId, course!.id);
    },

    async update(userId: string, courseId: string, change: { title?: string; semester?: string; credits?: number | null }) {
      await requireRole(db, userId, courseId, "owner");
      if (change.semester && !/^(WiSe\d{2}-\d{2}|SoSe\d{2})$/.test(change.semester)) throw invalid("invalid_semester");
      const before = (await db.query.courses.findFirst({ where: eq(courses.id, courseId) }))!;
      const diff = changes(before, { title: change.title?.trim() || undefined, semester: change.semester, credits: change.credits });
      if (Object.keys(diff).length > 0) {
        await record(db, { courseId, actorId: userId, action: "course.changed", subjectId: courseId, subject: change.title?.trim() || before.title, details: diff });
      }
      await db
        .update(courses)
        .set({
          ...(change.title?.trim() && { title: change.title.trim() }),
          ...(change.semester && { semester: change.semester }),
          ...(change.credits !== undefined && { credits: change.credits }),
        })
        .where(eq(courses.id, courseId));
    },

    /** Each member picks their own colour for a subject. */
    async setColor(userId: string, courseId: string, color: string | null) {
      await requireRole(db, userId, courseId, "viewer");
      if (color && !(COLORS as readonly string[]).includes(color)) throw invalid("invalid_color");
      await db
        .update(courseMembers)
        .set({ color })
        .where(and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, userId)));
    },

    /** Deletes the subject for everyone; only an owner may. Restorable for 30 days. */
    async remove(userId: string, courseId: string) {
      await requireRole(db, userId, courseId, "owner");
      const [course] = await db.update(courses).set({ deletedAt: new Date() }).where(eq(courses.id, courseId)).returning();
      // A Classroom mapping must not keep pointing into the trash; it becomes
      // private (or stays skipped) and can be mapped again after a restore.
      await db.update(googleCourseMappings).set({ courseId: null }).where(eq(googleCourseMappings.courseId, courseId));
      await record(db, { courseId, actorId: userId, action: "course.deleted", subjectId: courseId, subject: course!.title });
    },

    /** Deleted courses the user owns and may restore, newest first. */
    async trash(userId: string): Promise<{ id: string; title: string; deletedAt: string }[]> {
      const rows = await db
        .select({ id: courses.id, title: courses.title, deletedAt: courses.deletedAt })
        .from(courses)
        .innerJoin(courseMembers, eq(courseMembers.courseId, courses.id))
        .where(and(eq(courseMembers.userId, userId), eq(courseMembers.role, "owner"), isNotNull(courses.deletedAt)))
        .orderBy(desc(courses.deletedAt));
      return rows.map((row) => ({ id: row.id, title: row.title, deletedAt: row.deletedAt!.toISOString() }));
    },

    /** Brings a deleted course back for its members; only an owner may. */
    async restore(userId: string, courseId: string) {
      // Deliberately without the deleted filter: the course is in the trash.
      const [member] = await db
        .select({ id: courses.id, title: courses.title })
        .from(courses)
        .innerJoin(courseMembers, eq(courseMembers.courseId, courses.id))
        .where(and(eq(courses.id, courseId), eq(courseMembers.userId, userId), eq(courseMembers.role, "owner"), isNotNull(courses.deletedAt)));
      if (!member) throw notFound("unknown_course");
      await db.update(courses).set({ deletedAt: null }).where(eq(courses.id, courseId));
      await record(db, { courseId, actorId: userId, action: "course.restored", subjectId: courseId, subject: member.title });
    },

    /** Physically removes courses deleted more than `days` ago, files included. */
    async purge(days = COURSE_TRASH_DAYS): Promise<number> {
      const cutoff = new Date(Date.now() - days * 86_400_000);
      const old = await db
        .select({ id: courses.id })
        .from(courses)
        .where(and(isNotNull(courses.deletedAt), lt(courses.deletedAt, cutoff)));
      for (const { id } of old) {
        const stored = await db.select({ path: files.path }).from(files).where(eq(files.courseId, id));
        for (const file of stored) await rm(join(filesDir, file.path), { force: true });
        // Cascades documents, deadlines, notes, decks, recordings, members and activity.
        await db.delete(courses).where(eq(courses.id, id));
      }
      return old.length;
    },

    async members(userId: string, courseId: string): Promise<MemberView[]> {
      await requireRole(db, userId, courseId, "viewer");
      const rows = await db
        .select({
          userId: courseMembers.userId,
          displayName: profiles.displayName,
          email: profiles.email,
          role: courseMembers.role,
          joinedAt: courseMembers.joinedAt,
        })
        .from(courseMembers)
        .innerJoin(profiles, eq(profiles.id, courseMembers.userId))
        .where(eq(courseMembers.courseId, courseId))
        .orderBy(courseMembers.joinedAt);
      return rows.map((r) => ({ ...r, joinedAt: r.joinedAt.toISOString() }));
    },

    async setRole(userId: string, courseId: string, memberId: string, role: CourseRole) {
      await requireRole(db, userId, courseId, "owner");
      const previous = await db.transaction(async (tx) => {
        await lockMembers(tx, courseId);
        const member = await tx.query.courseMembers.findFirst({
          where: and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, memberId)),
        });
        if (!member) throw notFound("unknown_member");
        if (member.role === "owner" && role !== "owner" && (await ownerCount(courseId, tx)) <= 1) {
          throw invalid("last_owner");
        }
        await tx
          .update(courseMembers)
          .set({ role })
          .where(and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, memberId)));
        return member.role;
      });
      if (previous !== role) {
        await record(db, { courseId, actorId: userId, action: "member.role", subjectId: memberId, subject: await nameOf(memberId), details: { role: [previous, role] } });
      }
    },

    /** Owners remove members; anyone may leave, except the last owner. */
    async removeMember(userId: string, courseId: string, memberId: string) {
      if (memberId === userId) await requireRole(db, userId, courseId, "viewer");
      else await requireRole(db, userId, courseId, "owner");
      await db.transaction(async (tx) => {
        await lockMembers(tx, courseId);
        const member = await tx.query.courseMembers.findFirst({
          where: and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, memberId)),
        });
        if (!member) throw notFound("unknown_member");
        if (member.role === "owner" && (await ownerCount(courseId, tx)) <= 1) throw invalid("last_owner");
        await tx.delete(courseMembers).where(and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, memberId)));
      });
      await record(db, {
        courseId,
        actorId: userId,
        action: memberId === userId ? "member.left" : "member.removed",
        subjectId: memberId,
        subject: await nameOf(memberId),
      });
    },

    async createInvite(userId: string, courseId: string, role: CourseRole = "editor"): Promise<{ token: string; expiresAt: string }> {
      await requireRole(db, userId, courseId, "owner");
      const token = randomBytes(18).toString("base64url");
      const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
      await db.insert(courseInvites).values({ token, courseId, role, createdBy: userId, expiresAt });
      return { token, expiresAt: expiresAt.toISOString() };
    },

    /** What an invitation leads to, shown before accepting it. */
    async invitation(token: string) {
      const row = await db
        .select({ courseId: courses.id, title: courses.title, semester: courses.semester, role: courseInvites.role })
        .from(courseInvites)
        .innerJoin(courses, eq(courses.id, courseInvites.courseId))
        .where(and(eq(courseInvites.token, token), gt(courseInvites.expiresAt, new Date()), isNull(courses.deletedAt)))
        .then((rows) => rows[0]);
      if (!row) throw notFound("invite_invalid");
      return row;
    },

    async acceptInvite(userId: string, token: string): Promise<CourseView> {
      const invite = await this.invitation(token);
      const joined = await db.insert(courseMembers).values({ courseId: invite.courseId, userId, role: invite.role }).onConflictDoNothing().returning();
      if (joined.length > 0) {
        await record(db, { courseId: invite.courseId, actorId: userId, action: "member.joined", subjectId: userId, subject: await nameOf(userId), details: { role: invite.role } });
      }
      return this.get(userId, invite.courseId);
    },
  };
}
