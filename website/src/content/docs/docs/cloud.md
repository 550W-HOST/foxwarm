---
title: Foxwarm Cloud help
description: Spaces, the free weekly allowance, using Foxwarm Cloud from WeChat, Telegram and QQ, and common questions.
---

Foxwarm Cloud is an AI assistant you use in the browser, on your phone or your computer, with nothing to install. This page covers everyday use of Cloud. To run Foxwarm on your own computer or server, see the [Quick start](/docs/quick-start/).

## What is a space

A space is your own place on Foxwarm Cloud. It holds your assistant, all of your conversations, what it remembers and the files it makes for you. Each space has its own web address, and you can open it from any device by signing in with the same account.

**Getting a space:**

1. Open [cloud.foxwarm.net](https://cloud.foxwarm.net/) and sign in with an existing GitHub or Google account. Signing in only confirms it's you: Foxwarm can't see your repositories or read your email.
2. Choose a name for your space and apply. During the Beta, every application is reviewed by hand.
3. Once approved, sign in again with the same account to open your space. You can close the page while you wait.

**Topics:** Give each thing you're working on its own topic. "New topic" at the top of the sidebar starts a new one, and the sidebar lists your earlier topics. On a phone, the pen button at the top right starts a new topic and ☰ at the top left opens the sidebar. Preferences you have told it carry across topics.

**Simple and full mode:** Simple mode shows just the conversation and suits most people. Full mode is a workbench for people who know Foxwarm well, with all background work and settings in view. You can switch at any time from the menu under your name at the bottom left of the sidebar; your conversations stay the same.

## The free weekly allowance

During the Beta, each space has a free weekly allowance that pays for the AI models behind the assistant. Every conversation uses a little of it; longer work, such as research or making files, uses more.

**Where to see it:** Under your name at the bottom left of the sidebar, "This week's allowance" shows how much of it you have used, as a percentage. Select your name to open the menu: "This week's free allowance" there also shows when it renews, and "Model" in the same menu has the detailed figures.

**When it runs out:** Until it renews, the assistant can't reply, and work running in the background stops too. Where the reply would be, you'll see when your allowance renews. Your conversations, memory and files are all kept; nothing is lost.

**When it renews:** Automatically, at the same time every week. The time is shown in the menu and under "Model". After that, send a message, or press Retry on the failure notice, to pick up where you left off.

**If you don't want to wait:** If you have your own account with an AI model service (for example OpenAI), you can add it under "Model" › "Your own models". Your own service doesn't count toward the free allowance; that service bills you for it.

## Use it from WeChat, Telegram or QQ

Besides the web page, you can talk to your assistant from a chat app. It's the same assistant, and it remembers the preferences you told it on the web.

**Where to set it up:** Select your name at the bottom left of the sidebar, choose "Chat apps", then press "Connect a chat app". In full mode, open Channels in Management and press "Add channel".

### WeChat

1. Choose Weixin (WeChat) from the list. A QR code appears.
2. Scan it with WeChat on your phone and confirm the sign-in there. If the code expires, press "New code".
3. Press "Check sign-in". Once it's confirmed, you can message your assistant in WeChat.

The WeChat account that scanned the code is added to the people allowed to use it.

### Telegram

Telegram needs a bot of your own first:

1. In Telegram, find **@BotFather**, send `/newbot` and follow its prompts to name your bot.
2. BotFather replies with a token. Copy it.
3. Back in Foxwarm, choose Telegram from the list, paste the token into "Bot token" and press "Add and enable".
4. In Telegram, send `/whoami` to your bot; it replies with your user ID. Back in Channels, press Edit on this Telegram channel, add the ID under "Allowed user IDs" and save. From then on it answers you.

### QQ

QQ needs a bot application on the QQ Open Platform first, which gives you an App ID and a Client Secret to enter under "QQ Bot". This takes more steps than WeChat or Telegram; see [Channels and group chats](/docs/channels/#qq-bot) for details.

## Common questions

### Does it cost anything?

It's free during the Beta, with a free allowance every week. Only a model service you add yourself bills you.

### Who can see my conversations?

That depends on their role:

- **Administrators** can see and manage everything in the space, including all conversations, settings and members.
- **Members** can work in the Agents you choose and see all conversations of those Agents. You can also share individual sessions with them.
- **Guests** can only read and take part in the sessions you share with them.

Members and guests can ask the assistant to do things for them, so before sharing, also consider which tools that Agent can use and what it can read.

### How do I invite someone?

1. In Management, open Members, press Invite a member and enter their GitHub username or Google email.
2. Choose a Role. It starts as Guest, which needs at least one shared session. For a Member, add the Agents they can work in or create a personal assistant for them. An Administrator gets full access.
3. Press Invite.

They join the next time they sign in with that account. Invitations expire after 7 days.

### How do I sign out?

Open the menu and choose Sign out. In full mode, Sign out is in the settings menu.

### I have a new phone or computer

Open [cloud.foxwarm.net](https://cloud.foxwarm.net/), sign in with the same account and open your space. Your conversations live in the space, not on the device.

### A reply stopped or shows an error

Read the reason in the message first. If this week's allowance has run out, continue once it renews. Otherwise press Retry to try again, or Continue on work you stopped yourself; you can also send your message again.

### Can I install Foxwarm on my own computer?

Yes. Foxwarm is open source and runs on your own computer or server; this takes some technical knowledge. See the [Quick start](/docs/quick-start/).
