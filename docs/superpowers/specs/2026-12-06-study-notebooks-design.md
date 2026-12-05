# Design: Study notebooks (NotebookLM-style)

Date: 2026-12-06
Branch: `feat/study-notebooks` (new, from the Classroom branch so migrations chain after 0010)

## Intent and why

The student wants a NotebookLM-style place to study: collect material from what is
already in Study Manager (course documents, shared and private notes, or pasted text),
keep it in notebooks, and ask questions or generate study aids grounded in that
material. They asked for a sidebar entry and the ability to import existing materials.

## Goals

- Private notebooks per user: create, rename, delete.
- Import sources into a notebook: a course document (its extracted text), a
  course's shared notes, a course's private notes, or pasted text.
- View sources, remove them, and see their text.
- A chat grounded in the notebook's sources, with quick prompts (summary, study
  questions, key terms), and persisted conversation history.
- Works without any AI key for collecting and reading; the chat needs the user's
  own key.

## Non-goals

- Sharing notebooks with other users or with courses (private for now).
- Uploading new files inside a notebook (files stay in courses; the notebook
  imports them).
- Generating audio, mind maps, or flashcards from notebooks.
- Citations with exact source spans (answers name the source titles in the prompt
  but are not span-verified).
- MCP tools for notebooks (not requested; the Classroom MCP tools are separate).
- Any LLM call from the server.

## Anti-goals

- A notebook source from a course the user cannot see.
- One user reading or changing another's notebook.
- Sending notebook content to Study Manager's server for inference, or storing a
  user's API key on the server.
- Losing a notebook's history on a failed request.

## Constraints and decisions

- ADR 0002: no AI on the server. The chat is a browser call to an OpenAI-compatible
  endpoint with the user's own key, like transcription. The CSP already allows
  `api.groq.com` and `api.openai.com`; no Caddy change.
- The key and provider are stored in the browser only (`lib/stored.ts`), never sent
  to Study Manager. Reuse the Groq/OpenAI provider choice pattern from
  `TranscriptionSettings`.
- Text extraction for documents exists inside the search indexer
  (`apps/server/src/search/search.ts`). Export one helper (`fileText`) and use it in
  both the indexer and the notebook import, so PDFs/DOCX/TXT behave the same.
- Permissions in the domain: importing a file or notes requires `requireRole`
  viewer on its course; a course you cannot see "does not exist" (`notFound`).
- Source text is a snapshot at import time (later edits to notes/files do not change
  it); the UI says so.
- Each source's stored text is capped (e.g. 200 000 characters) and the chat context
  is truncated deterministically (per-source share, total budget ~60 000 characters)
  with a pure, unit-tested function.
- Notebooks are personal: `userId` owns them; routes use `who(request)`.

## Data model (Drizzle migration after 0010)

- `notebooks`: `id` uuid PK, `userId` uuid FK profiles cascade, `title` text,
  `createdAt`, `updatedAt` (raised on source/message changes).
- `notebook_sources`: `id` uuid PK, `notebookId` FK cascade, `kind` text
  (`file` | `shared_note` | `private_note` | `text`), `title` text, `courseId` uuid
  FK courses set null, `fileId` uuid FK files set null, `content` text,
  `createdAt`.
- `notebook_messages`: `id` uuid PK, `notebookId` FK cascade, `role` text
  (`user` | `assistant`), `content` text, `createdAt`.

## Server (`apps/server/src/domain/notebooks.ts`, routes in `http/routes/notebooks.ts`)

- `list(userId)`: notebooks with source and message counts, newest first.
- `create(userId, { title })`, `rename(userId, id, title)`, `remove(userId, id)`.
- `get(userId, id)`: notebook, sources (metadata + content), messages.
- `addFileSource(userId, notebookId, fileId)`, `addNoteSource(userId, notebookId, courseId, kind)`,
  `addTextSource(userId, notebookId, { title, content })`; duplicates of the same file/note
  in a notebook are skipped (`already_imported`).
- `removeSource(userId, notebookId, sourceId)`.
- `addMessage(userId, notebookId, { role, content })`, `clearMessages(userId, notebookId)`.
- Routes: `GET/POST /api/notebooks`, `GET/PATCH/DELETE /api/notebooks/:id`,
  `POST /api/notebooks/:id/sources`, `DELETE /api/notebooks/:id/sources/:sourceId`,
  `POST /api/notebooks/:id/messages`, `DELETE /api/notebooks/:id/messages`.
- Shared types in `packages/shared` for the web client.

## Web

- Sidebar: `NavItem` "Notebooks" (icon `note`) in the main section, active on
  `/notebooks*`; phones reach it from the subjects area? Keep the phone tab bar
  unchanged (four tabs are fixed); the sidebar entry and the command palette
  route suffice. Add the page to the command palette if it lists pages.
- `/notebooks`: header with "New notebook", a list of notebook cards (title,
  sources, messages, updated), open/rename/delete (delete with `ConfirmDialog`).
- `/notebooks/:id`: NotebookLM-style layout, three panels at wide widths, stacked
  on phones:
  - Sources: add-source dialog (course document picker, shared/private notes of a
    course, paste text), list with remove, click to read.
  - Chat: message history, input, send, quick prompts, "clear chat".
  - AI settings when no key is stored: provider select + key field (browser only).
- Chat request: system prompt with the study context and source excerpts, the
  conversation, `stream: false`; provider endpoints
  `https://api.groq.com/openai/v1/chat/completions` (`llama-3.3-70b-versatile`) and
  `https://api.openai.com/v1/chat/completions` (`gpt-4o-mini`). Errors as `Notice`.
- All strings in `en.ts`/`de.ts`; only `@study/ui` building blocks; hooks before
  early returns; laptop and phone widths.

## Tests

- Server: ownership (another user cannot read/change), file import permission,
  note import, duplicate skip, text/char cap, message validation, route auth.
- Web: `notebookContext` truncation and chat request building as pure functions.
- i18n parity test.
- Docs build; E2E if the stack is available.

## Docs

- User page `apps/docs/docs/users/notebooks.mdx`: what a notebook is, importing
  material, the chat and the browser key, no sharing.
- Developer `architecture.mdx`: notebooks as a personal area; no AI on the server.
- Glossary: **Notebook** (German: *Lernheft*; code: `notebook`).

## Decisions left to the builder

- Exact layout CSS and panel order, following `CourseView`/`SettingsView`
  patterns; copy wording.
- Whether to add a Playwright spec (only if cheap against the seeded stack).
