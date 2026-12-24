---
title: MangaSetu Telegram Bridge
emoji: 📚
colorFrom: purple
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---

# MangaSetu Telegram MTProto Bridge (Up to 2 GB PDF Streaming)

## Required Secrets (Space Settings -> Variables and secrets -> New secret)
- `TG_API_ID` — Telegram API ID from https://my.telegram.org
- `TG_API_HASH` — Telegram API Hash from https://my.telegram.org
- `TG_BOT_TOKEN` — Bot token from @BotFather (e.g. @Mangafiles_bot)
- `TG_CHANNEL_ID` — (Optional) Default chat/channel ID (e.g. `-1001234567890` or your chat_id)
- `BRIDGE_SECRET` — (Optional) Shared secret token matching Cloudflare Worker `BRIDGE_SECRET`
