// All study notebooks of the signed-in student: create, rename, delete.
import { useCallback, useEffect, useState } from "react";
import { Button, Card, EmptyState, Notice, SectionHeader, TextField } from "@study/ui";
import type { NotebookSummary } from "@study/shared";
import { ConfirmDialog } from "../components/Dialog";
import { errorMessage, formatDateTime, t } from "../i18n";
import { api } from "../lib/api";
import { useGo } from "../lib/motion";

export function NotebooksView() {
  const go = useGo();
  const [list, setList] = useState<NotebookSummary[] | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<NotebookSummary | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.notebooks());
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.createNotebook(title);
      setTitle("");
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const saveRename = async () => {
    if (!renaming || !renaming.title.trim()) return;
    try {
      await api.renameNotebook(renaming.id, renaming.title);
      setRenaming(null);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const remove = async (notebook: NotebookSummary) => {
    try {
      await api.deleteNotebook(notebook.id);
      setDeleting(null);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div className="page">
      <SectionHeader level={1} size="xl" title={t.notebooks.title} description={t.notebooks.text} />
      {error && <Notice tone="danger">{error}</Notice>}
      <Card className="ui-stack">
        <div className="entry-form">
          <TextField className="wide" label={t.notebooks.name} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          <Button variant="primary" icon="plus" loading={busy} disabled={!title.trim()} onClick={() => void create()}>
            {t.notebooks.create}
          </Button>
        </div>
      </Card>
      {list === null ? null : list.length === 0 ? (
        <EmptyState title={t.notebooks.empty}>{t.notebooks.emptyText}</EmptyState>
      ) : (
        <div className="ui-stack">
          {list.map((notebook) => (
            <Card key={notebook.id} className="ui-stack">
              {renaming?.id === notebook.id ? (
                <div className="entry-form">
                  <TextField className="wide" label={t.notebooks.name} value={renaming.title} maxLength={200} onChange={(e) => setRenaming({ id: notebook.id, title: e.target.value })} />
                  <Button variant="primary" onClick={() => void saveRename()}>
                    {t.common.save}
                  </Button>
                  <Button onClick={() => setRenaming(null)}>{t.common.cancel}</Button>
                </div>
              ) : (
                <>
                  <SectionHeader
                    title={notebook.title}
                    description={`${t.notebooks.sources(notebook.sourceCount)} · ${t.notebooks.messages(notebook.messageCount)} · ${t.notebooks.updated(formatDateTime(notebook.updatedAt))}`}
                  />
                  <div className="toolbar-row">
                    <Button icon="arrow-right" onClick={() => go(`/notebooks/${notebook.id}`)}>
                      {t.notebooks.open}
                    </Button>
                    <Button icon="edit" onClick={() => setRenaming({ id: notebook.id, title: notebook.title })}>
                      {t.notebooks.rename}
                    </Button>
                    <Button variant="danger" icon="trash" onClick={() => setDeleting(notebook)}>
                      {t.notebooks.delete}
                    </Button>
                  </div>
                </>
              )}
            </Card>
          ))}
        </div>
      )}
      {deleting && (
        <ConfirmDialog
          title={t.notebooks.delete}
          text={t.notebooks.deleteConfirm}
          confirm={t.notebooks.delete}
          danger
          onClose={() => setDeleting(null)}
          onConfirm={() => remove(deleting)}
        />
      )}
    </div>
  );
}
