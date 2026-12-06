// Notebooks as the API sees them: private to their owner, fed from courses the
// user may see, with snapshots, duplicate checks and validated messages.
import { expect, it } from "vitest";
import { buildApp } from "../src/http/app.ts";
import { world } from "./support.ts";

const headers = (userId: string) => ({ authorization: `Bearer user:${userId}` });

async function setup() {
  const w = await world();
  const app = await buildApp(w.services);
  const mira = await w.user("Mira");
  const jonas = await w.user("Jonas");
  const course = await w.services.courses.create(mira, { title: "Analysis 1", semester: "WiSe26-27" });
  const file = await w.services.files.upload(mira, course.id, "skripte", await w.upload("Skript.md", "Der Satz des Pythagoras: a² + b² = c².", "text/markdown"));
  await w.services.notes.save(mira, course.id, "# Analysis\nEin Grenzwert beschreibt das Verhalten einer Folge.", 0);
  await w.services.notes.savePrivate(mira, course.id, "Meine eigenen Notizen zur Klausur.");
  const created = await app.inject({ method: "POST", url: "/api/notebooks", headers: headers(mira), payload: { title: "Klausurvorbereitung" } });
  const notebook = created.json<{ id: string; title: string; sourceCount: number }>();
  return { w, app, mira, jonas, course, file, notebook };
}

it("keeps a notebook private to its owner", async () => {
  const { w, app, jonas, notebook } = await setup();
  try {
    const foreign = [
      await app.inject({ url: `/api/notebooks/${notebook.id}`, headers: headers(jonas) }),
      await app.inject({ method: "PATCH", url: `/api/notebooks/${notebook.id}`, headers: headers(jonas), payload: { title: "Stolen" } }),
      await app.inject({ method: "DELETE", url: `/api/notebooks/${notebook.id}`, headers: headers(jonas) }),
      await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(jonas), payload: { kind: "text", title: "X", content: "Y" } }),
      await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/messages`, headers: headers(jonas), payload: { role: "user", content: "Hallo" } }),
    ];
    expect(foreign.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404]);
    const list = (await app.inject({ url: "/api/notebooks", headers: headers(jonas) })).json<unknown[]>();
    expect(list).toEqual([]);
  } finally {
    await w.close();
  }
});

it("imports a course document once, as a snapshot", async () => {
  const { w, app, mira, file, notebook } = await setup();
  try {
    const add = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(mira), payload: { kind: "file", fileId: file.id } });
    expect(add.statusCode).toBe(200);
    const detail = (await app.inject({ url: `/api/notebooks/${notebook.id}`, headers: headers(mira) })).json<{ sources: { title: string; content: string }[] }>();
    expect(detail.sources[0]!.title).toBe("Skript.md");
    expect(detail.sources[0]!.content).toContain("Satz des Pythagoras");

    const again = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(mira), payload: { kind: "file", fileId: file.id } });
    expect(again.json<{ code: string }>().code).toBe("already_imported");

    // A changed document does not rewrite the snapshot.
    await w.services.files.update(mira, file.id, { name: "Umbenannt.md" });
    const after = (await app.inject({ url: `/api/notebooks/${notebook.id}`, headers: headers(mira) })).json<{ sources: { title: string }[] }>();
    expect(after.sources[0]!.title).toBe("Skript.md");
  } finally {
    await w.close();
  }
});

it("refuses a document of a course the user cannot see", async () => {
  const { w, app, jonas, file, notebook } = await setup();
  try {
    const add = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(jonas), payload: { kind: "file", fileId: file.id } });
    expect(add.statusCode).toBe(404);
  } finally {
    await w.close();
  }
});

it("imports shared and private notes", async () => {
  const { w, app, mira, course, notebook } = await setup();
  try {
    await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(mira), payload: { kind: "shared_note", courseId: course.id } });
    await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(mira), payload: { kind: "private_note", courseId: course.id } });
    const detail = (await app.inject({ url: `/api/notebooks/${notebook.id}`, headers: headers(mira) })).json<{ sources: { kind: string; content: string }[] }>();
    expect(detail.sources.find((s) => s.kind === "shared_note")!.content).toContain("Grenzwert");
    expect(detail.sources.find((s) => s.kind === "private_note")!.content).toContain("Klausur");
  } finally {
    await w.close();
  }
});

it("caps pasted material and validates messages", async () => {
  const { w, app, mira, notebook } = await setup();
  try {
    const big = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/sources`, headers: headers(mira), payload: { kind: "text", title: "Groß", content: "x".repeat(200_001) } });
    expect(big.statusCode).toBe(400);
    const ok = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/messages`, headers: headers(mira), payload: { role: "assistant", content: "Hier ist die Antwort." } });
    expect(ok.statusCode).toBe(200);
    const badRole = await app.inject({ method: "POST", url: `/api/notebooks/${notebook.id}/messages`, headers: headers(mira), payload: { role: "system", content: "X" } });
    expect(badRole.statusCode).toBe(400);
    await app.inject({ method: "DELETE", url: `/api/notebooks/${notebook.id}/messages`, headers: headers(mira) });
    const detail = (await app.inject({ url: `/api/notebooks/${notebook.id}`, headers: headers(mira) })).json<{ messages: unknown[] }>();
    expect(detail.messages).toEqual([]);
  } finally {
    await w.close();
  }
});

it("needs a signed-in user", async () => {
  const { w, app } = await setup();
  try {
    expect((await app.inject({ url: "/api/notebooks" })).statusCode).toBe(401);
  } finally {
    await w.close();
  }
});
