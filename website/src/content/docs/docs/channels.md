---
title: Channels and group chats
description: Reach a Session from Telegram, Matrix, QQ, WeChat or WeCom, bring it into a team group chat, and control who can talk to it.
---

A Channel carries messages between a chat app and Foxwarm Sessions. The managed adapters are Telegram, Matrix, WeWork (WeCom), Weixin (WeChat) and QQ Bot, and you can configure several instances of each.

Any chat conversation can be attached to any Session. The WebUI and the chat share one Session and one history, so you can work through something at your desk, then pick it up from your phone, or bring it into a group where others can ask questions.

## Bring a Session into a group chat

Suppose you have spent the morning with an agent in the WebUI working out a billing change, and now your team wants to know what changed.

1. Add your Foxwarm bot to the team's group in the chat app.
2. In the group, attach the conversation to that Session:

   ```text
   /channel attach tidepool/proration
   ```

3. Ask the agent to explain, for example *"@foxwarm give everyone a two-line summary of the change."* It answers with the whole Session history behind it.
4. Others in the group can ask follow-up questions directly. Each message reaches the agent with its sender's name, so it knows who is asking.

`/channel attach` moves the conversation off any Session it was attached to before, so you can point the same group at a different Session later.

Group members' messages enter the Session and the agent may use its tools to answer them. Before opening a Session to a group, check what that Agent can do and see. A dedicated Agent with narrower [rules](/docs/access-control/) is a good fit for Sessions that face other people.

## Add a Channel

