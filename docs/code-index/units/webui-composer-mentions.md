# Unit: webui-composer-mentions

Files: packages/webui/src/composerMentions.ts, packages/webui/src/messageReference.ts, packages/webui/src/nodeFolders.ts, packages/webui/src/components/useComposerMentions.ts, packages/webui/src/components/ComposerMentionMenu.tsx, packages/webui/src/components/ComposerMenu.tsx, packages/webui/src/components/MessageReferenceChip.tsx, dotnet/Foxwarm/Sessions/UserTextReferences.cs, dotnet/Foxwarm/Sessions/NotifiedSessions.cs, dotnet/Foxwarm/Sessions/SessionManager.NotifiedSessions.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Notify.cs, packages/webui/test/composerMentions.test.mjs, packages/webui/test/mainHostComposerMentions.e2e.mjs, packages/webui/test/mainHostNotifiedSessions.e2e.mjs, dotnet/Foxwarm.Tests/UserTextReferencesTests.cs, dotnet/Foxwarm.Tests/Channels/WebUiNotifiedSessionsTests.cs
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

`notify` tells the models which Sessions also have the message. It never causes a delivery: the request's `notifySessions` field does ([below](#also-sending-to-a-session)).

## Behavior

**Trigger.** An `@` counts at the start of a line, after whitespace, opening or separating punctuation, a chip, or Chinese, Japanese and Korean text. Typing or deleting opens the menu; moving the caret, undo and restored drafts never do. Text stays ordinary until a row is picked. Escape closes the menu for that `@`. The menu disappears when nothing matches, and Enter then does what it always does. Slash commands keep their own menu.

**Search.** Sessions, Nodes, models, files, in that order. Without text: recently opened Sessions; Nodes and models, those last picked from this menu first and the others in their usual order; and `./` and `~/` as ways in. Recent picks are browser-local, stored as recent Sessions are (`globalSearch.ts`). With text: `/session-list/search` in its own ranking, limited to matches of the Session's name, ID or Agent; Nodes and models are filtered in the browser; files are the entries of the working directory itself, never of the folders in it. The highlighted row stays when later answers add rows above it.

**Spaces and no match.** After a space the menu stays only while a name holds the whole text, spaces included, from the start of a word (`holdsWords`): `@Test su` finds "Test suite", while `@Test please look` closes it and Enter is ordinary again. The Sessions already found answer for longer text once they are all there are (`covers`), so a sentence that goes on after an @ sends no search per word. Moving the caret back from that sentence to the name doesn't reopen the menu. When nothing at all matches, one line that can't be chosen and takes no key (the header then names only Esc) says that `@./` and `@~/` browse files. It shows only where files can be browsed and while the text may be a name (`mayBeName`): not after a space or sentence punctuation, nor past 8 characters with Chinese or Japanese, which goes on without spaces.

**Paths.** `docs/` and `docs/che` read as `./docs/` and `./docs/che` when `docs` is a folder in the working directory (`relativeMentionPath`); a path with a Node or a root in front is read first. While a Node ID or model key begins with the same text (`local/…`), the menu stays a search and its Files group lists that folder. Session IDs look the same (`docs/suite`), so such a path is searched for too: matching Sessions stand above the folder's rows, which stay the first choice. A path with `./` in front lists files only. `/`, `~/` and `./` list the Session's current Node, `./` from its working directory. A Session without its own cwd starts at the default one: `GET /api/sessions/{id}/default-cwd` answers with `SessionManager.DefaultCwdAsync`, which Node selection also uses, and never stores it; a member's `node-access` already names it. Only an unknown default shows the hint. A drive path takes either slash. Choosing an online Node writes `node:~/` and goes on from there; "Only node" ends with the Node alone, and an offline Node is picked directly. Choosing a folder goes into it, "Use this folder" ends. That row waits until the folder is known to exist, from its own listing, its parent's, or as the working directory: `@docs/ compare with /src/` also reads as a path, and Enter must not take the sentence for one. Fifty entries show at most, folders first and hidden ones last. A listing is sorted once and keeps its latest filter result, so typing and other groups' answers don't sort a large folder again.

