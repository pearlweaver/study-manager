// Study notebooks: private workspaces that collect material from courses and
// notes and keep a conversation. The server never generates anything itself.
import { and, desc, eq, sql } from "drizzle-orm";
import {
  notebookMessageDraftSchema,
  type NotebookDetail,
  type NotebookMessageView,
  type NotebookSourceDraft,
  type NotebookSourceSummary,
  type NotebookSummary,
} from "@study/shared";
import type { Db } from "../db/client.ts";
import { courseNotes, courses, files, notebooks, notebookMessages, notebookSources, privateNotes } from "../db/schema.ts";
import { fileText } from "../search/search.ts";
import { requireRole } from "./access.ts";
import { invalid, notFound } from "./errors.ts";

/** Longer material is cut when it is imported. */
const SOURCE_MAX = 200_000;
const TITLE_MAX = 200;

const summaryOf = (notebook: typeof notebooks.$inferSelect, sourceCount: number, messageCount: number): NotebookSummary => ({
  id: notebook.id,
  title: notebook.title,
  sourceCount,
  messageCount,
  updatedAt: notebook.updatedAt.toISOString(),
});

const sourceView = (source: typeof notebookSources.$inferSelect): NotebookSourceSummary => ({
  id: source.id,
  kind: source.kind as NotebookSourceSummary["kind"],
  title: source.title,
  courseId: source.courseId,
  createdAt: source.createdAt.toISOString(),
});

const messageView = (message: typeof notebookMessages.$inferSelect): NotebookMessageView => ({
  id: message.id,
  role: message.role as NotebookMessageView["role"],
  content: message.content,
  createdAt: message.createdAt.toISOString(),
});

