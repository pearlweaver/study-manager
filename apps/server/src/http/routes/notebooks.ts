import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Services } from "../../services.ts";
import { who } from "../app.ts";

const sourceDraftSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), fileId: z.string().uuid() }),
  z.object({ kind: z.enum(["shared_note", "private_note"]), courseId: z.string().uuid() }),
  z.object({ kind: z.literal("text"), title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(200_000) }),
]);

type WithId = { Params: { id: string } };

export const notebookRoutes =
  (services: Services): FastifyPluginAsync =>
  async (app) => {
    const n = services.notebooks;

    app.get("/api/notebooks", async (request) => n.list(who(request).userId));
    app.post("/api/notebooks", async (request) => n.create(who(request).userId, z.object({ title: z.string() }).parse(request.body).title));
    app.get<WithId>("/api/notebooks/:id", async (request) => n.get(who(request).userId, request.params.id));
    app.patch<WithId>("/api/notebooks/:id", async (request) => {
      const { title } = z.object({ title: z.string() }).parse(request.body);
      return n.rename(who(request).userId, request.params.id, title);
    });
    app.delete<WithId>("/api/notebooks/:id", async (request) => {
      await n.remove(who(request).userId, request.params.id);
      return { ok: true };
    });
    app.post<WithId>("/api/notebooks/:id/sources", async (request) => n.addSource(who(request).userId, request.params.id, sourceDraftSchema.parse(request.body)));
    app.delete<{ Params: { id: string; sourceId: string } }>("/api/notebooks/:id/sources/:sourceId", async (request) => {
      await n.removeSource(who(request).userId, request.params.id, request.params.sourceId);
      return { ok: true };
    });
    app.post<WithId>("/api/notebooks/:id/messages", async (request) => n.addMessage(who(request).userId, request.params.id, request.body));
    app.delete<WithId>("/api/notebooks/:id/messages", async (request) => {
      await n.clearMessages(who(request).userId, request.params.id);
      return { ok: true };
    });
  };
