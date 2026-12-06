// Pure conversion of Classroom coursework into a deadline draft: no database,
// and no instance timezone. An all-day assignment keeps Google's literal date.
import type { DeadlineDraft } from "@study/shared";
import type { GoogleCourse, GoogleCoursework } from "./google/client.ts";

// deadlineDraftSchema.title allows at most 300 characters.
const TITLE_MAX = 300;

/** Minutes `zone` is ahead of UTC at `instant`. */
function zoneOffset(zone: string, instant: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(instant))
      .map((part) => [part.type, Number(part.value)]),
  );
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return Math.round((asUtc - instant) / 60_000);
}

/** A Google wall clock time in the course's zone becomes a real UTC instant. */
function wallClockToInstant(wall: Date, zone: string): Date {
  const local = wall.getTime();
  let instant = local - zoneOffset(zone, local) * 60_000;
  // Once more with the offset at the result, in case a clock change lies between.
  instant = local - zoneOffset(zone, instant) * 60_000;
  return new Date(instant);
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** Returns null for coursework that must not become a deadline. */
export function courseworkDeadline(
  item: GoogleCoursework,
  course: GoogleCourse,
  mapping: { courseId: string | null; import: boolean },
): DeadlineDraft | null {
  if (!mapping.import || !item.dueDate) return null;

  const title = (mapping.courseId
    ? item.title.trim()
    : `${course.name.trim()}: ${item.title.trim()}`
  ).slice(0, TITLE_MAX);
  const notes = item.alternateLink?.trim() || null;
  const { year, month, day } = item.dueDate;

  if (!item.dueTime) {
    return {
      courseId: mapping.courseId,
      title,
      allDay: true,
      date: `${year}-${pad(month)}-${pad(day)}`,
      startsAt: null,
      notes,
    };
  }

  const wall = new Date(Date.UTC(year, month - 1, day, item.dueTime.hours ?? 0, item.dueTime.minutes ?? 0));
  if (Number.isNaN(wall.getTime())) throw new Error(`Invalid Classroom due date for coursework ${item.id}`);
  return {
    courseId: mapping.courseId,
    title,
    allDay: false,
    date: null,
    startsAt: wallClockToInstant(wall, course.timeZone).toISOString(),
    notes,
  };
}

export type MaterialKind = "file" | "video" | "link" | "form";
export interface MaterialLink {
  kind: MaterialKind;
  title: string;
  url: string | null;
}

/** The attachments of one coursework item, flattened with their links. */
export function materialLinks(item: GoogleCoursework): MaterialLink[] {
  return (item.materials ?? []).flatMap((material): MaterialLink[] => {
    if (material.driveFile) return [{ kind: "file", title: material.driveFile.title || "Drive file", url: material.driveFile.alternateLink ?? null }];
    if (material.youtubeVideo) return [{ kind: "video", title: material.youtubeVideo.title || "Video", url: material.youtubeVideo.alternateLink ?? null }];
    if (material.link) return [{ kind: "link", title: material.link.title || material.link.url || "Link", url: material.link.url ?? null }];
    if (material.form) return [{ kind: "form", title: material.form.title || "Form", url: material.form.formUrl ?? null }];
    return [];
  });
}

const NAME_BAD = /[\\/:*?"<>|\u0000-\u001f]/g;

/** A document for the course that holds one material and its link. */
export function materialDocument(item: GoogleCoursework, courseName: string, material: MaterialLink): { name: string; content: string } {
  const base = `[Classroom] ${item.title} · ${material.title}`.replace(NAME_BAD, "-").trim().slice(0, 140);
  return {
    name: `${base}.md`,
    content: [
      `# ${material.title}`,
      "",
      `From Google Classroom: ${courseName} – ${item.title}`,
      ...(item.description ? ["", item.description] : []),
      "",
      material.url ? `Link: ${material.url}` : "Google gave no link for this material.",
      "",
    ].join("\n"),
  };
}
