// The OAuth lifecycle as the browser sees it: a public callback bound only by
// a single-use state, encrypted tokens, and cleanup that survives a revoke error.
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  deadlines,
  deadlineDone,
  googleConnections,
  googleCourseMappings,
  googleCoursework,
  googleOauthStates,
} from "../src/db/schema.ts";
import type { GoogleClient } from "../src/domain/google/client.ts";
import { decryptToken } from "../src/domain/google/tokens.ts";
import { buildApp } from "../src/http/app.ts";
import { wordEmbedder } from "../src/search/embedder.ts";
import { buildServices } from "../src/services.ts";
import { world } from "./support.ts";

const siteUrl = "https://study.test";
const redirectUri = `${siteUrl}/api/integrations/google/callback`;
const appSecret = "test-app-secret-at-least-32-characters";
const hash = (state: string) => createHash("sha256").update(state).digest("hex");
const headers = (userId: string) => ({ authorization: `Bearer user:${userId}` });

const revoked: string[] = [];
const client: GoogleClient = {
  authorizeUrl: vi.fn((state: string, uri: string, reconnect: boolean) =>
    `https://accounts.example.test/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(uri)}${reconnect ? "&prompt=consent" : ""}`),
  exchangeCode: vi.fn(async () => ({ accessToken: "access-plain", refreshToken: "refresh-plain", expiresIn: 3600, scope: "classroom" })),
  refresh: vi.fn(async () => ({ accessToken: "access-plain" })),
  listCourses: vi.fn(async () => []),
  listCoursework: vi.fn(async () => []),
  revoke: vi.fn(async (token: string) => {
    revoked.push(token);
  }),
  downloadFile: async () => ({ name: "Material", mime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) }),
  listSubmissions: async () => [],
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

const start = async (userId: string) => {
  const response = await app.inject({ url: "/api/integrations/google/start", headers: headers(userId) });
  expect(response.statusCode).toBe(200);
  const state = new URL(response.json<{ url: string }>().url).searchParams.get("state");
  expect(state).toBeTruthy();
  return state!;
};

