// Asks before a course is deleted for everyone (owner) or left (anyone else).
import { t } from "../i18n";
import { api, type Course } from "../lib/api";
import { useSession } from "../lib/session";
import { ConfirmDialog } from "./Dialog";

export function RemoveCourseDialog({ course, onClose, onDone }: { course: Course; onClose: () => void; onDone: () => void | Promise<void> }) {
  const { me } = useSession();
  return (
    <ConfirmDialog
      title={course.role === "owner" ? t.overview.deleteSubject.replace(" …", "") : t.overview.leave}
      text={course.role === "owner" ? t.course.deleteConfirm(course.title) : t.course.leaveConfirm(course.title)}
      confirm={course.role === "owner" ? t.common.delete : t.members.leave}
      danger
      onClose={onClose}
      onConfirm={async () => {
        if (course.role === "owner") await api.deleteCourse(course.id);
        else await api.removeMember(course.id, me!.id);
        await onDone();
      }}
    />
  );
}
