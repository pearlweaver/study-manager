import { describe, expect, it } from "vitest";
import { CHAT_PROVIDERS, chatRequest, notebookContext, replyText } from "./notebookChat";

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

describe("further services", () => {
  it("builds a Gemini request with the key in a header and the model in the URL", () => {
    const { url, init } = chatRequest({
      provider: "gemini",
      key: "g-key",
      model: "gemini-x",
      context: "Material",
      messages: [{ role: "user", content: "Frage" }],
    });
    expect(url).toContain("generativelanguage.googleapis.com");
    expect(url).toContain("models/gemini-x:generateContent");
    expect(url).not.toContain("g-key");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("g-key");
    const body = JSON.parse(String(init.body));
    expect(body.systemInstruction.parts[0].text).toContain("Material");
    expect(body.contents.at(-1)).toEqual({ role: "user", parts: [{ text: "Frage" }] });
  });

  it("builds a Claude request with its version header", () => {
    const { url, init } = chatRequest({
      provider: "claude",
      key: "c-key",
      context: "",
      messages: [{ role: "assistant", content: "A" }, { role: "user", content: "F" }],
    });
    expect(url).toBe(CHAT_PROVIDERS.claude.url);
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("c-key");
    expect((init.headers as Record<string, string>)["anthropic-version"]).toBeTruthy();
    const body = JSON.parse(String(init.body));
    expect(body.system).toBeTruthy();
    expect(body.messages).toEqual([{ role: "assistant", content: "A" }, { role: "user", content: "F" }]);
  });

  it("reads the answer of every service", () => {
    expect(replyText("groq", { choices: [{ message: { content: "Hi" } }] })).toBe("Hi");
    expect(replyText("gemini", { candidates: [{ content: { parts: [{ text: "Hal" }, { text: "lo" }] } }] })).toBe("Hallo");
    expect(replyText("claude", { content: [{ type: "text", text: "Antwort" }] })).toBe("Antwort");
    expect(replyText("openai", {})).toBeNull();
  });
});
