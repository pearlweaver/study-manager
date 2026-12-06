// All subjects on a page of their own; on phones the tab bar leads here.
import { useCallback, useEffect, useState } from "react";
import { Button, Card, SectionHeader } from "@study/ui";
import { deadlineOpen } from "../components/Agenda";
import { NewCourseDialog } from "../components/NewCourseDialog";
import { RemoveCourseDialog } from "../components/RemoveCourseDialog";
import { formatDateTime, t, semesterName, semesterOf, today } from "../i18n";
import { api, type Course, type CourseProgress, type Deadline } from "../lib/api";
import { useGo } from "../lib/motion";
import { useSession } from "../lib/session";
import { CourseGrid } from "./OverviewView";

export function SubjectsView() {
  const { courses, reloadCourses } = useSession();
  const go = useGo();
  const [progress, setProgress] = useState<CourseProgress[]>([]);
  const [deadlines, setDeadlines] = useState<Deadline[]>([]);
  const [due, setDue] = useState<Record<string, number>>({});
  const [creating, setCreating] = useState(false);
  const [trash, setTrash] = useState<{ id: string; title: string; deletedAt: string }[]>([]);

  const load = useCallback(async () => {
    const [p, d, deleted] = await Promise.all([
      api.progress(),
      api.deadlines({ from: new Date(`${today()}T00:00:00`).toISOString() }),
      api.courseTrash(),
    ]);
    setProgress(p);
    setDeadlines(d.filter(deadlineOpen));
    setTrash(deleted);
  }, []);
  useEffect(() => {
    void load();
    void api.dueCards().then(setDue, () => {});
  }, [load]);

  const [removing, setRemoving] = useState<Course | null>(null);
  const current = semesterOf();
  const semesters = [current, ...[...new Set(courses.map((c) => c.semester))].filter((s) => s !== current).sort().reverse()];

  return (
    <div className="page">
      <SectionHeader
        level={1}
        size="xl"
        title={t.nav.subjects}
        action={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            {t.overview.newSubject}
          </Button>
        }
      />
      {semesters.map((semester) => {
        const list = courses.filter((c) => c.semester === semester);
        if (list.length === 0 && semester !== current) return null;
        return (
          <section key={semester} className="page-section">
            <SectionHeader title={semesterName(semester)} />
            <CourseGrid
              list={list}
              progress={progress}
              deadlines={deadlines}
              due={due}
              onChanged={reloadCourses}
              onRemove={setRemoving}
              onCreate={semester === current ? () => setCreating(true) : undefined}
            />
          </section>
        );
      })}
      {trash.length > 0 && (
        <section className="page-section">
          <SectionHeader title={t.course.trashTitle} description={t.course.purgeHint} />
          <div className="ui-stack">
            {trash.map((entry) => (
              <Card key={entry.id} className="ui-stack">
                <SectionHeader title={entry.title} description={t.course.deletedOn(formatDateTime(entry.deletedAt))} />
                <div className="toolbar-row">
                  <Button
                    icon="restore"
                    onClick={async () => {
                      await api.restoreCourse(entry.id);
                      await reloadCourses();
                      await load();
                    }}
                  >
                    {t.course.restoreCourse}
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}
      {removing && (
        <RemoveCourseDialog
          course={removing}
          onClose={() => setRemoving(null)}
          onDone={async () => {
            await reloadCourses();
            await load();
          }}
        />
      )}
      {creating && (
        <NewCourseDialog
          onClose={() => setCreating(false)}
          onCreated={async (course) => {
            setCreating(false);
            await reloadCourses();
            go(`/fach/${course.id}`);
          }}
        />
      )}
    </div>
  );
}
