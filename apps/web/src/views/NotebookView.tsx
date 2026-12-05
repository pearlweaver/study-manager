// One study notebook: its sources on the left, the conversation beside them.
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router";
import { Button, Notice, SectionHeader, Spinner } from "@study/ui";
import type { NotebookDetail } from "@study/shared";
import { NotebookChat } from "../components/NotebookChat";
import { NotebookSources } from "../components/NotebookSources";
import { errorMessage, t } from "../i18n";
import { api } from "../lib/api";
import { useGo } from "../lib/motion";
import { useSession } from "../lib/session";

export function NotebookView() {
  const { id } = useParams<{ id: string }>();
  const go = useGo();
  const { courses } = useSession();
  const [notebook, setNotebook] = useState<NotebookDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setNotebook(await api.notebook(id));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!id) return null;

  return (
    <div className="page">
      <SectionHeader
        level={1}
        size="xl"
        title={notebook?.title ?? ""}
        action={
          <Button icon="arrow-left" onClick={() => go("/notebooks")}>
            {t.notebooks.back}
          </Button>
        }
      />
      {error && <Notice tone="danger">{error}</Notice>}
      {notebook === null ? (
        !error && <Spinner />
      ) : (
        <div className="notebook-layout">
          <NotebookSources notebookId={notebook.id} sources={notebook.sources} courses={courses} onChanged={load} />
          <NotebookChat notebookId={notebook.id} messages={notebook.messages} sources={notebook.sources} onChanged={load} />
        </div>
      )}
    </div>
  );
}
