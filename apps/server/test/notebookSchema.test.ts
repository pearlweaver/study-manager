import { expect, it } from "vitest";
import { notebookMessages, notebooks, notebookSources } from "../src/db/schema.ts";
import { world } from "./support.ts";

it("keeps notebooks, their sources and messages, all owned by one user", async () => {
  const w = await world();
  try {
    const userId = await w.user("Mira");
    const [notebook] = await w.db.insert(notebooks).values({ userId, title: "Analysis 1" }).returning();
    expect(notebook!.title).toBe("Analysis 1");
    expect(notebook!.updatedAt).toBeInstanceOf(Date);
    const [source] = await w.db
      .insert(notebookSources)
      .values({ notebookId: notebook!.id, kind: "text", title: "Pasted", content: "1 + 1 = 2" })
      .returning();
    const [message] = await w.db
      .insert(notebookMessages)
      .values({ notebookId: notebook!.id, role: "user", content: "What is 1 + 1?" })
      .returning();
    expect(source!.courseId).toBeNull();
    expect(message!.role).toBe("user");
  } finally {
    await w.close();
  }
});
