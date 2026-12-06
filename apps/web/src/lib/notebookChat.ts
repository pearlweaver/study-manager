// The chat beside the sources of a notebook: what goes into the prompt and
// which request carries it. The key never leaves this browser except to the
// chosen service (ADR 0002: Study Manager's server runs no AI).
import type { NotebookRole } from "@study/shared";

export interface ChatSource {
  title: string;
  content: string;
}

/** How a service is spoken to; the request and the answer differ per kind. */
type ServiceKind = "openai" | "gemini" | "anthropic";

export const CHAT_PROVIDERS = {
  groq: { name: "Groq", kind: "openai", url: "https://api.groq.com/openai/v1/chat/completions", model: "llama-3.3-70b-versatile" },
  openai: { name: "OpenAI", kind: "openai", url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini" },
  gemini: { name: "Gemini", kind: "gemini", url: "https://generativelanguage.googleapis.com/v1beta/models", model: "gemini-2.0-flash" },
  claude: { name: "Claude", kind: "anthropic", url: "https://api.anthropic.com/v1/messages", model: "claude-sonnet-4-5" },
} as const satisfies Record<string, { name: string; kind: ServiceKind; url: string; model: string }>;
export type ChatProvider = keyof typeof CHAT_PROVIDERS;

/**
 * The sources as one text, each getting an equal share of the budget so that
 * one huge document cannot push the others out. Order is kept.
 */
export function notebookContext(sources: ChatSource[], budget = 60_000): string {
  if (sources.length === 0) return "";
  const share = Math.max(1, Math.floor(budget / sources.length));
  return sources.map((source) => `## ${source.title}\n${source.content.slice(0, share)}`).join("\n\n");
}

export interface ChatInput {
  provider: ChatProvider;
  key: string;
  /** Overrides the service's default model. */
  model?: string;
  context: string;
  messages: { role: NotebookRole; content: string }[];
}

/** The provider request, built without side effects so it can be tested. */
export function chatRequest({ provider, key, model, context, messages }: ChatInput): { url: string; init: RequestInit } {
  const chosen = CHAT_PROVIDERS[provider];
  const chosenModel = model?.trim() || chosen.model;
  const system = [
    "You are a study assistant inside the student's notebook.",
    "Answer from the material below when it covers the question; say when it does not.",
    "Be concise, use Markdown, and keep the student's language.",
    context ? `\n# Material\n\n${context}` : "",
  ].join("\n");

  if (chosen.kind === "gemini") {
    return {
      url: `${chosen.url}/${encodeURIComponent(chosenModel)}:generateContent`,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((message) => ({
            role: message.role === "assistant" ? "model" : "user",
            parts: [{ text: message.content }],
          })),
        }),
      },
    };
  }

  if (chosen.kind === "anthropic") {
    return {
      url: chosen.url,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: chosenModel, max_tokens: 4096, system, messages }),
      },
    };
  }

  return {
    url: chosen.url,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: chosenModel,
        temperature: 0.3,
        messages: [{ role: "system", content: system }, ...messages],
      }),
    },
  };
}

type AnswerBody = {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
  content?: { type?: string; text?: string }[];
  choices?: { message?: { content?: string } }[];
};

/** The text of an answer, whichever service wrote it; null when there is none. */
export function replyText(provider: ChatProvider, body: unknown): string | null {
  const data = (body ?? {}) as AnswerBody;
  if (CHAT_PROVIDERS[provider].kind === "gemini") {
    const parts = data.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.map((part) => part.text ?? "").join("") : "";
    return text || null;
  }
  if (CHAT_PROVIDERS[provider].kind === "anthropic") {
    const text = Array.isArray(data.content) ? data.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("") : "";
    return text || null;
  }
  const text = data.choices?.[0]?.message?.content;
  return typeof text === "string" && text ? text : null;
}
