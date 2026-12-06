// The sources of a notebook: import from a course document, the notes or text.
import { useEffect, useState } from "react";
import { Button, Card, Dialog, Notice, SectionHeader, Select, TextArea, TextField } from "@study/ui";
import type { NotebookSourceDraft, NotebookSourceSummary } from "@study/shared";
import { errorMessage, t } from "../i18n";
import { api, type Course, type CourseFile } from "../lib/api";

type Kind = "file" | "shared_note" | "private_note" | "text";

interface Props {
  notebookId: string;
  sources: (NotebookSourceSummary & { content: string })[];
  courses: Course[];
  onChanged: () => Promise<void>;
}

export function NotebookSources({ notebookId, sources, courses, onChanged }: Props) {
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<Kind>("file");
  const [courseId, setCourseId] = useState("");
  const [files, setFiles] = useState<CourseFile[]>([]);
  const [fileId, setFileId] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<(NotebookSourceSummary & { content: string }) | null>(null);

  useEffect(() => {
    if (!courseId) {
      setFiles([]);
      return;
    }
    let active = true;
    void api.files(courseId).then(
      (list) => active && setFiles(list),
      () => active && setFiles([]),
    );
    return () => {
      active = false;
    };
  }, [courseId]);

  const open = () => {
    setKind("file");
    setCourseId(courses[0]?.id ?? "");
    setFileId("");
    setTitle("");
    setContent("");
    setError(null);
    setAdding(true);
  };

  const draft = (): NotebookSourceDraft | null => {
    if (kind === "file") return fileId ? { kind, fileId } : null;
    if (kind === "shared_note" || kind === "private_note") return courseId ? { kind, courseId } : null;
    return title.trim() && content.trim() ? { kind, title, content } : null;
  };

  const add = async () => {
    const value = draft();
    if (!value) return;
    setBusy(true);
    setError(null);
    try {
      await api.addNotebookSource(notebookId, value);
      setAdding(false);
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (sourceId: string) => {
    try {
      await api.removeNotebookSource(notebookId, sourceId);
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Card className="ui-stack">
      <SectionHeader
        title={t.notebooks.sourcesTitle}
        action={
          <Button size="sm" icon="plus" onClick={open}>
            {t.notebooks.addSource}
          </Button>
        }
      />
      {error && <Notice tone="danger">{error}</Notice>}
      {sources.length === 0 ? (
        <p className="quiet small">
          {t.notebooks.noSources} {t.notebooks.noSourcesText}
        </p>
      ) : (
        <div className="ui-stack">
          {sources.map((source) => (
            <Card key={source.id} variant="sunken" padding="sm" className="ui-stack">
              <strong>{source.title}</strong>
              <div className="toolbar-row">
                <Button size="sm" icon="eye" onClick={() => setViewing(source)}>
                  {t.notebooks.show}
                </Button>
                <Button size="sm" variant="danger" icon="trash" onClick={() => void remove(source.id)}>
                  {t.notebooks.remove}
                </Button>
              </div>
            </Card>
          ))}
          <p className="quiet small">{t.notebooks.snapshot}</p>
        </div>
      )}

      {adding && (
        <Dialog
          title={t.notebooks.addSource}
          onClose={() => setAdding(false)}
          footer={
            <>
              <Button onClick={() => setAdding(false)}>{t.common.cancel}</Button>
              <Button variant="primary" loading={busy} disabled={!draft()} onClick={() => void add()}>
                {t.notebooks.add}
              </Button>
            </>
          }
        >
          <div className="ui-stack">
            <Select label={t.notebooks.kind} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
              <option value="file">{t.notebooks.document}</option>
              <option value="shared_note">{t.notebooks.sharedNotes}</option>
              <option value="private_note">{t.notebooks.privateNotes}</option>
              <option value="text">{t.notebooks.pastedText}</option>
            </Select>
            {kind !== "text" && (
              <Select label={t.notebooks.course} value={courseId} onChange={(e) => setCourseId(e.target.value)}>
                <option value="">–</option>
                {courses.map((course) => (
                  <option key={course.id} value={course.id}>
                    {course.title}
                  </option>
                ))}
              </Select>
            )}
            {kind === "file" && (
              <Select label={t.notebooks.file} value={fileId} onChange={(e) => setFileId(e.target.value)}>
                <option value="">–</option>
                {files.map((file) => (
                  <option key={file.id} value={file.id}>
                    {file.name}
                  </option>
                ))}
              </Select>
            )}
            {kind === "text" && (
              <>
                <TextField label={t.notebooks.sourceTitle} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
                <TextArea label={t.notebooks.sourceContent} rows={8} value={content} onChange={(e) => setContent(e.target.value)} />
              </>
            )}
            {error && <Notice tone="danger">{error}</Notice>}
          </div>
        </Dialog>
      )}

      {viewing && (
        <Dialog
          title={viewing.title}
          onClose={() => setViewing(null)}
          footer={<Button onClick={() => setViewing(null)}>{t.common.close}</Button>}
        >
          <p className="notebook-message">{viewing.content}</p>
        </Dialog>
      )}
    </Card>
  );
}