const callback = (state: string, code = "code-1") =>
  app.inject({
    url: `/api/integrations/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
  });

it("starts OAuth with a single-use hashed state for the signed-in user", async () => {
  const userId = await w.user("Mira");
  const state = await start(userId);

  const [row] = await w.db.select().from(googleOauthStates).where(eq(googleOauthStates.stateHash, hash(state)));
  expect(row?.userId).toBe(userId);
  const remaining = row!.expiresAt.getTime() - Date.now();
  expect(remaining).toBeGreaterThan(9 * 60_000);
  expect(remaining).toBeLessThanOrEqual(10 * 60_000 + 1000);
  expect(client.authorizeUrl).toHaveBeenCalledWith(state, redirectUri, false);
  expect((await app.inject({ url: "/api/integrations/google/start" })).statusCode).toBe(401);
});

it("connects from a public callback and stores the tokens encrypted", async () => {
  const userId = await w.user("Jonas");
  const state = await start(userId);

  const response = await callback(state); // no Authorization header on purpose
  expect(response.statusCode).toBe(302);
  expect(response.headers.location).toBe(`${siteUrl}/einstellungen/kalender?google=connected`);

  const [connection] = await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId));
  expect(connection!.accessToken).not.toBe("access-plain");
  expect(decryptToken(connection!.accessToken, appSecret)).toBe("access-plain");
  expect(decryptToken(connection!.refreshToken, appSecret)).toBe("refresh-plain");
  expect(connection!.status).toBe("active");
  expect(client.exchangeCode).toHaveBeenCalledWith("code-1", redirectUri);
  expect((await app.inject({ url: "/api/integrations/google/status", headers: headers(userId) })).json()).toMatchObject({
    connected: true,
    status: "active",
  });
});

it("rejects replayed, unknown and expired states", async () => {
  const userId = await w.user("Sina");
  const state = await start(userId);
  expect((await callback(state)).statusCode).toBe(302);

  const replay = await callback(state);
  expect(replay.statusCode).toBe(400);
  expect(replay.json().code).toBe("unknown_state");

  const unknown = await callback("no-such-state");
  expect(unknown.statusCode).toBe(400);
  expect(unknown.json().code).toBe("unknown_state");

  const expired = "expired-state";
  await w.db.insert(googleOauthStates).values({ stateHash: hash(expired), userId, expiresAt: new Date(Date.now() - 60_000) });
  const old = await callback(expired);
  expect(old.statusCode).toBe(400);
  expect(old.json().code).toBe("unknown_state");
  expect(await w.db.select().from(googleOauthStates).where(eq(googleOauthStates.stateHash, hash(expired)))).toEqual([]);
});

it("consumes a state only once when two callbacks race", async () => {
  const userId = await w.user("Sina");
  const state = await start(userId);
  vi.mocked(client.exchangeCode).mockClear();

  const responses = await Promise.all([callback(state), callback(state)]);
  expect(responses.map((response) => response.statusCode).sort((a, b) => a - b)).toEqual([302, 400]);
  const rejected = responses.find((response) => response.statusCode === 400)!;
  expect(rejected.json().code).toBe("unknown_state");
  expect(client.exchangeCode).toHaveBeenCalledTimes(1);
  expect(await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId))).toHaveLength(1);
});

it("redirects a denied consent to the settings page with an error", async () => {
  const userId = await w.user("Ola");
  const state = await start(userId);

  const response = await app.inject({
    url: `/api/integrations/google/callback?state=${encodeURIComponent(state)}&error=access_denied`,
  });
  expect(response.statusCode).toBe(302);
  expect(response.headers.location).toBe(`${siteUrl}/einstellungen/kalender?google=error`);
  expect(await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId))).toEqual([]);
});

it("reports status, mappings, suggested courses and imported count", async () => {
  const userId = await w.user("Alex");
  const before = (await app.inject({ url: "/api/integrations/google/status", headers: headers(userId) })).json();
  expect(before).toEqual({
    connected: false,
    status: null,
    lastSyncedAt: null,
    error: null,
    courses: [],
    availableCourses: [],
    imported: 0,
  });

  const course = await w.services.courses.create(userId, { title: "Computer Vision", semester: "WiSe26-27" });
  await w.db.insert(googleCourseMappings).values({
    userId,
    googleCourseId: "g-cv",
    googleCourseName: "Computer Vision",
    courseId: course.id,
    import: true,
  });
  const mapped = (await app.inject({ url: "/api/integrations/google/status", headers: headers(userId) })).json<{
    availableCourses: { id: string; title: string }[];
    courses: { googleCourseId: string; name: string; courseId: string | null; import: boolean; suggestedCourseId: string | null }[];
    imported: number;
  }>();
  expect(mapped.availableCourses).toEqual([{ id: course.id, title: "Computer Vision" }]);
  expect(mapped.courses).toEqual([{
    googleCourseId: "g-cv",
    name: "Computer Vision",
    courseId: course.id,
    import: true,
    suggestedCourseId: course.id,
  }]);
  expect(mapped.imported).toBe(0);

  const state = await start(userId);
  await callback(state);
  expect((await app.inject({ url: "/api/integrations/google/status", headers: headers(userId) })).json()).toMatchObject({
    connected: true,
    status: "active",
  });
});

it("asks for consent again when the connection needs reconnecting", async () => {
  const userId = await w.user("Tom");
  const state = await start(userId);
  await callback(state);
  await w.db.update(googleConnections).set({ status: "reconnect_required" }).where(eq(googleConnections.userId, userId));

  await start(userId);
  expect(client.authorizeUrl).toHaveBeenLastCalledWith(expect.any(String), redirectUri, true);
});

it("creates the course when the mapping choice says so", async () => {
  const userId = await w.user("Nora");
  await app.inject({
    method: "POST",
    url: "/api/integrations/google/mappings",
    headers: headers(userId),
    payload: [{ googleCourseId: "g-1", courseId: null, import: true, create: true }],
  });
  const [row] = await w.db.select().from(googleCourseMappings).where(
    and(eq(googleCourseMappings.userId, userId), eq(googleCourseMappings.googleCourseId, "g-1")),
  );
  expect(row!.courseId).toBeTruthy();
  const course = await w.services.courses.get(userId, row!.courseId!);
  expect(course.role).toBe("owner");
});

it("saves mappings only to courses the user may edit", async () => {
  const userId = await w.user("Lena");
  const other = await w.user("Ola");
  const own = await w.services.courses.create(userId, { title: "Automatisierungstechnik", semester: "WiSe26-27" });
  const foreign = await w.services.courses.create(other, { title: "Mobile Robotics", semester: "WiSe26-27" });
  const viewed = await w.services.courses.create(other, { title: "Datenbanken", semester: "WiSe26-27" });
  await w.services.courses.acceptInvite(userId, (await w.services.courses.createInvite(other, viewed.id, "viewer")).token);

  const save = (courseId: string | null, importWork: boolean) =>
    app.inject({
      method: "POST",
      url: "/api/integrations/google/mappings",
      headers: headers(userId),
      payload: [{ googleCourseId: "g-1", courseId, import: importWork }],
    });

  expect((await save(own.id, true)).statusCode).toBe(200);
  const [row] = await w.db.select().from(googleCourseMappings).where(
    and(eq(googleCourseMappings.userId, userId), eq(googleCourseMappings.googleCourseId, "g-1")),
  );
  expect(row).toMatchObject({ courseId: own.id, import: true });

  expect((await save(null, false)).statusCode).toBe(200);
  const [updated] = await w.db.select().from(googleCourseMappings).where(
    and(eq(googleCourseMappings.userId, userId), eq(googleCourseMappings.googleCourseId, "g-1")),
  );
  expect(updated).toMatchObject({ courseId: null, import: false });

  expect((await save(foreign.id, true)).statusCode).toBe(404);
  expect((await save(viewed.id, true)).statusCode).toBe(403);
});

it("disconnects, soft-deleting imported deadlines but keeping done marks", async () => {
  const userId = await w.user("Alex");
  const state = await start(userId);
  await callback(state);
  await w.db.insert(googleCourseMappings).values({
    userId, googleCourseId: "g-1", googleCourseName: "Analysis", courseId: null, import: true,
  });
  await start(userId); // a pending state must go too
  const [imported] = await w.db.insert(deadlines).values({
    ownerId: userId, title: "Analysis: Blatt 1", allDay: true, date: "2026-12-01", source: "google_classroom", createdBy: userId,
  }).returning();
  await w.db.insert(googleCoursework).values({
    userId, googleCourseId: "g-1", courseworkId: "work-1", deadlineId: imported!.id, title: "Blatt 1",
  });
  await w.db.insert(deadlineDone).values({ deadlineId: imported!.id, userId });
  const [manual] = await w.db.insert(deadlines).values({
    ownerId: userId, title: "Private Aufgabe", allDay: true, date: "2026-12-02",
  }).returning();

  revoked.length = 0;
  const response = await app.inject({ method: "DELETE", url: "/api/integrations/google", headers: headers(userId) });
  expect(response.statusCode).toBe(200);
  expect(revoked).toEqual(["access-plain"]);
  expect(await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId))).toEqual([]);
  expect(await w.db.select().from(googleOauthStates).where(eq(googleOauthStates.userId, userId))).toEqual([]);
  expect(await w.db.select().from(googleCourseMappings).where(eq(googleCourseMappings.userId, userId))).toEqual([]);
  expect(await w.db.select().from(googleCoursework).where(eq(googleCoursework.userId, userId))).toEqual([]);
  const [gone] = await w.db.select().from(deadlines).where(eq(deadlines.id, imported!.id));
  expect(gone!.deletedAt).not.toBeNull();
  expect(await w.db.select().from(deadlineDone).where(eq(deadlineDone.deadlineId, imported!.id))).toHaveLength(1);
  const [kept] = await w.db.select().from(deadlines).where(eq(deadlines.id, manual!.id));
  expect(kept!.deletedAt).toBeNull();
});

it("cleans up locally even when revocation fails", async () => {
  const userId = await w.user("Jonas");
  const state = await start(userId);
  await callback(state);
  vi.mocked(client.revoke).mockRejectedValueOnce(new Error("Google offline"));

  const response = await app.inject({ method: "DELETE", url: "/api/integrations/google", headers: headers(userId) });
  expect(response.statusCode).toBe(200);
  expect(await w.db.select().from(googleConnections).where(eq(googleConnections.userId, userId))).toEqual([]);
});

it("exposes googleEnabled from the configured credentials", async () => {
  expect((await app.inject({ url: "/api/config" })).json()).toMatchObject({ googleEnabled: true });

  const bare = buildServices({
    db: w.db,
    accounts: w.accounts,
    authenticator: w.services.authenticator,
    filesDir: w.filesDir,
    siteUrl,
    embedder: wordEmbedder(),
  });
  expect(bare.googleEnabled).toBe(false);
  const bareApp = await buildApp(bare);
  expect((await bareApp.inject({ url: "/api/config" })).json()).toMatchObject({ googleEnabled: false });
  // Without credentials the integration is really off, not merely hidden.
  for (const route of [
    { method: "GET", url: "/api/integrations/google/start" },
    { method: "GET", url: "/api/integrations/google/status" },
    { method: "GET", url: "/api/integrations/google/callback?state=x&code=y" },
    { method: "POST", url: "/api/integrations/google/mappings" },
    { method: "POST", url: "/api/integrations/google/sync" },
    { method: "DELETE", url: "/api/integrations/google" },
  ] as const) {
    expect((await bareApp.inject(route)).statusCode).toBe(404);
  }
});
