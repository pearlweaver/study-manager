import { describe, expect, it } from "vitest";
import { de } from "./de";
import { en } from "./en";

function keysDeep(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, keysDeep(record[key])]),
  );
}

describe("i18n settings", () => {
  it("has the same settings keys in en and de", () => {
    expect(keysDeep(en.settings)).toEqual(keysDeep(de.settings));
  });

  it("has googleClassroom strings", () => {
    const google = (en.settings as Record<string, unknown>).googleClassroom as Record<string, unknown> | undefined;
    expect(google).toBeTruthy();
    for (const key of ["title", "text", "connect", "connected", "syncNow", "disconnect", "reconnect", "mapping", "skip", "private", "saved", "error", "createCourse", "created"]) {
      expect(typeof google?.[key]).toBe("string");
      expect((google?.[key] as string).length).toBeGreaterThan(0);
    }
  });
});
