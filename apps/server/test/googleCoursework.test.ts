import { expect, it } from "vitest";
import { deadlineDraftSchema } from "@study/shared";
import type { GoogleCourse, GoogleCoursework } from "../src/domain/google/client.ts";
import { courseworkDeadline, materialFileName } from "../src/domain/googleCoursework.ts";

const course: GoogleCourse = {
  id: "google-course-1",
  name: "Signals and Systems",
  timeZone: "America/New_York",
};

// Invented Study Manager course id, valid uuid as required by deadlineDraftSchema.
const courseId = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const link = "https://classroom.google.com/c/google-course-1/a/cw-1";

const work: GoogleCoursework = {
  id: "cw-1",
  courseId: course.id,
  title: "  Homework 3  ",
  dueDate: { year: 2026, month: 12, day: 1 },
  dueTime: { hours: 23, minutes: 59 },
  alternateLink: link,
};

const mapped = { courseId, import: true };

it("converts a timed due date from the course timezone to a UTC instant", () => {
  const draft = courseworkDeadline(work, course, mapped);

  expect(draft).not.toBeNull();
  expect(draft!.startsAt).toBe("2026-12-02T04:59:00.000Z");
  expect(draft!.allDay).toBe(false);
  expect(draft!.date).toBeNull();
  expect(draft!.courseId).toBe(courseId);
  expect(draft!.title).toBe("Homework 3");
  expect(draft!.notes).toBe(link);
  expect(deadlineDraftSchema.safeParse(draft).success).toBe(true);
});

it("fills in omitted zero parts of the due time, as Google leaves them out", () => {
  const at23 = courseworkDeadline({ ...work, dueTime: { hours: 23 } }, course, mapped);
  const atHalfPastMidnight = courseworkDeadline({ ...work, dueTime: { minutes: 30 } }, course, mapped);

  expect(at23!.startsAt).toBe("2026-12-02T04:00:00.000Z");
  expect(atHalfPastMidnight!.startsAt).toBe("2026-12-01T05:30:00.000Z");
});

it("keeps Google's literal date for all-day coursework in another timezone", () => {
  const draft = courseworkDeadline({ ...work, dueTime: undefined }, { ...course, timeZone: "Asia/Tokyo" }, mapped);

  expect(draft).not.toBeNull();
  expect(draft!.allDay).toBe(true);
  expect(draft!.date).toBe("2026-12-01");
  expect(draft!.startsAt).toBeNull();
  expect(deadlineDraftSchema.safeParse(draft).success).toBe(true);
});

it("returns null when there is no due date", () => {
  expect(courseworkDeadline({ ...work, dueDate: undefined }, course, mapped)).toBeNull();
});

it("returns null when the course is not imported", () => {
  expect(courseworkDeadline(work, course, { courseId, import: false })).toBeNull();
});

it("marks private coursework with the Google course name and keeps the link", () => {
  const draft = courseworkDeadline(work, course, { courseId: null, import: true });

  expect(draft).not.toBeNull();
  expect(draft!.courseId).toBeNull();
  expect(draft!.title).toMatch(/^Signals and Systems/);
  expect(draft!.title).toContain("Homework 3");
  expect(draft!.notes).toContain(link);
});

it("caps a long private title at the schema limit", () => {
  const draft = courseworkDeadline({ ...work, title: "A".repeat(400) }, course, {
    courseId: null,
    import: true,
  });

  expect(draft!.title).toHaveLength(300);
  expect(draft!.title).toMatch(/^Signals and Systems/);
  expect(deadlineDraftSchema.safeParse(draft).success).toBe(true);
});

it("names an imported material after its title and type", () => {
  expect(materialFileName("Skript Kapitel 1", "application/pdf")).toBe("Skript Kapitel 1.pdf");
  expect(materialFileName("Blatt/1", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("Blatt-1.docx");
  expect(materialFileName("x".repeat(300), "application/pdf")).toHaveLength(140);
  expect(materialFileName("x".repeat(300), "application/pdf").endsWith(".pdf")).toBe(true);
});
