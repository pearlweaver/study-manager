# Study Notebooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A NotebookLM-style study workspace: private notebooks that collect material from courses and notes, with a grounded chat that runs in the browser on the user's own key.

**Architecture:** New Drizzle tables (`notebooks`, `notebook_sources`, `notebook_messages`) owned by one user. A domain `notebooksOf` serves CRUD, imports (course documents through the exported text extractor, notes, pasted text) and message history; the server never calls an LLM. The web app adds a sidebar entry, a list page and a three-panel notebook page whose chat calls an OpenAI-compatible endpoint with a browser-stored key.

**Tech Stack:** TypeScript, Fastify, Drizzle/Postgres, Zod, React/Vite, Vitest, Playwright, Docusaurus.

**Spec:** `docs/superpowers/specs/2026-12-06-study-notebooks-design.md`

## Global Constraints

- ADR 0002: no AI on the server. The chat is a browser call with the user's own key; the server only stores sources and messages.
- Notebooks are private to their owner; every route uses `who(request)`, and importing a file or notes requires `requireRole` viewer on its course.
- Source text is a snapshot at import time, capped at 200 000 characters; the chat context is truncated by a pure, tested function.
- Only fixed external endpoints (`api.groq.com`, `api.openai.com`), already allowed by the CSP; no new dependency.
- Web: only `@study/ui` building blocks, no hex/rgb/hsl colours, hooks before early returns, strings in `en.ts` and `de.ts` (German "du", glossary terms).
- Before every commit: `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test` (server suite in the dev container).
- Commits: English, lower-case description, no full stop, trailer `Co-Authored-By: Hy4 flash Free <noreply@opencode.ai>`.

## Review Focus

- A notebook source imported from a course the user cannot see must be rejected as "does not exist" (404), not leaked.
- One user must never read, rename, delete or add to another user's notebook, even by guessing ids.
- Re-importing the same file/notes twice must not duplicate a source.
- A huge document or a crashing chat request must not blank the page or lose the saved history.
- The API key must never reach the Study Manager server or appear in a URL/log.

---

### Task 1: Schema, migration and shared types

**Files:**
- Modify: `apps/server/src/db/schema.ts`, `packages/shared/src/index.ts`
- Create: `apps/server/drizzle/0011_notebooks.sql` + regenerated `meta/`
- Test: `apps/server/test/notebookSchema.test.ts`

**Interfaces:**
- Produces: tables `notebooks`, `notebook_sources`, `notebook_messages`; shared types `NotebookSummary`, `NotebookDetail`, `NotebookSourceSummary`, `NotebookMessageView`, `NotebookSourceDraft` (`{ kind: "file"; fileId: string } | { kind: "shared_note" | "private_note"; courseId: string } | { kind: "text"; title: string; content: string }`).

- [ ] **Step 1: Failing test** – insert a notebook owned by a user and assert defaults/empty tables like `googleSchema.test.ts`.
- [ ] **Step 2: Verify RED** – `SERVER_TEST test/notebookSchema.test.ts`.
- [ ] **Step 3: Add tables** – `notebooks` (id, userId FK cascade, title, createdAt, updatedAt), `notebook_sources` (id, notebookId FK cascade, kind text, title, courseId FK courses set null, fileId FK files set null, content text, createdAt), `notebook_messages` (id, notebookId FK cascade, role text, content text, createdAt). Indexes on notebookId and userId.
- [ ] **Step 4: Shared types** – the interfaces above in `packages/shared/src/index.ts`.
- [ ] **Step 5: Generate migration** – `pnpm --filter @study/server db:generate`, review `0011_notebooks.sql`, commit it.
- [ ] **Step 6: GREEN + checks + commit** – full server suite, `pnpm typecheck`, `node infra/scripts/ui-gate.mjs`. Commit `feat(server): add notebooks schema`.

---

### Task 2: Domain and routes

**Files:**
- Modify: `apps/server/src/search/search.ts` (export `fileText`), `apps/server/src/services.ts`, `apps/server/src/http/app.ts`
- Create: `apps/server/src/domain/notebooks.ts`, `apps/server/src/http/routes/notebooks.ts`
- Test: `apps/server/test/notebooks.test.ts`

**Interfaces:**
- Consumes: Task 1 tables/types; `requireRole`; `files` table and `filesDir`; `courseNotes`/`privateNotes`.
- Produces: `services.notebooks` with `list`, `create`, `rename`, `remove`, `get`, `addSource`, `removeSource`, `addMessage`, `clearMessages`; routes `GET/POST /api/notebooks`, `GET/PATCH/DELETE /api/notebooks/:id`, `POST /api/notebooks/:id/sources`, `DELETE /api/notebooks/:id/sources/:sourceId`, `POST /api/notebooks/:id/messages`, `DELETE /api/notebooks/:id/messages`.

