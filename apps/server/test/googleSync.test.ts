// Hourly sync as the API sees it: course-keyed ids, idempotency, done marks,
// mapping changes and a token that can no longer be refreshed.
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  deadlines,
  deadlineDone,
  googleConnections,
  googleCourseMappings,
  googleCoursework,
} from "../src/db/schema.ts";
import {
  GoogleApiError,
  type GoogleClient,
  type GoogleCourse,
  type GoogleCoursework,
  type GoogleTokens,
} from "../src/domain/google/client.ts";
import { decryptToken } from "../src/domain/google/tokens.ts";
import { buildApp } from "../src/http/app.ts";
import { world } from "./support.ts";

const appSecret = "test-app-secret-at-least-32-characters";
const headers = (userId: string) => ({ authorization: `Bearer user:${userId}` });

const due = (day: number) => ({ year: 2026, month: 12, day });
const work = (courseId: string, id: string, title: string, day = 1): GoogleCoursework => ({
  id,
  courseId,
  title,
  dueDate: due(day),
  dueTime: { hours: 23, minutes: 59 },
  alternateLink: `https://classroom.example.test/c/${courseId}/a/${id}`,
});

let courses: GoogleCourse[] = [];
let workByCourse = new Map<string, GoogleCoursework[]>();
let refreshFailure: Error | null = null;
let refreshTokens: GoogleTokens | null = null;
let courseworkGate: Promise<void> | null = null;

const client: GoogleClient = {
  authorizeUrl: vi.fn((state: string) => `https://accounts.example.test/auth?state=${encodeURIComponent(state)}`),
  exchangeCode: vi.fn(async () => ({ accessToken: "access-plain", refreshToken: "refresh-plain", expiresIn: 3600 })),
  refresh: vi.fn(async () => {
    if (refreshFailure) throw refreshFailure;
    return refreshTokens ?? { accessToken: "access-refreshed", expiresIn: 3600 };
  }),
  listCourses: vi.fn(async () => courses),
  listCoursework: vi.fn(async (_accessToken: string, courseId: string) => {
    if (courseworkGate) await courseworkGate;
    return workByCourse.get(courseId) ?? [];
  }),
  revoke: vi.fn(async () => {}),
};

let w: Awaited<ReturnType<typeof world>>;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  w = await world({}, {
    googleClient: client,
    googleClientId: "test-client-id",
    googleClientSecret: "test-client-secret",
    appSecret,
  });
  app = await buildApp(w.services);
});
afterAll(() => w.close());

beforeEach(() => {
  courses = [];
  workByCourse = new Map();
  refreshFailure = null;
  refreshTokens = null;
  courseworkGate = null;
  vi.mocked(client.listCourses).mockClear();
  vi.mocked(client.listCoursework).mockClear();
  vi.mocked(client.refresh).mockClear();
});

const connect = async (name: string): Promise<string> => {
  const userId = await w.user(name);
  const started = await app.inject({ url: "/api/integrations/google/start", headers: headers(userId) });
  const state = new URL(started.json<{ url: string }>().url).searchParams.get("state")!;
  const callback = await app.inject({
    url: `/api/integrations/google/callback?state=${encodeURIComponent(state)}&code=code-sync`,
  });
  expect(callback.statusCode).toBe(302);
  return userId;
};

const imported = (userId: string) => w.db.select().from(deadlines)
  .where(and(eq(deadlines.createdBy, userId), eq(deadlines.source, "google_classroom")))
  .orderBy(deadlines.title);
const links = (userId: string) => w.db.select().from(googleCoursework).where(eq(googleCoursework.userId, userId));
const doneMarks = (deadlineId: string) => w.db.select().from(deadlineDone).where(eq(deadlineDone.deadlineId, deadlineId));

