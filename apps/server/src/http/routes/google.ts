import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AppError } from "../../domain/errors.ts";
import type { Services } from "../../services.ts";
import { who } from "../app.ts";

const mappingSchema = z.object({
  googleCourseId: z.string().min(1),
  courseId: z.string().uuid().nullable(),
  import: z.boolean(),
  /** Make a new course for it instead of using `courseId`. */
  create: z.boolean().optional(),
});

export const googleRoutes =
  (services: Services): FastifyPluginAsync =>
  async (app) => {
    const google = services.googleClassroom;
    const settings = `${services.siteUrl}/einstellungen/kalender?google=`;

    app.get("/api/integrations/google/start", async (request) => google.start(who(request).userId));

    /** Google redirects here without a Study Manager token; the state binds the user. */
    app.get<{ Querystring: { state?: string; code?: string; error?: string } }>(
      "/api/integrations/google/callback",
      async (request, reply) => {
        const { state, code, error } = request.query;
        try {
          await google.callback(state ?? "", error ? "" : (code ?? ""));
        } catch (failure) {
          if (failure instanceof AppError && failure.code === "google_denied") return reply.redirect(`${settings}error`);
          throw failure;
        }
        return reply.redirect(`${settings}connected`);
      },
    );

    app.get("/api/integrations/google/status", async (request) => google.status(who(request).userId));

    app.post("/api/integrations/google/courses", async (request) => {
      const { googleCourseId } = z.object({ googleCourseId: z.string().min(1) }).parse(request.body);
      return google.createCourse(who(request).userId, googleCourseId);
    });

    app.post("/api/integrations/google/mappings", async (request) => {
      const drafts = z.array(mappingSchema).parse(request.body);
      await google.saveMappings(who(request).userId, drafts);
      return { ok: true };
    });

    app.post("/api/integrations/google/sync", async (request) => {
      const counts = await google.sync(who(request).userId);
      return { ok: true, ...counts };
    });

    app.delete("/api/integrations/google", async (request) => {
      await google.disconnect(who(request).userId);
      return { ok: true };
    });
  };
