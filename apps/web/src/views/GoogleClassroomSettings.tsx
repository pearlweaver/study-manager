import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { Button, Card, Notice, SectionHeader, Select } from "@study/ui";
import type { GoogleMappingDraft, GoogleStatus } from "@study/shared";
import { ConfirmDialog } from "../components/Dialog";
import { errorMessage, formatDateTime, t } from "../i18n";
import { api } from "../lib/api";

function Section({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  const id = useId();
  return (
    <Card as="section" className="settings-section" aria-labelledby={id}>
      <SectionHeader id={id} title={title} description={text} />
      <div className="ui-stack settings-section-body">{children}</div>
    </Card>
  );
}

function mappingValue(course: GoogleStatus["courses"][number]): string {
  if (!course.import) return "skip";
  if (!course.courseId) return "private";
  return course.courseId;
}

function mappingDraft(course: GoogleStatus["courses"][number]): GoogleMappingDraft {
  if (!course.import) return { googleCourseId: course.googleCourseId, courseId: null, import: false };
  return { googleCourseId: course.googleCourseId, courseId: course.courseId, import: true };
}

export function GoogleClassroomSettings() {
  const location = useLocation();
  const navigate = useNavigate();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [creating, setCreating] = useState<string | null>(null);
  const [created, setCreated] = useState(false);
  const [queryNotice, setQueryNotice] = useState<"connected" | "error" | null>(null);

  const load = useCallback(async () => {
    const next = await api.googleStatus();
    setStatus(next);
    setError(null);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const google = params.get("google");
    if (google === "connected" || google === "error") {
      setQueryNotice(google);
      params.delete("google");
      const search = params.toString();
      navigate(`${location.pathname}${search ? `?${search}` : ""}`, { replace: true });
    }
  }, [location.pathname, location.search, navigate]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const config = await api.config();
        if (!active) return;
        if (!config.googleEnabled) {
          setEnabled(false);
          return;
        }
        const next = await api.googleStatus();
        if (!active) return;
        setStatus(next);
        setEnabled(true);
      } catch (e) {
        if (!active) return;
        // The section is hidden only when Google Classroom is turned off;
        // a failed request must still show its error notice.
        setEnabled(true);
        setError(errorMessage(e));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.googleStart();
      window.location.assign(url);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  const save = async () => {
    if (!status) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api.googleSaveMappings(status.courses.map(mappingDraft));
      setSaved(true);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    setSyncing(true);
    setError(null);
    setSaved(false);
    try {
      await api.googleSync();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSyncing(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api.googleDisconnect();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      setConfirmDisconnect(false);
    }
  };

  const createCourse = async (googleCourseId: string) => {
    setCreating(googleCourseId);
    setError(null);
    setSaved(false);
    setCreated(false);
    try {
      await api.googleCreateCourse(googleCourseId);
      setCreated(true);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCreating(null);
    }
  };

  const setMapping = (googleCourseId: string, value: string) => {
    setSaved(false);
    setStatus((current) => {
      if (!current) return current;
      return {
        ...current,
        courses: current.courses.map((course) => {
          if (course.googleCourseId !== googleCourseId) return course;
          if (value === "skip") return { ...course, import: false, courseId: null };
          if (value === "private") return { ...course, import: true, courseId: null };
          return { ...course, import: true, courseId: value };
        }),
      };
    });
  };

  if (enabled !== true) return null;

  return (
    <Section title={t.settings.googleClassroom.title} text={t.settings.googleClassroom.text}>
      {queryNotice === "connected" && <Notice tone="success">{t.settings.googleClassroom.connected}</Notice>}
      {queryNotice === "error" && <Notice tone="danger">{t.settings.googleClassroom.error}</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}
      {status?.error && <Notice tone="danger">{status.error}</Notice>}
      {status?.status === "reconnect_required" && (
        <Notice
          tone="warning"
          title={t.settings.googleClassroom.reconnect}
          action={
            <Button size="sm" variant="primary" loading={busy} onClick={() => void connect()}>
              {t.settings.googleClassroom.reconnect}
            </Button>
          }
        >
          {t.settings.googleClassroom.reconnectText}
        </Notice>
      )}

      {status === null ? null : !status.connected ? (
        <div>
          <Button variant="primary" icon="link" loading={busy} onClick={() => void connect()}>
            {t.settings.googleClassroom.connect}
          </Button>
        </div>
      ) : (
        <>
          <p className="quiet small">
            {status.lastSyncedAt ? t.settings.googleClassroom.lastSynced(formatDateTime(status.lastSyncedAt)) : t.settings.googleClassroom.neverSynced}
            {" · "}
            {t.settings.googleClassroom.imported(status.imported)}
          </p>

          {status.courses.length > 0 ? (
            <div className="ui-stack">
              <p className="quiet small">{t.settings.googleClassroom.mappingText}</p>
              {status.courses.map((course) => (
                <div key={course.googleCourseId} className="toolbar-row">
                  <Select
                    label={course.name}
                    value={mappingValue(course)}
                    onChange={(e) => setMapping(course.googleCourseId, e.target.value)}
                  >
                    <option value="skip">{t.settings.googleClassroom.skip}</option>
                    <option value="private">{t.settings.googleClassroom.private}</option>
                    {status.availableCourses.map((available) => (
                      <option key={available.id} value={available.id}>
                        {available.title}
                      </option>
                    ))}
                  </Select>
                  {course.import && !course.courseId && (
                    <Button size="sm" icon="plus" loading={creating === course.googleCourseId} onClick={() => void createCourse(course.googleCourseId)}>
                      {t.settings.googleClassroom.createCourse}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="quiet small">{t.settings.googleClassroom.noCourses}</p>
          )}

          <div className="toolbar-row">
            {status.courses.length > 0 && (
              <Button variant="primary" loading={busy} onClick={() => void save()}>
                {t.common.save}
              </Button>
            )}
            {saved && status.courses.length > 0 && <span className="quiet small">{t.settings.googleClassroom.saved}</span>}
            {created && <span className="quiet small">{t.settings.googleClassroom.created}</span>}
            <Button icon="restore" loading={syncing} onClick={() => void sync()}>
              {t.settings.googleClassroom.syncNow}
            </Button>
            <Button variant="danger" onClick={() => setConfirmDisconnect(true)}>
              {t.settings.googleClassroom.disconnect}
            </Button>
          </div>
        </>
      )}

      {confirmDisconnect && (
        <ConfirmDialog
          title={t.settings.googleClassroom.disconnect}
          text={t.settings.googleClassroom.disconnectConfirm}
          confirm={t.settings.googleClassroom.disconnect}
          danger
          onClose={() => setConfirmDisconnect(false)}
          onConfirm={disconnect}
        />
      )}
    </Section>
  );
}
