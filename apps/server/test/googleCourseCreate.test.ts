// Turning a connected Google Classroom course into a Study Manager course,
// from the API and with the rights of the signed-in user.
import { expect, it } from "vitest";
import type { GoogleClient } from "../src/domain/google/client.ts";
import { buildApp } from "../src/http/app.ts";
import { world } from "./support.ts";

const appSecret = "test-app-secret-at-least-32-characters";
const headers = (userId: string) => ({ authorization: `Bearer user:${userId}` });

const client: GoogleClient = {
  authorizeUrl: (state: string) => `https://accounts.example.test/auth?state=${encodeURIComponent(state)}`,
  exchangeCode: async () => ({ accessToken: "access-plain", refreshToken: "refresh-plain", expiresIn: 3600 }),
  refresh: async () => ({ accessToken: "access-refreshed", expiresIn: 3600 }),
  listCourses: async () => [{ id: "g-1", name: "Analysis 1", timeZone: "Europe/Berlin" }],
  listCoursework: async () => [],
  revoke: async () => {},
  downloadFile: async () => ({ name: "Material", mime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) }),
  listSubmissions: async () => [],
};

async function connected() {
  const w = await world({}, { googleClient: client, googleClientId: "test-client-id", googleClientSecret: "test-client-secret", appSecret });
  const app = await buildApp(w.services);
  const first = await w.user("Mira");
  const second = await w.user("Jonas");
  // The browser round trip: start gives the state, the callback connects and syncs.
  const start = await app.inject({ url: "/api/integrations/google/start", headers: headers(first) });
  const state = new URL(start.json<{ url: string }>().url).searchParams.get("state")!;
  const callback = await app.inject({ url: `/api/integrations/google/callback?state=${state}&code=code-1` });
  expect(callback.statusCode).toBe(302);
  return { w, app, first, second };
}

it("creates a course from a Google course, maps it and rejects repeats", async () => {
  const { w, app, first } = await connected();
  try {
    // The sync already made a course; set it private to try the explicit create.
    await w.services.googleClassroom.saveMappings(first, [{ googleCourseId: "g-1", courseId: null, import: true }]);
    const created = await app.inject({ method: "POST", url: "/api/integrations/google/courses", headers: headers(first), payload: { googleCourseId: "g-1" } });
    expect(created.statusCode).toBe(200);
    const course = created.json<{ id: string; title: string; role: string; semester: string }>();
    expect(course.title).toBe("Analysis 1");
    expect(course.role).toBe("owner");
    expect(course.semester).toMatch(/^(WiSe|SoSe)\d{2}/);
    const status = (await app.inject({ url: "/api/integrations/google/status", headers: headers(first) })).json<{ courses: { courseId: string | null }[] }>();
    expect(status.courses[0]!.courseId).toBe(course.id);

    const again = await app.inject({ method: "POST", url: "/api/integrations/google/courses", headers: headers(first), payload: { googleCourseId: "g-1" } });
    expect(again.json<{ code: string }>().code).toBe("already_linked");
  } finally {
    await w.close();
  }
});

it("does not reach another user's Classroom mapping", async () => {
  const { w, app, first, second } = await connected();
  try {
    await app.inject({ method: "POST", url: "/api/integrations/google/courses", headers: headers(first), payload: { googleCourseId: "g-1" } });
    const foreign = await app.inject({ method: "POST", url: "/api/integrations/google/courses", headers: headers(second), payload: { googleCourseId: "g-1" } });
    expect(foreign.json<{ code: string }>().code).toBe("unknown_google_course");
    const unknown = await app.inject({ method: "POST", url: "/api/integrations/google/courses", headers: headers(first), payload: { googleCourseId: "nope" } });
    expect(unknown.json<{ code: string }>().code).toBe("unknown_google_course");
  } finally {
    await w.close();
  }
});
