// Deleting a course keeps it restorable for 30 days, then it is purged with its files.
import { eq } from "drizzle-orm";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { courses, files, googleCourseMappings } from "../src/db/schema.ts";
import type { GoogleClient } from "../src/domain/google/client.ts";
import { buildApp } from "../src/http/app.ts";
import { world } from "./support.ts";

const headers = (userId: string) => ({ authorization: `Bearer user:${userId}` });

it("keeps a deleted course in the owner's trash, shows it by route and restores it", async () => {
  const w = await world();
  try {
    const mira = await w.user("Mira");
    const jonas = await w.user("Jonas");
    const course = await w.services.courses.create(mira, { title: "Analysis 1", semester: "WiSe26-27" });
    await w.services.courses.remove(mira, course.id);
    const app = await buildApp(w.services);

    expect(await w.services.courses.list(mira)).toEqual([]);
    const trash = await app.inject({ url: "/api/courses/trash", headers: headers(mira) });
    expect(trash.json<{ title: string }[]>().map((entry) => entry.title)).toEqual(["Analysis 1"]);
    expect((await app.inject({ url: "/api/courses/trash", headers: headers(jonas) })).json()).toEqual([]);

    const restored = await app.inject({ method: "POST", url: `/api/courses/${course.id}/restore`, headers: headers(mira) });
    expect(restored.statusCode).toBe(200);
    expect((await w.services.courses.list(mira)).map((c) => c.id)).toEqual([course.id]);
    expect(await w.services.courses.trash(mira)).toEqual([]);
  } finally {
    await w.close();
  }
});

it("does not let a non-owner restore", async () => {
  const w = await world();
  try {
    const mira = await w.user("Mira");
    const jonas = await w.user("Jonas");
    const course = await w.services.courses.create(mira, { title: "Analysis 1", semester: "WiSe26-27" });
    await w.services.courses.remove(mira, course.id);
    await expect(w.services.courses.restore(jonas, course.id)).rejects.toMatchObject({ code: "unknown_course" });
  } finally {
    await w.close();
  }
});

it("purges courses deleted more than 30 days ago with their files, keeps fresh ones", async () => {
  const w = await world();
  try {
    const mira = await w.user("Mira");
    const old = await w.services.courses.create(mira, { title: "Old", semester: "SoSe26" });
    const uploaded = await w.services.files.upload(mira, old.id, "skripte", await w.upload("Skript.md", "# Alt", "text/markdown"));
    const [stored] = await w.db.select({ path: files.path }).from(files).where(eq(files.id, uploaded.id));
    await w.services.courses.remove(mira, old.id);
    await w.db.update(courses).set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(courses.id, old.id));

    const fresh = await w.services.courses.create(mira, { title: "Fresh", semester: "WiSe26-27" });
    await w.services.courses.remove(mira, fresh.id);

    expect(await w.services.courses.purge()).toBe(1);
    expect(existsSync(join(w.filesDir, stored!.path))).toBe(false);
    expect(await w.db.select().from(courses).where(eq(courses.id, old.id))).toEqual([]);
    expect((await w.services.courses.trash(mira)).map((c) => c.id)).toEqual([fresh.id]);
  } finally {
    await w.close();
  }
});

it("detaches the classroom mapping when its course is deleted", async () => {
  const client: GoogleClient = {
    authorizeUrl: (state: string) => `https://accounts.example.test/auth?state=${encodeURIComponent(state)}`,
    exchangeCode: async () => ({ accessToken: "access-plain", refreshToken: "refresh-plain", expiresIn: 3600 }),
    refresh: async () => ({ accessToken: "access-refreshed", expiresIn: 3600 }),
    listCourses: async () => [{ id: "g-detach", name: "Detach Course", timeZone: "Europe/Berlin" }],
    listCoursework: async () => [],
    revoke: async () => {},
    downloadFile: async () => ({ name: "Material", mime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) }),
  listSubmissions: async () => [],
  };
  const w = await world({}, { googleClient: client, googleClientId: "test-client-id", googleClientSecret: "test-client-secret", appSecret: "test-app-secret-at-least-32-characters" });
  try {
    const mira = await w.user("Mira");
    const app = await buildApp(w.services);
    const start = await app.inject({ url: "/api/integrations/google/start", headers: headers(mira) });
    const state = new URL(start.json<{ url: string }>().url).searchParams.get("state")!;
    await app.inject({ url: `/api/integrations/google/callback?state=${state}&code=code-1` });

    const [mapping] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, mira));
    expect(mapping!.courseId).toBeTruthy();
    await w.services.courses.remove(mira, mapping!.courseId!);
    const [after] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, mira));
    expect(after!.courseId).toBeNull();
  } finally {
    await w.close();
  }
});