it("imports two courses whose coursework ids both are \"1\"", async () => {
  const userId = await connect("Mira");
  courses = [
    { id: "g-signals", name: "Signal Theory", timeZone: "Europe/Berlin" },
    { id: "g-control", name: "Control Systems", timeZone: "Europe/Berlin" },
  ];
  workByCourse.set("g-signals", [work("g-signals", "1", "Problem set A")]);
  workByCourse.set("g-control", [work("g-control", "1", "Problem set B", 2)]);

  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 2, removed: 0 });
  const rows = await imported(userId);
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  expect(rows.map((row) => row.title)).toEqual([
    "Control Systems: Problem set B",
    "Signal Theory: Problem set A",
  ]);
  expect((await links(userId)).map((link) => [link.googleCourseId, link.courseworkId]).sort()).toEqual([
    ["g-control", "1"],
    ["g-signals", "1"],
  ]);
});

it("imports idempotently and keeps a tick-off on the first deadline", async () => {
  const userId = await connect("Jonas");
  courses = [{ id: "g-idempotent", name: "Signals", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-idempotent", [work("g-idempotent", "w-1", "Homework")]);
  await w.services.googleClassroom.sync(userId);
  const [first] = await imported(userId);
  await w.services.planning.setDeadlineDone(userId, first!.id, true);

  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 1, removed: 0 });
  const rows = await imported(userId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.id).toBe(first!.id);
  expect(await links(userId)).toHaveLength(1);
  expect(await doneMarks(first!.id)).toHaveLength(1);
});

