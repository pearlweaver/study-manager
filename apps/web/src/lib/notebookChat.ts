// The chat beside the sources of a notebook: what goes into the prompt and
// which request carries it. The key never leaves this browser except to the
// chosen service (ADR 0002: Study Manager's server runs no AI).
import type { NotebookRole } from "@study/shared";

export interface ChatSource {
  title: string;
  content: string;
}

export const CHAT_PROVIDERS = {
  groq: { name: "Groq", url: "https://api.groq.com/openai/v1/chat/completions", model: "llama-3.3-70b-versatile" },
  openai: { name: "OpenAI", url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini" },
} as const;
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
  context: string;
  messages: { role: NotebookRole; content: string }[];
}

/** The provider request, built without side effects so it can be tested. */
export function chatRequest({ provider, key, context, messages }: ChatInput): { url: string; init: RequestInit } {
  const chosen = CHAT_PROVIDERS[provider];
  const system = [
    "You are a study assistant inside the student's notebook.",
    "Answer from the material below when it covers the question; say when it does not.",
    "Be concise, use Markdown, and keep the student's language.",
    context ? `\n# Material\n\n${context}` : "",
  ].join("\n");
  return {
    url: chosen.url,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: chosen.model,
        temperature: 0.3,
        messages: [{ role: "system", content: system }, ...messages],
      }),
    },
  };
}
