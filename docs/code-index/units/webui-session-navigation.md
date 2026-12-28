# Unit: WebUI Session navigation handoff

Files: packages/webui/src/preparedChatHistory.ts
Secondary files: packages/webui/src/App.tsx, packages/webui/src/components/useChatConversationSync.ts, packages/webui/src/components/WorkbenchContentHost.tsx

## Purpose and symbols

`prepareChatHistory` prepares a single explicit target in its chosen view. `conversationOpening` is shared with the mounted reader; `takePreparedConversation` consumes a matching page and control snapshot. Detailed and Grouped use `peekPreparedChatHistory` to seed active history. `discardPreparedChatHistory` releases cancelled handoffs. Entries are short-lived, bounded and never stored on disk.

Each pending navigation starts from the tab ID in the current URL. A previous selection may already have changed the hash while the rendered route still names its predecessor. Delivering that pending `hashchange` must not cancel a newer selection. App owns latest-intent cancellation, the synchronization hook owns normal reconciliation, and the stable content host owns only temporary inert/visual state. Canonical contract and native checks: [Session navigation](../threads/webui-session-navigation.md).