it("imports once when two syncs race on the same new coursework", async () => {
  const userId = await connect("Race");
  courses = [{ id: "g-race", name: "Race Course", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-race", [work("g-race", "w-race", "Shared sheet")]);
  let release!: () => void;
  courseworkGate = new Promise<void>((resolve) => { release = resolve; });

  const firstSync = w.services.googleClassroom.sync(userId);
  const secondSync = w.services.googleClassroom.sync(userId);
  // Both syncs reach the same fetch before either can write; releasing together
  // makes the stale-link race deterministic.
  await vi.waitFor(() => expect(client.listCoursework).toHaveBeenCalledTimes(2));
  release();

  const counts = await Promise.all([firstSync, secondSync]);
  expect(counts.map((count) => count.imported)).toEqual([1, 1]);
  const rows = await imported(userId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.deletedAt).toBeNull();
  expect(await links(userId)).toHaveLength(1);
});

it("repoints, hides and revives the same deadline when the mapping changes", async () => {
  const userId = await connect("Sina");
  const firstCourse = await w.services.courses.create(userId, { title: "Signals", semester: "WiSe26-27" });
  const secondCourse = await w.services.courses.create(userId, { title: "Control", semester: "WiSe26-27" });
  courses = [{ id: "g-mapped", name: "Signals and Control", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-mapped", [work("g-mapped", "w-1", "Homework")]);
  const save = (courseId: string | null, importWork: boolean) =>
    w.services.googleClassroom.saveMappings(userId, [{ googleCourseId: "g-mapped", courseId, import: importWork }]);

  await save(firstCourse.id, true);
  await w.services.googleClassroom.sync(userId);
  const [first] = await imported(userId);
  await w.services.planning.setDeadlineDone(userId, first!.id, true);
  expect(first!.courseId).toBe(firstCourse.id);

  await save(secondCourse.id, true);
  await w.services.googleClassroom.sync(userId);
  const [repointed] = await imported(userId);
  expect(repointed!.id).toBe(first!.id);
  expect(repointed!.courseId).toBe(secondCourse.id);

  await save(secondCourse.id, false);
  await w.services.googleClassroom.sync(userId);
  const [hidden] = await imported(userId);
  expect(hidden!.id).toBe(first!.id);
  expect(hidden!.deletedAt).not.toBeNull();

  await save(secondCourse.id, true);
  await w.services.googleClassroom.sync(userId);
  const [revived] = await imported(userId);
  expect(revived!.id).toBe(first!.id);
  expect(revived!.deletedAt).toBeNull();
  expect(revived!.courseId).toBe(secondCourse.id);
  expect(await doneMarks(first!.id)).toHaveLength(1);
  expect(await links(userId)).toHaveLength(1);
});

it("soft-deletes vanished coursework and revives the same row when it returns", async () => {
  const userId = await connect("Ola");
  courses = [{ id: "g-vanishing", name: "Thermodynamics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-vanishing", [work("g-vanishing", "w-1", "Sheet 1")]);
  await w.services.googleClassroom.sync(userId);
  const [first] = await imported(userId);

  workByCourse.set("g-vanishing", []);
  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 1 });
  const [hidden] = await imported(userId);
  expect(hidden!.id).toBe(first!.id);
  expect(hidden!.deletedAt).not.toBeNull();

  workByCourse.set("g-vanishing", [work("g-vanishing", "w-1", "Sheet 1")]);
  await w.services.googleClassroom.sync(userId);
  const [revived] = await imported(userId);
  expect(revived!.id).toBe(first!.id);
  expect(revived!.deletedAt).toBeNull();
  expect(await links(userId)).toHaveLength(1);
});

it("soft-deletes a deadline when its coursework loses its due date", async () => {
  const userId = await connect("Tom");
  courses = [{ id: "g-due", name: "Mechanics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-due", [work("g-due", "w-1", "Exercise 1")]);
  await w.services.googleClassroom.sync(userId);
  const [first] = await imported(userId);

  const undated = work("g-due", "w-1", "Exercise 1");
  delete undated.dueDate;
  workByCourse.set("g-due", [undated]);
  await w.services.googleClassroom.sync(userId);

  const [hidden] = await imported(userId);
  expect(hidden!.id).toBe(first!.id);
  expect(hidden!.deletedAt).not.toBeNull();
});

it("asks for reconnect on invalid_grant without touching imported deadlines", async () => {
  courses = [{ id: "g-expired", name: "Mathematics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-expired", [work("g-expired", "w-1", "Sheet 1")]);
  const userId = await connect("Lena");
  const [before] = await imported(userId);
  expect(before).toBeTruthy();
  await w.db.update(googleConnections)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(googleConnections.userId, userId));
  refreshFailure = new GoogleApiError(401, "invalid_grant");
  vi.mocked(client.listCourses).mockClear();

  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 0 });
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.status).toBe("reconnect_required");
  expect(connection!.error).toMatch(/invalid_grant/);
  expect(client.listCourses).not.toHaveBeenCalled();
  const [after] = await imported(userId);
  expect(after).toMatchObject({ id: before!.id, title: before!.title, deletedAt: null });
});

it("stores a rotated refresh token encrypted after a near-expiry refresh", async () => {
  const userId = await connect("Fiona");
  await w.db.update(googleConnections)
    .set({ expiresAt: new Date(Date.now() + 30_000) })
    .where(eq(googleConnections.userId, userId));
  refreshTokens = { accessToken: "access-rotated", refreshToken: "refresh-rotated", expiresIn: 7200 };

  await w.services.googleClassroom.sync(userId);
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(decryptToken(connection!.accessToken, appSecret)).toBe("access-rotated");
  expect(decryptToken(connection!.refreshToken, appSecret)).toBe("refresh-rotated");
});

it("rejects mapping a Google course to another user's subject", async () => {
  const userId = await w.user("Alex");
  const otherId = await w.user("Tamara");
  const foreign = await w.services.courses.create(otherId, { title: "Robotics", semester: "WiSe26-27" });

  await expect(w.services.googleClassroom.saveMappings(userId, [{
    googleCourseId: "g-foreign", courseId: foreign.id, import: true,
  }])).rejects.toMatchObject({ status: 404, code: "unknown_course" });
  expect(await w.db.select().from(googleCourseMappings).where(and(
    eq(googleCourseMappings.userId, userId),
    eq(googleCourseMappings.googleCourseId, "g-foreign"),
  ))).toHaveLength(0);
});

it("returns imported counts from the sync endpoint", async () => {
  const userId = await connect("Nora");
  courses = [{ id: "g-http", name: "Chemistry", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-http", [work("g-http", "w-1", "Lab report")]);
  vi.mocked(client.listCourses).mockClear();

  const response = await app.inject({ method: "POST", url: "/api/integrations/google/sync", headers: headers(userId) });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true, imported: 1, removed: 0 });
  expect(client.listCourses).toHaveBeenCalledTimes(1);
});
