import { expect, it } from "vitest";
import {
  deadlines,
  googleConnections,
  googleCourseMappings,
  googleCoursework,
  googleOauthStates,
} from "../src/db/schema.ts";
import { world } from "./support.ts";

it("defaults deadlines to manual and has the Google tables", async () => {
  const w = await world();
  try {
    const userId = await w.user("Ana");
    const [row] = await w.db.insert(deadlines)
      .values({ ownerId: userId, title: "X", allDay: true, date: "2026-12-01" }).returning();
    expect(row!.source).toBe("manual");
    expect(await w.db.select().from(googleConnections)).toEqual([]);
    expect(await w.db.select().from(googleOauthStates)).toEqual([]);
    expect(await w.db.select().from(googleCourseMappings)).toEqual([]);
    expect(await w.db.select().from(googleCoursework)).toEqual([]);
  } finally {
    await w.close();
  }
});
