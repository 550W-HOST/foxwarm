# Unit: webui-composer-mentions

Files: packages/webui/src/composerMentions.ts, packages/webui/src/messageReference.ts, packages/webui/src/components/useComposerMentions.ts, packages/webui/src/components/ComposerMentionMenu.tsx, packages/webui/src/components/ComposerMenu.tsx, packages/webui/src/components/MessageReferenceChip.tsx, dotnet/Foxwarm/Sessions/UserTextReferences.cs, packages/webui/test/composerMentions.test.mjs, packages/webui/test/mainHostComposerMentions.e2e.mjs, dotnet/Foxwarm.Tests/UserTextReferencesTests.cs
Secondary files: packages/webui/src/components/InlineComposerEditor.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/composerDraft.ts, packages/webui/src/composerEditorModel.ts, packages/webui/src/messageQuote.ts, dotnet/Foxwarm/Channels/WebUi/WebUiTurnIndex.cs, dotnet/Foxwarm/Sessions/SessionAutoTitle.cs, dotnet/Foxwarm/Sessions/HistorySearchSnippet.cs, dotnet/Foxwarm/Channels/WebUi/WebUiSessionFind.cs

## Purpose

Typing `@` in the composer names a Session, Node, model, file or folder without copying its ID. The pick is one chip in the draft, one tag in the sent text and a chip again in the sent message.

## Wire form

At its place in the user's own text, as a [quote](./webui-message-quote.md#wire-form) is:

| Tag | Names |
|---|---|
| `<ref session="full ID">display name</ref>` | A Session |
| `<ref session="full ID" notify="true">display name</ref>` | The same, with its switch on (below) |
| `<ref node="ID"/>` | A Node |
| `<ref node="ID" path="absolute path"/>` | A file, or a folder when the path ends with its separator; the path is written as its own platform writes it |
| `<ref model="model key"/>` | A model |

`&`, `"`, `<` and `>` are escaped in values and names. Attribute order is fixed. Any other shape is ordinary text. `messageReference.ts` owns the form; `parseUserTextSegments` is the only browser parser of a whole message. `UserTextReferences.Names` reads the same form on the server.

`notify` is only carried so far: drafts, undo, copy and the parser keep it, but nothing sets it or acts on it.

## Behavior

**Trigger.** An `@` counts at the start of a line, after whitespace, opening or separating punctuation, a chip, or Chinese, Japanese and Korean text. Typing or deleting opens the menu; moving the caret, undo and restored drafts never do. Text stays ordinary until a row is picked. Escape closes the menu for that `@`. The menu disappears when nothing matches, and Enter then does what it always does. Slash commands keep their own menu.

**Search.** Sessions, Nodes, models, files, in that order. Without text: recently opened Sessions, Nodes, models, and `./` and `~/` as ways in. With text: `/session-list/search` in its own ranking, limited to matches of the Session's name, ID or Agent; Nodes and models are filtered in the browser; files are the entries of the working directory. The highlighted row stays when later answers add rows above it.

**Paths.** `/`, `~/` and `./` list the Session's current Node, `./` from its working directory. Choosing an online Node writes `node:~/` and goes on from there; "Only node" ends with the Node alone, and an offline Node is picked directly. Choosing a folder goes into it, "Use this folder" ends. Fifty entries show at most, folders first and hidden ones last.

**Requests.** Folder listings use `GET /api/vscode-web/fs/read-directory`. Its `path=~` lists the home directory and returns the absolute `path`; the browser never derives a home itself. A Node too old to know `~` answers `InvalidPath`; the menu says so and offers `/`. A listing no longer asked for is aborted, and one without an answer after 15 seconds fails with Retry. Each source fails alone and leaves only its own rows out.

**Chips.** `reference` segments follow every [composer chip](./webui-chat-composer.md) rule, in the pending editor too. A folder picked under the home directory shows `node:~/…` in the draft. The sent text holds only the absolute path, so the sent chip shows that. Pasting text that holds tags brings the chips back.

**Sent messages.** A Session opens through the Chat's `onOpenSession`, a file in `NodeFileViewer`; Nodes, models and folders are plain. Nothing checks a target in advance. One-line previews, turn previews, automatic title input, search snippets and Find read a reference as its name.

**Viewers.** A member sees the Sessions search returns to them, the models their composer offers, and files only on a Node `node-access` opens for them; the Nodes group is absent. Simple mode offers Sessions only. Guests have no menu.

**Surface.** `ComposerMenu` is shared with slash commands. Its height ends below the Chat's top and the phone's floating header, and follows the on-screen keyboard.

## Design Decisions

### D-webui-composer-mentions

[2026-12-30, user] The composer supports `@` for Sessions, Nodes, files and models, so that one sentence can say: have this Session start several Sessions on that model, in that folder of that machine. All four kinds come together. Mentioning a Session only refers to it: nothing is sent to it.

[2026-12-30, coordinator] References carry IDs and no content, state or description. They grant nothing. There is no system prompt text for them and no change to history projection, so request prefixes are untouched ([request prefix stability](../overview.md#d-request-prefix-stability)). An unresolved `~` is reported, never guessed.
