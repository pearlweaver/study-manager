// The conversation beside the sources. The model runs in this browser with the
// user's own key (ADR 0002: Study Manager's server runs no AI).
import { useState } from "react";
import { Button, Card, Notice, SectionHeader, Select, TextArea, TextField } from "@study/ui";
import type { NotebookMessageView } from "@study/shared";
import { errorMessage, t } from "../i18n";
import { api } from "../lib/api";
import { CHAT_PROVIDERS, chatRequest, notebookContext, replyText, type ChatProvider } from "../lib/notebookChat";
import { useStored } from "../lib/stored";
import { ConfirmDialog } from "./Dialog";

interface Props {
  notebookId: string;
  messages: NotebookMessageView[];
  sources: { title: string; content: string }[];
  onChanged: () => Promise<void>;
}

export function NotebookChat({ notebookId, messages, sources, onChanged }: Props) {
  const [provider, setProvider] = useStored<ChatProvider>("notebook.provider", "groq");
  // One key and model per service, so switching back and forth keeps them.
  const [keys, setKeys] = useStored<Record<string, string>>("notebook.keys", {});
  const [models, setModels] = useStored<Record<string, string>>("notebook.models", {});
  const key = keys[provider] ?? "";
  const setKey = (value: string) => setKeys((current) => ({ ...current, [provider]: value }));
  const model = models[provider] ?? "";
  const setModel = (value: string) => setModels((current) => ({ ...current, [provider]: value }));
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  const send = async (text: string) => {
    const question = text.trim();
    if (!question || sending) return;
    if (!key.trim()) {
      setError(t.notebooks.noKey);
      return;
    }
    setSending(true);
    setError(null);
    try {
      const asked = await api.addNotebookMessage(notebookId, { role: "user", content: question });
      setInput("");
      const history = [...messages, asked].map((message) => ({ role: message.role, content: message.content }));
      const { url, init } = chatRequest({ provider, key: key.trim(), model, context: notebookContext(sources), messages: history });
      const response = await fetch(url, init);
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const body = await response.json();
          detail = body?.error?.message ?? detail;
        } catch {
          // Not JSON: the status is all we know.
        }
        throw new Error(detail);
      }
      const body = await response.json();
      const answer = replyText(provider, body);
      if (!answer) throw new Error(t.notebooks.emptyAnswer);
      await api.addNotebookMessage(notebookId, { role: "assistant", content: answer });
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
      // The question was saved before the call, so show the history as it is.
      await onChanged().catch(() => {});
    } finally {
      setSending(false);
    }
  };

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
    } catch {
      // Clipboard not allowed: nothing to show.
    }
  };

  return (
    <Card className="ui-stack">
      <SectionHeader
        title={t.notebooks.chatTitle}
        action={
          <Button size="sm" variant="ghost" icon="trash" disabled={messages.length === 0} onClick={() => setClearing(true)}>
            {t.notebooks.clearChat}
          </Button>
        }
      />
      <p className="quiet small">{t.notebooks.chatText}</p>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="notebook-messages">
        {messages.map((message) => (
          <Card key={message.id} variant="sunken" padding="sm" className="ui-stack">
            <span className="quiet small">{message.role === "user" ? t.notebooks.you : t.notebooks.assistant}</span>
            <p className="notebook-message">{message.content}</p>
            {message.role === "assistant" && (
              <div className="toolbar-row">
                <Button size="sm" icon="copy" onClick={() => void copy(message.id, message.content)}>
                  {copied === message.id ? t.notebooks.copied : t.notebooks.copy}
                </Button>
              </div>
            )}
          </Card>
        ))}
        {sending && <p className="quiet small">{t.notebooks.thinking}</p>}
      </div>
      <TextArea label={t.notebooks.ask} hideLabel rows={3} value={input} onChange={(e) => setInput(e.target.value)} />
      <div className="toolbar-row">
        <Button variant="primary" icon="arrow-right" loading={sending} disabled={!input.trim()} onClick={() => void send(input)}>
          {t.notebooks.send}
        </Button>
        <Select
          label={t.notebooks.template}
          hideLabel
          value=""
          onChange={(e) => {
            if (e.target.value) setInput(e.target.value);
          }}
        >
          <option value="">{t.notebooks.template}</option>
          <option value={t.notebooks.promptSummary}>{t.notebooks.promptSummary}</option>
          <option value={t.notebooks.promptQuestions}>{t.notebooks.promptQuestions}</option>
          <option value={t.notebooks.promptTerms}>{t.notebooks.promptTerms}</option>
        </Select>
      </div>
      <Card variant="sunken" padding="sm" className="ui-stack">
        <Select label={t.notebooks.provider} value={provider} onChange={(e) => setProvider(e.target.value as ChatProvider)}>
          {(Object.keys(CHAT_PROVIDERS) as ChatProvider[]).map((id) => (
            <option key={id} value={id}>
              {CHAT_PROVIDERS[id].name}
            </option>
          ))}
        </Select>
        <TextField label={t.notebooks.aiKey} type="password" autoComplete="off" hint={t.notebooks.aiKeyHint} value={key} onChange={(e) => setKey(e.target.value)} />
        <TextField label={t.notebooks.model} hint={t.notebooks.modelHint(CHAT_PROVIDERS[provider].model)} placeholder={CHAT_PROVIDERS[provider].model} value={model} onChange={(e) => setModel(e.target.value)} />
      </Card>
      {clearing && (
        <ConfirmDialog
          title={t.notebooks.clearChat}
          text={t.notebooks.clearConfirm}
          confirm={t.notebooks.clearChat}
          danger
          onClose={() => setClearing(false)}
          onConfirm={async () => {
            await api.clearNotebookMessages(notebookId);
            setClearing(false);
            await onChanged();
          }}
        />
      )}
    </Card>
  );
}
