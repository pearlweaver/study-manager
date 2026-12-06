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
let refreshGate: Promise<void> | null = null;
let refreshCalls = 0;
let courseworkGate: Promise<void> | null = null;
/** Submission state by coursework id, as Google reports it. */
let submitted = new Map<string, string>();

const client: GoogleClient = {
  authorizeUrl: vi.fn((state: string) => `https://accounts.example.test/auth?state=${encodeURIComponent(state)}`),
  exchangeCode: vi.fn(async () => ({ accessToken: "access-plain", refreshToken: "refresh-plain", expiresIn: 3600 })),
  refresh: vi.fn(async () => {
    if (refreshFailure) throw refreshFailure;
    refreshCalls++;
    if (refreshGate) await refreshGate;
    return refreshTokens ?? { accessToken: "access-refreshed", expiresIn: 3600 };
  }),
  listCourses: vi.fn(async () => courses),
  listCoursework: vi.fn(async (_accessToken: string, courseId: string) => {
    if (courseworkGate) await courseworkGate;
    return workByCourse.get(courseId) ?? [];
  }),
  revoke: vi.fn(async () => {}),
  listSubmissions: vi.fn(async (_accessToken: string, _courseId: string, courseworkId: string) => {
    const state = submitted.get(courseworkId);
    return state ? [{ id: `sub-${courseworkId}`, courseId: _courseId, courseWorkId: courseworkId, state }] : [];
  }),
  downloadFile: vi.fn(async () => ({ name: "Skript Kapitel 1", mime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) })),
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
  refreshGate = null;
  refreshCalls = 0;
  courseworkGate = null;
  submitted = new Map();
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
  // Both Google courses now have their own Study Manager course, so the
  // titles no longer carry the Google course name (that is only for private).
  expect(rows.map((row) => row.title)).toEqual(["Problem set A", "Problem set B"]);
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
  const statusCount = async () => (await w.services.googleClassroom.status(userId)).imported;
  expect(await statusCount()).toBe(1);

  workByCourse.set("g-vanishing", []);
  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 1 });
  const [hidden] = await imported(userId);
  expect(hidden!.id).toBe(first!.id);
  expect(hidden!.deletedAt).not.toBeNull();
  expect(await statusCount()).toBe(0);

  workByCourse.set("g-vanishing", [work("g-vanishing", "w-1", "Sheet 1")]);
  await w.services.googleClassroom.sync(userId);
  expect(await statusCount()).toBe(1);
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

it("keeps imported deadlines read-only for course editors but tickable", async () => {
  const owner = await connect("MiraReadonly");
  const editor = await w.user("JonasReadonly");
  const course = await w.services.courses.create(owner, { title: "Signal Theory", semester: "WiSe26-27" });
  await w.services.courses.acceptInvite(editor, (await w.services.courses.createInvite(owner, course.id)).token);
  courses = [{ id: "g-readonly", name: "Signal Theory", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-readonly", [work("g-readonly", "w-1", "Read-only sheet")]);
  await w.services.googleClassroom.saveMappings(owner, [{
    googleCourseId: "g-readonly", courseId: course.id, import: true,
  }]);
  await w.services.googleClassroom.sync(owner);
  const [row] = await imported(owner);
  expect(row!.courseId).toBe(course.id);

  // The interface gets the same answer through the view as through permissions.
  expect((await w.services.planning.deadlines(owner, { courseId: course.id })).map((d) => d.editable)).toEqual([false]);
  expect((await w.services.planning.deadlines(editor, { courseId: course.id })).map((d) => d.editable)).toEqual([false]);
  const draft = { courseId: course.id, title: "Changed", allDay: true, date: "2026-12-02" };
  await expect(w.services.planning.updateDeadline(owner, row!.id, draft))
    .rejects.toMatchObject({ status: 403, code: "read_only_deadline" });
  await expect(w.services.planning.updateDeadline(editor, row!.id, draft))
    .rejects.toMatchObject({ status: 403, code: "read_only_deadline" });
  await expect(w.services.planning.deleteDeadline(editor, row!.id))
    .rejects.toMatchObject({ status: 403, code: "read_only_deadline" });

  const put = await app.inject({ method: "PUT", url: `/api/deadlines/${row!.id}`, headers: headers(editor), payload: draft });
  expect(put.statusCode).toBe(403);
  expect(put.json().code).toBe("read_only_deadline");
  const del = await app.inject({ method: "DELETE", url: `/api/deadlines/${row!.id}`, headers: headers(editor) });
  expect(del.statusCode).toBe(403);
  expect(del.json().code).toBe("read_only_deadline");

  const done = await app.inject({
    method: "PUT", url: `/api/deadlines/${row!.id}/done`, headers: headers(editor), payload: { done: true },
  });
  expect(done.statusCode).toBe(200);
  expect(done.json()).toMatchObject({ id: row!.id, done: true });
  expect(await doneMarks(row!.id)).toHaveLength(1);
  expect((await imported(owner))[0]).toMatchObject({ title: "Read-only sheet", deletedAt: null });
});

it("keeps imported deadlines and tick-offs when Google sends malformed JSON", async () => {
  const userId = await connect("NoraMalformed");
  courses = [{ id: "g-malformed", name: "Chemistry", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-malformed", [work("g-malformed", "w-1", "Lab report")]);
  await w.services.googleClassroom.sync(userId);
  const [before] = await imported(userId);
  await w.services.planning.setDeadlineDone(userId, before!.id, true);

  // The HTTP client turns a malformed 200 into this typed error before sync
  // sees any data; treating it as an empty page used to delete every link.
  vi.mocked(client.listCourses).mockRejectedValueOnce(
    new GoogleApiError(200, "invalid_json_response", "Google API returned malformed JSON"),
  );
  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 0 });

  const [after] = await imported(userId);
  expect(after).toMatchObject({ id: before!.id, title: before!.title, deletedAt: null });
  expect(await doneMarks(before!.id)).toHaveLength(1);
  expect(await links(userId)).toHaveLength(1);
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.error).toMatch(/malformed JSON/);
});

it("keeps an imported deadline when its coursework no longer validates", async () => {
  const userId = await connect("UteInvalid");
  courses = [{ id: "g-invalid", name: "Mechanics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-invalid", [work("g-invalid", "w-1", "Exercise 1")]);
  await w.services.googleClassroom.sync(userId);
  const [before] = await imported(userId);
  await w.services.planning.setDeadlineDone(userId, before!.id, true);

  const blankTitle = work("g-invalid", "w-1", "   ");
  workByCourse.set("g-invalid", [blankTitle]);
  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 0 });

  expect((await imported(userId))[0]).toMatchObject({ id: before!.id, deletedAt: null });
  expect(await doneMarks(before!.id)).toHaveLength(1);
  expect(await links(userId)).toHaveLength(1);
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.error).toMatch(/Invalid Google Classroom coursework/);
});