**Requests.** Folder listings use `GET /api/vscode-web/fs/read-directory` (`readFolder`, shared with New agent's [folder picker](./webui-agent-creation.md#template-form)). Its `path=~` lists the home directory and returns the absolute `path`; the browser never derives a home itself. A Node too old to know `~` answers `InvalidPath`; the menu says so and offers `/`. A listing no longer asked for is aborted, and one without an answer after 15 seconds fails with Retry. Each source fails alone and leaves only its own rows out. Answers belong to one `@`: they are dropped in the render that closes it, not in an effect. Keys render before effects' updates, so the next `@` would take the old answers for its own and never ask.

**Chips.** `reference` segments follow every [composer chip](./webui-chat-composer.md) rule, in the pending editor too. A folder picked under the home directory shows `node:~/…` in the draft. The sent text holds only the absolute path, so the sent chip shows that. Copying a selection with references also puts the text on the clipboard as `application/x-foxwarm-draft`. Pasting that brings the chips and pasted blocks back at any length, and the text between them follows the pasted-block size rule on its own. Text from elsewhere follows that rule first; only shorter text gets its tags back as chips.

**Sent messages.** A Session opens through the Chat's `onOpenSession`, a file in `NodeFileViewer`; Nodes and models are plain. A long path shows the Node and its last two names (`laptop:…/proj/app`), with the full path as tooltip. The viewer names a file's full path; a folder, or a file this reader can't open, shows its full path in place when clicked. The hidden part stays in the text, so copying, quoting and Find have all of it. Nothing checks a target in advance. One-line previews, turn previews, automatic title input, search snippets and Find read a reference as its name.

**Viewers.** A member sees the Sessions search returns to them, the models their composer offers, and files only on a Node `node-access` opens for them; the Nodes group is absent. Simple mode offers Sessions only. Guests have no menu.

**Surface.** `ComposerMenu` is shared with slash commands. Its height ends below the Chat's top and the phone's floating header, and follows the on-screen keyboard.

## Also sending to a Session

**Choice.** A Session chip, except the current Session's own, holds the checkbox "Also send to it", off by default. It works by pointer, touch and keyboard, keeps the caret, is one undo step and is stored with the draft. Pasted references are always unticked.

**Request.** `POST /api/sessions/{id}/message` takes `notifySessions`, an array of Session IDs; the browser fills it from the draft's chips. A Session that is missing, archived, being deleted, frozen for transfer, the current one, or not open to this sender refuses the whole message with 409 `notify_unavailable` and its `sessionId` and `reason`; a Session the sender can't open reads like a missing one. The same check runs again at admission. The browser puts a refused message back into the composer with the reason beside it, but only into an empty one, decided when the edit is made (an input method can delay it). Newer text may be meant for other Sessions, so otherwise the message stays in the pending list with its attachments and reason, to be edited or deleted there. Session commands can't be sent this way: the composer keeps a ticked command and says so, and the server refuses one.

**What the models read.** Both messages hold the same body, images and attachments. The current Session's channel tag adds one sentence to its hint (`NotifiedSessions.SourceNote`). The copy is channel input too, with `sourceSessionId`, `sourceSeq`, `replyTargetSessionId` and `replyVia="send_to_session"`, and `TargetNote` in its hint. Each is written once with its message; other messages and the system prompt don't change. In hosted mode a stored attachment is copied to the target Agent's files under the same relative path.

**Delivery.** The choice stays in the queued item (`notify`) until the message is written to history. That save moves it to `meta.notifyDeliveries` with the message number, so a withdrawn message sends nothing. `SessionManager.NotifiedSessions` then delivers each copy through normal input admission, one target at a time. The target records the delivery's random ID in `meta.acceptedNotifyIds` in the same save as the input; the source removes the entry afterwards. A restart in between repeats the delivery; the source reads the target's receipt (the latest 256) before it checks whether the target can receive, so a copy that arrived is never reported as failed. Only an append that recorded copies starts a delivery (`CanonicalAppendPreparation.Notifies`); loading a Session resumes what is left. Entries count in the catalog's `queue_length`, so startup and hosted wakeups load their Session. External runtimes, steering and Stop write input through the same append and need nothing of their own.

**Failure after acceptance.** The source gets a notice (`__meta.notifyFailure`) that no model reads, in the save that ends the delivery. Other targets are unaffected. Access is decided when the message is accepted, as for any queued input.

**Identity.** The copy keeps the user's `sender` and `author`, so its turn has the same initiator, approvals and permissions as a message typed there. For New result and push it counts as input from another Session (`__meta.notifiedBy`): the answer goes to the Session the user wrote in.

**Display.** The sent chip says what became of the copy when `__meta.notifiedSessions` lists the Session; text alone never shows that. "Also send to it" stays until the message is in the history and while the Session record's `notifyDeliveries` (`{seq, sessions}` of the undelivered copies, absent when there are none) names it. Then it says "Also sent to it", or "Not sent to it" when a loaded failure notice carries the same message number (`notifyFailure.seq`). A failure notice outside the loaded messages isn't known to the chip. Every settled delivery publishes the source's state. The copy is a Session message card with the source's name, which opens the original message, and "Your message" or the author's name.

## Design Decisions

### D-webui-notified-sessions

[2026-12-30, user] A mention can also be ticked "Also send to it", for "@another Session, look at this". The current Session still receives the message and runs, and decides itself whether any of it is meant for it. The mentioned Session answers to the current Session. Notes for the models describe the situation instead of giving instructions.

[2026-12-30, coordinator] Only the user's tick sends: the targets travel in a structured field and are never read from text. A copy leaves after its message has a number, once per target. A target that can't receive it stops the whole send, and later failures show in the current Session.

### D-webui-composer-mentions

[2026-12-30, user] The composer supports `@` for Sessions, Nodes, files and models, so that one sentence can say: have this Session start several Sessions on that model, in that folder of that machine. All four kinds come together. Mentioning a Session only refers to it: nothing is sent to it unless the user ticks it.

[2026-12-30, coordinator] References carry IDs and no content, state or description. They grant nothing. There is no system prompt text for them and no change to history projection, so request prefixes are untouched ([request prefix stability](../overview.md#d-request-prefix-stability)). An unresolved `~` is reported, never guessed.
