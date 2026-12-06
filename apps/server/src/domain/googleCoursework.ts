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
  // The assignment link stays on the Google coursework row; the deadline
  // itself shows no URL.
  const notes = null;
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

const NAME_BAD = /[\\/:*?"<>|\u0000-\u001f]/g;
const NAME_MAX = 140;

const EXTENSIONS: [RegExp, string][] = [
  [/pdf/, ".pdf"],
  [/wordprocessingml/, ".docx"],
  [/msword/, ".doc"],
  [/markdown/, ".md"],
  [/^text\//, ".txt"],
  [/^image\/png$/, ".png"],
  [/^image\/jpeg$/, ".jpg"],
];

/** A safe file name for an imported attachment, with an extension from its type. */
export function materialFileName(title: string, mime: string): string {
  const extension = EXTENSIONS.find(([pattern]) => pattern.test(mime))?.[1] ?? ".bin";
  const base = title.replace(NAME_BAD, "-").trim().slice(0, NAME_MAX - extension.length);
  return `${base || "Material"}${extension}`;
}