it("records a corrupt access token on the connection without touching deadlines", async () => {
  const userId = await connect("TomCorrupt");
  courses = [{ id: "g-corrupt", name: "Optics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-corrupt", [work("g-corrupt", "w-1", "Sheet 1")]);
  await w.services.googleClassroom.sync(userId);
  const [before] = await imported(userId);
  await w.services.planning.setDeadlineDone(userId, before!.id, true);
  await w.db.update(googleConnections).set({ accessToken: "corrupt" }).where(eq(googleConnections.userId, userId));
  vi.mocked(client.listCourses).mockClear();

  expect(await w.services.googleClassroom.sync(userId)).toEqual({ imported: 0, removed: 0 });
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.status).toBe("active");
  expect(connection!.error).toBeTruthy();
  expect(client.listCourses).not.toHaveBeenCalled();
  expect((await imported(userId))[0]).toMatchObject({ id: before!.id, deletedAt: null });
  expect(await doneMarks(before!.id)).toHaveLength(1);
});

it("refreshes a near-expiry token only once when two syncs race", async () => {
  const userId = await connect("LenaRace");
  courses = [{ id: "g-refresh-race", name: "Mathematics", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-refresh-race", [work("g-refresh-race", "w-1", "Shared sheet")]);
  await w.services.googleClassroom.sync(userId);
  await w.db.update(googleConnections)
    .set({ expiresAt: new Date(Date.now() + 30_000) })
    .where(eq(googleConnections.userId, userId));
  refreshTokens = { accessToken: "access-rotated", refreshToken: "refresh-rotated", expiresIn: 7200 };
  let release!: () => void;
  refreshGate = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(client.listCourses).mockClear();

  const first = w.services.googleClassroom.sync(userId);
  const second = w.services.googleClassroom.sync(userId);
  await vi.waitFor(() => expect(refreshCalls).toBe(1));
  release();
  const counts = await Promise.all([first, second]);

  expect(refreshCalls).toBe(1);
  expect(counts.map((count) => count.imported)).toEqual([1, 1]);
  expect(client.listCourses).toHaveBeenCalledTimes(2);
  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.status).toBe("active");
  expect(connection!.error).toBeNull();
  expect(decryptToken(connection!.refreshToken, appSecret)).toBe("refresh-rotated");
  expect(await imported(userId)).toHaveLength(1);
});

it("creates a Study Manager course for a new Classroom course and maps it", async () => {
  const userId = await connect("MiraAuto");
  courses = [{ id: "g-auto", name: "Numerical Methods", timeZone: "Europe/Berlin" }];
  await w.services.googleClassroom.sync(userId);

  const created = (await w.services.courses.list(userId)).filter((course) => course.title === "Numerical Methods");
  expect(created).toHaveLength(1);
  expect(created[0]!.role).toBe("owner");
  const [mapping] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
  expect(mapping!.courseId).toBe(created[0]!.id);
});

it("merges into an exactly named existing course instead of creating a second one", async () => {
  const userId = await connect("MiraMerge");
  const existing = await w.services.courses.create(userId, { title: "Numerical Methods", semester: "WiSe26-27" });
  courses = [{ id: "g-merge", name: "numerical methods", timeZone: "Europe/Berlin" }];
  await w.services.googleClassroom.sync(userId);

  expect((await w.services.courses.list(userId)).filter((course) => course.title.toLowerCase() === "numerical methods")).toHaveLength(1);
  const [mapping] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
  expect(mapping!.courseId).toBe(existing.id);
});

it("keeps a deliberately skipped course skipped", async () => {
  const userId = await connect("MiraSkip");
  courses = [{ id: "g-skip", name: "Optimisation", timeZone: "Europe/Berlin" }];
  await w.services.googleClassroom.sync(userId);
  const before = (await w.services.courses.list(userId)).length;
  await w.services.googleClassroom.saveMappings(userId, [{ googleCourseId: "g-skip", courseId: null, import: false }]);
  await w.services.googleClassroom.sync(userId);

  expect((await w.services.courses.list(userId)).length).toBe(before);
  const [mapping] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
  expect(mapping!.import).toBe(false);
});

it("imports the files attached to coursework into the course, once", async () => {
  const userId = await connect("MiraMaterial");
  courses = [{ id: "g-material", name: "Materials Course", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-material", [{
    ...work("g-material", "m-1", "Reading", 1),
    materials: [
      // The shape Google sends: the Drive file sits inside driveFile, with a share mode.
      { driveFile: { driveFile: { id: "drive-1", title: "Skript Kapitel 1", alternateLink: "https://drive.example.test/file/1" }, shareMode: "VIEW" } },
      { link: { title: "Artikel", url: "https://example.org/article" } },
    ],
  }]);
  await w.services.googleClassroom.sync(userId);

  const course = (await w.services.courses.list(userId)).find((c) => c.title === "Materials Course")!;
  const documents = (await w.services.files.list(userId, course.id)).filter((file) => file.folder === "sonstiges");
  expect(documents).toHaveLength(1);
  expect(documents[0]).toMatchObject({ name: "Skript Kapitel 1.pdf", mime: "application/pdf" });

  await w.services.googleClassroom.sync(userId);
  expect((await w.services.files.list(userId, course.id)).filter((file) => file.folder === "sonstiges")).toHaveLength(1);
});

