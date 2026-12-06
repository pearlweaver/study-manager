import { expect, it, vi } from "vitest";
import { googleClient } from "../src/domain/google/client.ts";

const redirectUri = "https://study.test/api/integrations/google/callback";
const coursesScope = "https://www.googleapis.com/auth/classroom.courses.readonly";
const courseworkScope = "https://www.googleapis.com/auth/classroom.coursework.me";
const driveScope = "https://www.googleapis.com/auth/drive.readonly";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

it("builds an authorization URL with offline access and exactly the Classroom scopes", () => {
  const client = googleClient("test-id", "test-secret");
  const url = client.authorizeUrl("state-1", redirectUri, false);
  expect(url).toContain("https://accounts.google.com/o/oauth2/v2/auth?");
  expect(url).toContain("client_id=test-id");
  expect(url).toContain("access_type=offline");
  expect(url).toContain("state=state-1");
  expect(url).toContain(`redirect_uri=${encodeURIComponent(redirectUri)}`);
  expect(url).toContain(encodeURIComponent(coursesScope));
  expect(url).toContain(encodeURIComponent(courseworkScope));
  // Exact list: the broader coursework scope is a prefix of the read-only one.
  expect(new URL(url).searchParams.get("scope")?.split(" ")).toEqual([coursesScope, courseworkScope, driveScope]);
  expect(url).not.toContain("prompt=");
  expect(client.authorizeUrl("state-1", redirectUri, true)).toContain("prompt=consent");
});

it("follows nextPageToken with a bearer token on every courses request", async () => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, headers: init?.headers as Record<string, string> });
    return String(url).includes("pageToken=page-2")
      ? jsonResponse({ courses: [{ id: "course-2", name: "Physics", timeZone: "Europe/Berlin" }] })
      : jsonResponse({
        courses: [{ id: "course-1", name: "Math", timeZone: "Europe/Berlin" }],
        nextPageToken: "page-2",
      });
  }) as unknown as typeof fetch;

  const courses = await googleClient("test-id", "test-secret", fetchImpl).listCourses("token");

  expect(courses.map((course) => course.id)).toEqual(["course-1", "course-2"]);
  expect(requests.map((request) => request.url)).toEqual([
    "https://classroom.googleapis.com/v1/courses?courseStates=ACTIVE",
    "https://classroom.googleapis.com/v1/courses?courseStates=ACTIVE&pageToken=page-2",
  ]);
  expect(requests.every((request) => request.headers.Authorization === "Bearer token")).toBe(true);
});

it("posts the stored refresh token to the token endpoint", async () => {
  const mock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    jsonResponse({ access_token: "new-access", expires_in: 3600 }));

  const tokens = await googleClient("test-id", "test-secret", mock as unknown as typeof fetch).refresh("stored-refresh");

  expect(tokens).toEqual({ accessToken: "new-access", expiresIn: 3600 });
  const [url, init] = mock.mock.calls[0]!;
  expect(url).toBe("https://oauth2.googleapis.com/token");
  expect(init?.method).toBe("POST");
  const body = new URLSearchParams(String(init?.body));
  expect(body.get("grant_type")).toBe("refresh_token");
  expect(body.get("refresh_token")).toBe("stored-refresh");
});

it("exchanges codes, lists coursework, submissions and revokes at the fixed endpoints", async () => {
  const mock = vi.fn(async (url: string | URL | Request) => {
    const target = String(url);
    if (target === "https://oauth2.googleapis.com/token") {
      return jsonResponse({ access_token: "exchanged", refresh_token: "fresh-refresh" });
    }
    if (target === "https://oauth2.googleapis.com/revoke") return jsonResponse({});
    if (target.includes("/studentSubmissions")) {
      return jsonResponse({ studentSubmissions: [{ id: "sub-1", courseId: "course/1", courseWorkId: "work-1", state: "TURNED_IN" }] });
    }
    return jsonResponse({ courseWork: [{ id: "work-1", courseId: "course/1", title: "Exercise 1" }] });
  });
  const client = googleClient("test-id", "test-secret", mock as unknown as typeof fetch);

  expect(await client.exchangeCode("code-1", redirectUri)).toEqual({
    accessToken: "exchanged",
    refreshToken: "fresh-refresh",
  });
  expect(await client.listCoursework("token", "course/1")).toEqual([
    { id: "work-1", courseId: "course/1", title: "Exercise 1" },
  ]);
  expect(mock.mock.calls[1]![0]).toBe(
    "https://classroom.googleapis.com/v1/courses/course%2F1/courseWork?courseWorkStates=PUBLISHED",
  );
  expect(await client.listSubmissions("token", "course/1", "work-1")).toEqual([
    { id: "sub-1", courseId: "course/1", courseWorkId: "work-1", state: "TURNED_IN" },
  ]);
  expect(mock.mock.calls[2]![0]).toBe(
    "https://classroom.googleapis.com/v1/courses/course%2F1/courseWork/work-1/studentSubmissions?userId=me",
  );
  expect(await client.revoke("token")).toBeUndefined();
  expect(mock.mock.calls[3]![0]).toBe("https://oauth2.googleapis.com/revoke");
});

