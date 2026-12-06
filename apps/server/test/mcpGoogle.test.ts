// Claude working with Google Classroom through MCP: it sees the connected
// courses and can turn one into a Study Manager course.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import type { GoogleClient } from "../src/domain/google/client.ts";
import { buildApp } from "../src/http/app.ts";
import { mcpServer } from "../src/mcp/server.ts";
import { world } from "./support.ts";

const appSecret = "test-app-secret-at-least-32-characters";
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

const options = { googleClient: client, googleClientId: "test-client-id", googleClientSecret: "test-client-secret", appSecret };

async function claude(w: Awaited<ReturnType<typeof world>>, userId: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer(w.services, w.identity(userId)).connect(serverSide);
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(clientSide);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]!.text;
    return { error: !!result.isError, data: result.isError ? null : JSON.parse(text) };
  };
}

it("lists the connected Classroom courses and creates a Study Manager course from one", async () => {
  const w = await world({}, options);
  try {
    const app = await buildApp(w.services);
    const mira = await w.user("Mira");
    const start = await app.inject({ url: "/api/integrations/google/start", headers: { authorization: `Bearer user:${mira}` } });
    const state = new URL(start.json<{ url: string }>().url).searchParams.get("state")!;
    await app.inject({ url: `/api/integrations/google/callback?state=${state}&code=code-1` });

    const call = await claude(w, mira);
    const listed = await call("list_google_courses");
    expect(listed.data).toMatchObject({ connected: true });
    expect(listed.data.courses[0]).toMatchObject({ googleCourseId: "g-1", name: "Analysis 1" });

    // The sync already made a course; set it private to try the explicit create.
    await w.services.googleClassroom.saveMappings(mira, [{ googleCourseId: "g-1", courseId: null, import: true }]);
    const created = await call("create_course_from_google", { google_course_id: "g-1" });
    expect(created.error).toBe(false);
    expect(created.data.title).toBe("Analysis 1");
    const courses = await call("list_courses");
    expect(courses.data.map((c: { title: string }) => c.title)).toContain("Analysis 1");
  } finally {
    await w.close();
  }
});

it("tells Claude to connect Classroom first when there is no connection", async () => {
  const w = await world({}, options);
  try {
    const mira = await w.user("Mira");
    const call = await claude(w, mira);
    const listed = await call("list_google_courses");
    expect(listed.data.connected).toBe(false);
    expect(listed.data.hint).toContain("Settings");
  } finally {
    await w.close();
  }
});
