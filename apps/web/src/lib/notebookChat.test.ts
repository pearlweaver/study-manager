import { describe, expect, it } from "vitest";
import { CHAT_PROVIDERS, chatRequest, notebookContext } from "./notebookChat";

describe("notebookContext", () => {
  it("gives every source a fair share of the budget and keeps their order", () => {
    const context = notebookContext([{ title: "Long", content: "x".repeat(200) }, { title: "Short", content: "y".repeat(10) }], 100);
    expect(context).toContain("## Long");
    expect(context).toContain("## Short");
    expect((context.match(/x/g) ?? []).length).toBe(50);
    expect((context.match(/y/g) ?? []).length).toBe(10);
    expect(context.indexOf("## Long")).toBeLessThan(context.indexOf("## Short"));
  });

  it("is empty without sources", () => {
    expect(notebookContext([])).toBe("");
  });
});

describe("chatRequest", () => {
  it("puts the key in the header, never in the URL", () => {
    const { url, init } = chatRequest({
      provider: "groq",
      key: "secret-key",
      context: "## Skript\nInhalt",
      messages: [{ role: "user", content: "Was ist ein Grenzwert?" }],
    });
    expect(url).toBe(CHAT_PROVIDERS.groq.url);
    expect(url).not.toContain("secret-key");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe(CHAT_PROVIDERS.groq.model);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("Inhalt");
    expect(body.messages.at(-1)).toEqual({ role: "user", content: "Was ist ein Grenzwert?" });
  });

  it("uses the OpenAI endpoint for openai", () => {
    expect(chatRequest({ provider: "openai", key: "k", context: "", messages: [] }).url).toContain("api.openai.com");
  });
});