export function notebooksOf(db: Db, filesDir: string) {
  /** A notebook is only ever found through its owner; anyone else's does not exist. */
  const own = async (userId: string, notebookId: string) => {
    const notebook = await db.query.notebooks.findFirst({ where: and(eq(notebooks.id, notebookId), eq(notebooks.userId, userId)) });
    if (!notebook) throw notFound("unknown_notebook");
    return notebook;
  };

  const counts = async (notebookId: string) => {
    const [sources] = await db.select({ n: sql<number>`count(*)::int` }).from(notebookSources).where(eq(notebookSources.notebookId, notebookId));
    const [messages] = await db.select({ n: sql<number>`count(*)::int` }).from(notebookMessages).where(eq(notebookMessages.notebookId, notebookId));
    return { sourceCount: sources?.n ?? 0, messageCount: messages?.n ?? 0 };
  };

  const touch = (notebookId: string) => db.update(notebooks).set({ updatedAt: new Date() }).where(eq(notebooks.id, notebookId));

  const titleOf = (title: string) => {
    const clean = title.trim().slice(0, TITLE_MAX);
    if (!clean) throw invalid("missing_title");
    return clean;
  };

  /** Snapshot text for one import; returns what the source row needs. */
  const material = async (
    userId: string,
    draft: NotebookSourceDraft,
  ): Promise<{ kind: string; title: string; courseId: string | null; fileId: string | null; content: string }> => {
    if (draft.kind === "file") {
      const file = await db.query.files.findFirst({ where: eq(files.id, draft.fileId) });
      if (!file || file.deletedAt) throw notFound("unknown_file");
      await requireRole(db, userId, file.courseId, "viewer");
      const text = await fileText(filesDir, file);
      if (text === null) throw invalid("file_not_text");
      return { kind: "file", title: file.name, courseId: file.courseId, fileId: file.id, content: text.slice(0, SOURCE_MAX) };
    }
    if (draft.kind === "shared_note" || draft.kind === "private_note") {
      await requireRole(db, userId, draft.courseId, "viewer");
      const course = await db.query.courses.findFirst({ where: eq(courses.id, draft.courseId) });
      if (!course) throw notFound("unknown_course");
      const content =
        draft.kind === "shared_note"
          ? (await db.query.courseNotes.findFirst({ where: eq(courseNotes.courseId, draft.courseId) }))?.content ?? ""
          : (await db.query.privateNotes.findFirst({ where: and(eq(privateNotes.userId, userId), eq(privateNotes.courseId, draft.courseId)) }))?.content ?? "";
      if (!content.trim()) throw invalid("empty_source");
      return { kind: draft.kind, title: `${course.title} – ${draft.kind === "shared_note" ? "notes" : "private notes"}`, courseId: course.id, fileId: null, content: content.slice(0, SOURCE_MAX) };
    }
    const content = draft.content.trim().slice(0, SOURCE_MAX);
    if (!content) throw invalid("empty_source");
    return { kind: "text", title: draft.title.trim().slice(0, TITLE_MAX), courseId: null, fileId: null, content };
  };

  return {
    async list(userId: string): Promise<NotebookSummary[]> {
      const rows = await db
        .select({
          notebook: notebooks,
          sourceCount: sql<number>`count(distinct ${notebookSources.id})::int`,
          messageCount: sql<number>`count(distinct ${notebookMessages.id})::int`,
        })
        .from(notebooks)
        .leftJoin(notebookSources, eq(notebookSources.notebookId, notebooks.id))
        .leftJoin(notebookMessages, eq(notebookMessages.notebookId, notebooks.id))
        .where(eq(notebooks.userId, userId))
        .groupBy(notebooks.id)
        .orderBy(desc(notebooks.updatedAt));
      return rows.map((row) => summaryOf(row.notebook, row.sourceCount, row.messageCount));
    },

    async create(userId: string, title: string): Promise<NotebookSummary> {
      const [notebook] = await db.insert(notebooks).values({ userId, title: titleOf(title) }).returning();
      return summaryOf(notebook!, 0, 0);
    },

    async rename(userId: string, notebookId: string, title: string): Promise<NotebookSummary> {
      await own(userId, notebookId);
      const [notebook] = await db.update(notebooks).set({ title: titleOf(title), updatedAt: new Date() }).where(eq(notebooks.id, notebookId)).returning();
      const { sourceCount, messageCount } = await counts(notebookId);
      return summaryOf(notebook!, sourceCount, messageCount);
    },

    async remove(userId: string, notebookId: string): Promise<void> {
      await own(userId, notebookId);
      await db.delete(notebooks).where(eq(notebooks.id, notebookId));
    },

    async get(userId: string, notebookId: string): Promise<NotebookDetail> {
      const notebook = await own(userId, notebookId);
      const sources = await db.select().from(notebookSources).where(eq(notebookSources.notebookId, notebookId)).orderBy(notebookSources.createdAt);
      const messages = await db.select().from(notebookMessages).where(eq(notebookMessages.notebookId, notebookId)).orderBy(notebookMessages.createdAt);
      return {
        ...summaryOf(notebook, sources.length, messages.length),
        sources: sources.map((source) => ({ ...sourceView(source), content: source.content })),
        messages: messages.map(messageView),
      };
    },

    async addSource(userId: string, notebookId: string, draft: NotebookSourceDraft): Promise<NotebookSourceSummary> {
      await own(userId, notebookId);
      const importable = await material(userId, draft);
      const duplicate = await db.query.notebookSources.findFirst({
        where: and(
          eq(notebookSources.notebookId, notebookId),
          eq(notebookSources.kind, importable.kind),
          importable.fileId ? eq(notebookSources.fileId, importable.fileId) : importable.courseId ? eq(notebookSources.courseId, importable.courseId) : undefined,
        ),
      });
      if (duplicate) throw invalid("already_imported");
      const [source] = await db.insert(notebookSources).values({ notebookId, ...importable }).returning();
      await touch(notebookId);
      return sourceView(source!);
    },

    async removeSource(userId: string, notebookId: string, sourceId: string): Promise<void> {
      await own(userId, notebookId);
      const removed = await db.delete(notebookSources).where(and(eq(notebookSources.id, sourceId), eq(notebookSources.notebookId, notebookId))).returning({ id: notebookSources.id });
      if (removed.length === 0) throw notFound("unknown_source");
      await touch(notebookId);
    },

    async addMessage(userId: string, notebookId: string, draft: unknown): Promise<NotebookMessageView> {
      await own(userId, notebookId);
      const message = notebookMessageDraftSchema.parse(draft);
      const [row] = await db.insert(notebookMessages).values({ notebookId, ...message }).returning();
      await touch(notebookId);
      return messageView(row!);
    },

    async clearMessages(userId: string, notebookId: string): Promise<void> {
      await own(userId, notebookId);
      await db.delete(notebookMessages).where(eq(notebookMessages.notebookId, notebookId));
    },
  };
}