- [ ] **Step 1: Failing tests** – ownership (a second user gets 404 for get/rename/delete/add), file import only from a visible course (foreign file 404), note import, duplicate import skipped, text cap, message role/length validation, clear, route auth 401.
- [ ] **Step 2: Verify RED** – `SERVER_TEST test/notebooks.test.ts`.
- [ ] **Step 3: Export `fileText`** – move the existing extraction (PDF/TXT/DOCX) into an exported function used by `index()`; no behaviour change, search tests stay green.
- [ ] **Step 4: Implement the domain** – owner check first (`notFound("unknown_notebook")`), imports with `requireRole(db, userId, courseId, "viewer")`, snapshot capped at 200 000 chars, duplicate file/note skipped (`invalid("already_imported")`), messages validated (`role` in user/assistant, content 1..20 000).
- [ ] **Step 5: Routes** – thin handlers with zod bodies, registered in `app.ts`.
- [ ] **Step 6: GREEN + checks + commit** – `feat(server): notebooks with imported sources`.

---

### Task 3: Web list, sidebar and strings

**Files:**
- Modify: `apps/web/src/App.tsx`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/lib/api.ts`, `apps/web/src/i18n/en.ts`, `apps/web/src/i18n/de.ts`, `apps/web/src/i18n/messages.test.ts`
- Create: `apps/web/src/views/NotebooksView.tsx`
- Test: `apps/web/src/i18n/messages.test.ts`

**Interfaces:**
- Consumes: routes from Task 2; shared types.
- Produces: `api.notebooks()`, `api.createNotebook(title)`, `api.renameNotebook(id, title)`, `api.deleteNotebook(id)`, `api.notebook(id)`, `api.addNotebookSource(id, draft)`, `api.removeNotebookSource(id, sourceId)`, `api.addNotebookMessage(id, message)`, `api.clearNotebookMessages(id)`; routes `/notebooks` and `/notebooks/:id`.

- [ ] **Step 1: Failing i18n test** – add the new `notebooks` block keys to `messages.test.ts`.
- [ ] **Step 2: Verify RED** – `WEB_TEST src/i18n/messages.test.ts`.
- [ ] **Step 3: Strings + API client + list view** – header with "New notebook" (`TextField` + `Button`), cards with title, counts, open/rename/delete (`ConfirmDialog`), empty state.
- [ ] **Step 4: Sidebar and routes** – `NavItem` icon `note` labelled "Notebooks" active on `/notebooks*`; lazy routes in `App.tsx`.
- [ ] **Step 5: Checks + commit** – web tests, ui-gate, typecheck. `feat(web): notebooks list and navigation`.

---

### Task 4: Notebook page with sources and chat

**Files:**
- Create: `apps/web/src/views/NotebookView.tsx`, `apps/web/src/lib/notebookChat.ts`, `apps/web/src/lib/notebookChat.test.ts`, `apps/web/src/components/NotebookSources.tsx`, `apps/web/src/components/NotebookChat.tsx`
- Modify: `apps/web/src/App.tsx`, `apps/web/src/app.css`
- Test: `apps/web/src/lib/notebookChat.test.ts`

**Interfaces:**
- Consumes: Task 2/3.
- Produces: `notebookContext(sources: { title: string; content: string }[], budget?: number): string` (deterministic per-source share, whole budget respected); `chatRequest({ provider, key, model?, context, messages }): { url: string; init: RequestInit }`.

- [ ] **Step 1: Failing tests** – `notebookContext` keeps the budget, trims long sources, keeps short ones whole, orders by source order; `chatRequest` builds the Groq and OpenAI URLs, bearer key, system prompt containing the context, and never puts the key in the URL.
- [ ] **Step 2: Verify RED** – `WEB_TEST src/lib/notebookChat.test.ts`.
- [ ] **Step 3: Implement the pure helpers.**
- [ ] **Step 4: Sources panel** – add-source dialog (course document picker via the existing course files API, shared/private notes, paste text), list with remove, source text dialog.
- [ ] **Step 5: Chat panel** – messages from the server, send persists the user message, calls the provider, persists the assistant reply, errors as `Notice`; quick prompts (summary, study questions, key terms); clear chat; AI key block (provider `Select`, key `TextField` stored with `useStored`, hint that it stays in the browser).
- [ ] **Step 6: Layout CSS** – three columns from 1100 px, stacked below; tokens only.
- [ ] **Step 7: Checks + commit** – web tests, ui-gate, typecheck. `feat(web): notebook page with sources and chat`.

---

### Task 5: Docs and final checks

**Files:**
- Create: `apps/docs/docs/users/notebooks.mdx`
- Modify: `apps/docs/docs/developers/glossary.mdx`, `apps/docs/docs/developers/architecture.mdx`

- [ ] **Step 1: User page** – what a notebook is, importing material, the chat and the browser key, nothing is shared, no server AI.
- [ ] **Step 2: Glossary** – **Notebook** (German: *Lernheft*; code: `notebook`).
- [ ] **Step 3: Architecture** – one line that notebooks are personal and the chat runs in the browser.
- [ ] **Step 4: Build docs, run all checks** – `pnpm --filter @study/docs build`, ui-gate, typecheck, server and web suites; E2E stack if available.
- [ ] **Step 5: Commit** – `docs: notebooks`.

## Final verification

- `node infra/scripts/ui-gate.mjs`, `pnpm typecheck`, `pnpm test`, docs build.
- E2E stack (`./infra/test/stack.sh e2e`) if it can run; otherwise say so explicitly.
