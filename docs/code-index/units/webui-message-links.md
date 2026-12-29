# Unit: webui-message-links

Files: packages/webui/src/components/referenceLinks.ts, packages/webui/test/referenceLinks.test.mjs, packages/webui/test/mainHostMessageLinks.e2e.mjs
Secondary files: packages/webui/src/components/AssistantMarkdown.tsx, packages/webui/src/components/markdownRenderer.ts, packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/components/briefMarkdown.ts, packages/webui/src/components/SessionBrief.tsx, packages/webui/src/App.tsx, templates/agents/00_SYSTEM.md

## Purpose

References written in prose become links to what they name. Assistant replies in Chat and the [Session brief](./session-brief.md) share this recognition.

## Grammar

`referenceLinks.ts` owns what counts as a reference in running text; [`parseSearchReference`](./webui-global-search.md#behavior) validates each match, so no other syntax or marker exists.

- `msg#N`, `msg#N-M` and `B#N`, alone (the Session showing the text) or after `sessionId=<id> ` or an `<agent>/<session> ` ID; a Task ID alone.
- A match may touch Chinese characters and punctuation. It can't start inside an ASCII word or a path, or run on into one.
- Any other word before `msg#` is prose. Only the copied prefix or an ID containing `/` names another Session.
- Inline code that is exactly one reference links as a whole. Longer inline code, fenced code, Markdown and HTML links, and math are left alone.
- The link's text is what was written, so copying, quoting and Find read the same as without links.

## Behavior in replies

Only the model's reply text is linked: not user messages, tool arguments or results, or inter-Session cards. Nothing checks in advance that a target exists.

| Reference | Opens |
|---|---|
| This Session's message or summary (bare, or its ID or alias) | In this Chat, by the path a [quote](./webui-message-quote.md#behavior) takes, with the same fallback |
| Another Session's message | App `openSessionAtMessage` ([global search](./webui-global-search.md#behavior)); the Search tab when it can't be shown |
| Another Session's `B#N` | The same, after looking up the block's first original message |
| Task ID | App `openTask` |

"This Session" is the Chat's Session ID, its record's ID and the earlier IDs in the App's Session list. Popup and embedded Chats have no list, so there an earlier ID is taken for another Session and stays plain.

A jump that has to look something up first (the Session, a block, then the message itself) is dropped, including its Search fallback, when the user meanwhile opens another reference, Task, Session, tab or page. `beginJump` in `globalSearch.ts` numbers jumps; App also compares where the user is. Global search shares this through `openSessionAtMessage`.

A surface links only what it can open. The workbench Chat links everything. Popup and embedded Chats have no App openers, so they link only their own Session's references. Simple mode, read-only child views, members and guests keep plain text: `ReferenceLinksContext` is null there, and a timeline outside Chat (the Search tab) has no provider.

Briefs keep their own availability ([Session brief](./session-brief.md)) and open every message reference through App.

## Rendering

The renderer emits `a.foxwarm-ref[data-reference]` with `href="#"` before sanitization; replies allow that bare fragment and no other. `ReferenceLinks.key` names what `accepts` depends on and is part of the [assistant Markdown cache](./webui-chat-shared.md#d-webui-assistant-markdown-cache) key. With both App openers the output doesn't depend on the Session. Links are a pure function of a block's text and that key, so streaming leaves earlier blocks' DOM in place.

## Model guidance

The base system prompt tells the model that a reply's `sessionId=<id> msg#<seq>` or bare `msg#<seq>` becomes a link ([request prefix stability](../overview.md#d-request-prefix-stability): a fixed line in the base prompt).