it("rejects a token response without an access token", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ refresh_token: "fresh-refresh" })) as unknown as typeof fetch;

  await expect(googleClient("test-id", "test-secret", fetchImpl).refresh("stored-refresh"))
    .rejects.toMatchObject({ status: 502, code: "missing_access_token", message: expect.stringContaining("access token") });
});

it("rejects a response larger than the fetch size cap before parsing it", async () => {
  const cap = 10 * 1024 * 1024; // same limit as fetchPublicText
  const oversized = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let chunk = 0; chunk <= cap / (1024 * 1024); chunk++) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      }
      controller.close();
    },
  }), { status: 200 });
  const fetchImpl = vi.fn(async () => oversized) as unknown as typeof fetch;

  await expect(googleClient("test-id", "test-secret", fetchImpl).listCourses("token"))
    .rejects.toMatchObject({ status: 413, code: "response_too_large" });
});

it("keeps invalid_grant recognizable on an API error", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400)) as unknown as typeof fetch;

  await expect(googleClient("test-id", "test-secret", fetchImpl).refresh("old-refresh"))
    .rejects.toMatchObject({ status: 400, code: "invalid_grant" });
});

it("rejects malformed successful JSON instead of treating it as an empty page", async () => {
  const fetchImpl = vi.fn(async () => new Response("{not json", { status: 200 })) as unknown as typeof fetch;
  const client = googleClient("test-id", "test-secret", fetchImpl);

  await expect(client.listCourses("token"))
    .rejects.toMatchObject({ status: 502, code: "invalid_json_response" });
  await expect(client.listCoursework("token", "course-1"))
    .rejects.toMatchObject({ status: 502, code: "invalid_json_response" });
  await expect(client.refresh("refresh-1"))
    .rejects.toMatchObject({ status: 502, code: "invalid_json_response" });
});

it("takes an omitted list array as an empty page, as Google sends it", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;
  const client = googleClient("test-id", "test-secret", fetchImpl);

  await expect(client.listCourses("token")).resolves.toEqual([]);
  await expect(client.listCoursework("token", "course-1")).resolves.toEqual([]);
});

it("rejects a list that is present but not an array", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ courses: "nope" })) as unknown as typeof fetch;
  const client = googleClient("test-id", "test-secret", fetchImpl);

  await expect(client.listCourses("token"))
    .rejects.toMatchObject({ status: 502, code: "invalid_json_response", message: expect.stringContaining("courses") });
});

it("accepts an empty revoke body but not an empty list response", async () => {
  const fetchImpl = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
  const client = googleClient("test-id", "test-secret", fetchImpl);

  await expect(client.revoke("token")).resolves.toBeUndefined();
  await expect(client.listCourses("token"))
    .rejects.toMatchObject({ status: 502, code: "invalid_json_response" });
});

it("downloads Drive attachments and exports Google documents as PDF", async () => {
  const urls: string[] = [];
  let mimeType = "application/vnd.google-apps.document";
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const text = String(url);
    urls.push(text);
    if (text.includes("fields=")) return jsonResponse({ name: "Skript Kapitel 1", mimeType });
    if (text.includes("/export")) return new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { "Content-Type": "application/pdf" } });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "application/pdf" } });
  }) as unknown as typeof fetch;
  const client = googleClient("test-id", "test-secret", fetchImpl);

  const exported = await client.downloadFile("token", "file-1");
  expect(exported.name).toBe("Skript Kapitel 1");
  expect(exported.mime).toBe("application/pdf");
  expect([...exported.bytes]).toEqual([37, 80, 68, 70]);
  expect(urls[1]).toContain("/files/file-1/export?mimeType=application%2Fpdf");

  mimeType = "application/pdf";
  urls.length = 0;
  const binary = await client.downloadFile("token", "file-2");
  expect([...binary.bytes]).toEqual([1, 2, 3]);
  expect(urls[1]).toContain("/files/file-2?alt=media");
  expect(urls[1]).toContain("supportsAllDrives=true");
});