it("creates a course from a mapping choice and merges a same-named one", async () => {
  const userId = await connect("MiraChoice");
  courses = [{ id: "g-choice", name: "Statistics", timeZone: "Europe/Berlin" }];
  await w.services.googleClassroom.sync(userId);
  const first = (await w.services.courses.list(userId)).find((course) => course.title === "Statistics")!;
  await w.services.googleClassroom.saveMappings(userId, [{ googleCourseId: "g-choice", courseId: null, import: false }]);

  await w.services.googleClassroom.saveMappings(userId, [{ googleCourseId: "g-choice", courseId: null, import: true, create: true }]);
  expect((await w.services.courses.list(userId)).filter((course) => course.title === "Statistics")).toHaveLength(1);
  const [mapping] = await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId));
  expect(mapping!.courseId).toBe(first.id);
  expect(mapping!.import).toBe(true);
});

it("marks a deadline done when the assignment is submitted and never unmarks it", async () => {
  const userId = await connect("MiraSubmit");
  courses = [{ id: "g-submit", name: "Submitted Course", timeZone: "Europe/Berlin" }];
  workByCourse.set("g-submit", [work("g-submit", "s-1", "Sheet 1"), work("g-submit", "s-2", "Sheet 2")]);
  submitted.set("s-1", "TURNED_IN");
  await w.services.googleClassroom.sync(userId);

  const rows = await imported(userId);
  const sheet1 = rows.find((row) => row.title === "Sheet 1")!;
  const sheet2 = rows.find((row) => row.title === "Sheet 2")!;
  expect(await doneMarks(sheet1.id)).toHaveLength(1);
  expect(await doneMarks(sheet2.id)).toHaveLength(0);

  // A tick the user set themselves survives while nothing was submitted.
  await w.services.planning.setDeadlineDone(userId, sheet2.id, true);
  await w.services.googleClassroom.sync(userId);
  expect(await doneMarks(sheet2.id)).toHaveLength(1);
});
