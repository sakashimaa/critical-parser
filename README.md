# Telegram news parser

TypeScript cron script that reads public Telegram channel previews from `https://t.me/s/<channel>`, matches post text against keywords, and sends matching posts through `sendMessage`.

## Setup

```bash
npm install
cp config.example.json config.json
npm run build
```

Set secrets through environment variables:

```bash
export TELEGRAM_BOT_TOKEN="123456:bot-token"
export TELEGRAM_CHAT_ID="123456789"
```

`channels` can contain plain names, `@channel`, `https://t.me/channel`, or `https://t.me/s/channel`.

## Run

```bash
npm run start -- config.json
```

For a quick VPS connectivity check:

```bash
curl -I https://t.me/s/durov
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe"
```

## Cron example

Runs every 5 minutes:

```cron
*/5 * * * * cd /path/to/critical-parser && TELEGRAM_BOT_TOKEN="123456:bot-token" TELEGRAM_CHAT_ID="123456789" npm run start -- config.json >> parser.log 2>&1
```

The script stores the last processed post id per channel in `stateFile`, so repeated cron runs do not send the same post again. It also creates a temporary lock file next to `stateFile` to prevent overlapping cron runs from processing the same posts in parallel.

Telegram preview pages only expose recent public posts, not unlimited channel history.