Open **Management › Channels**, choose **Add channel** and pick a platform. (In Simple mode, choose **Chat apps** in the **Foxwarm** menu at the bottom left of the sidebar, then **Connect a chat app**.) Give each instance a unique **Channel ID**. For Weixin, follow the [QR sign-in steps](#weixin). For other platforms, enter the connection details and choose **Add and enable**. You can select an existing secret or enter a new credential to save as a secret.

For channels that receive messages, enter platform user IDs under **Allowed user IDs**, one per line. To find your own ID, send `/whoami` to the bot once it is connected. You can leave this blank and add users later with **Edit**. Check which Session receives the messages and which tools its agent may use.

Use **Edit in config file** for advanced settings or to apply the YAML examples below. Put all instances under a single `channels` mapping. Each key is a Channel ID, and `type` selects the adapter. Save or discard any file edits before returning to the form.

Saving changes, including **Enable** or **Disable**, reconnects only channels whose settings changed or that have an error; the others keep running. Disabling an instance keeps its settings. Check the save message and the status of each instance in **Channels**, or run:

```text
/channel status
```

## Telegram

```yaml
channels:
  telegram:
    type: telegram
    enabled: true
    botToken: "replace-with-your-bot-token"
    mainAttachUser: "your-telegram-user-id"
    allowedUsers:
      - "your-telegram-user-id"
```

Use the bot token for this Telegram bot and your numeric user ID as a string. `mainAttachUser` attaches that user's conversation to the main Session and includes the user in the allow list. Additional users belong in `allowedUsers`; configure their Session attachments separately.

## Matrix

```yaml
channels:
  matrix:
    type: matrix
    enabled: true
    homeserver: "https://matrix.example.com"
    accessToken: "replace-with-the-bot-access-token"
    botUserId: "@foxwarm:matrix.example.com"
    allowedUsers:
      - "@your-user:matrix.example.com"
```

The access token and `botUserId` must belong to the same bot account. Use full Matrix user IDs in the allow list. The conversation target is the room ID, which is different from a sender's user ID.

## Weixin

1. In **Management › Channels**, choose **Add channel → Weixin**. For an existing instance, use **Sign in** or **Sign in again** on its row or in the **…** menu.
2. Scan the QR code with Weixin and confirm on your phone. If the code expires, choose **New code**.
3. Select **Check sign-in**. If confirmation is still pending, check again after confirming on your phone.

Once confirmed, Foxwarm saves the token as a secret, enables the instance, adds any user ID returned by Weixin to `allowedUsers` and reconnects this channel. Other channels keep running. Signing in again replaces the token used by that instance. Review its allow list; `allowAllUsers: true` gives everyone who can reach the bot access.

After a reconnect or restart, an incoming message may be needed before Foxwarm can send to that user again because the reply context is kept in memory.

## QQ Bot

```yaml
channels:
  qq-primary:
    type: qqbot
    enabled: true
    appId: "replace-with-your-app-id"
    clientSecret: "replace-with-your-client-secret"
    allowedUsers:
      - "allowed-user-openid"
    requireMention: true
```

Use credentials from your QQ Bot application and the actual OpenIDs delivered for allowed users. The app must have access to the conversation and the relevant message events on QQ's side.

By default, a group message must mention the bot to trigger a turn. Foxwarm can retain a bounded amount of preceding ordinary group chat as context for that mention. To process ordinary group messages too, set `requireMention: false`; ordinary text is then batched over a fixed window, which defaults to five seconds. `groupBatchWindowMs: 0` disables that batching. Mentions and media are handled immediately.

C2C and group conversations support text and supported image/file attachments. Guild and guild-DM media are not supported. Conversation IDs use the forms `c2c:<openid>`, `group:<group-openid>`, `guild:<channel-id>`, and `dm:<guild-id>`; these identify destinations, not the users in `allowedUsers`.

## WeWork

For an intelligent bot using a WebSocket connection:

```yaml
channels:
  wework:
    type: wework
    enabled: true
    allowedUsers:
      - "allowed-user-id"
    aibot:
      stream: true
      websocket:
        enabled: true
        botId: "replace-with-your-bot-id"
        secret: "replace-with-your-bot-secret"
```

This mode receives messages without a public callback URL. `stream: true` keeps the response and tool progress in a stream card.

To use **HTTP callback** instead, configure `token`, `encodingAESKey`, `listenPort`, and `listenPath`, with the same values and reachable callback URL in the platform's bot configuration. Keep `aibot.websocket.enabled` off for that setup. A `webhookUrl` is a separate group-robot delivery option; it is not required just to receive intelligent-bot callbacks.

When both WebSocket delivery and a webhook are configured, ordinary proactive sends use the enabled WebSocket connection. A failed WebSocket send is not automatically resent through the webhook.

## Who can talk to the agent

Each Channel has an `allowedUsers` list of platform user IDs. Messages from anyone else get a short reply that shows their user ID and the snippet to add to `config.yaml` if you want to authorize them. Anyone can run `/whoami` to see their own ID.

To let everyone in one particular group talk to the agent, run this in that group:

```text
/channel dangerously-allow-all-users yes
```

This applies to that conversation only. People who are not on the allow list can then chat and ask questions there, but commands such as `/channel attach` and `/channel` still work only for allowed users. Turn it off with `no`.

## Session attachments

A Session attachment connects a specific Channel conversation to a Session. An instance ID such as `qq-primary`, a conversation ID such as `group:<group-openid>`, and a sender's OpenID are different values. Run `/channel info` in a conversation to see its IDs.

Ask the agent to inspect and attach the intended Channel conversation to the intended Session. Keep different users and purposes separate when they should not share conversation history or tool access. The agent's `send_to_channel` tool uses `<channel-instance-id>:<conversation-id>` for an explicit destination.

Normal replies are delivered to the attached conversation automatically. A send-only attachment requires explicit delivery. Opening a group to more senders also exposes the receiving agent to their text and files; use an appropriately restricted Agent and Node.

## Optional progress messages

For a Channel that uses ordinary text replies, add this inside its existing entry:

```yaml
channelProgress:
  intervalMs: 60000
```

Foxwarm then sends a brief tool-progress update during longer work. The interval is in milliseconds and must be between 30,000 and 1,800,000. Omit the setting or use `false` to disable it. WebUI and active WeWork stream cards use their own progress display.

## Check a connection

1. Open **Management › Channels** and check any save or reload warnings. Refresh the list to see the latest connection status.
2. Send a short message from an allowed user in the intended conversation.
3. Confirm the conversation is attached to the expected Session.
4. If messages arrive but replies fail, check the platform credentials, destination, and delivery permissions in `state/logs/`.

For manual control, use `/channel start <channel-id>`, `/channel stop <channel-id>`, or `/channel restart <channel-id>`. These use the configured instance ID, not the adapter type unless you chose the same name for both.
