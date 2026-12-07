# Workout Telegram bot

Forward your workout messages to the bot. It saves them and replies with volume (weight × reps)
per lift, per day and per week, as text bar charts. Runs free on Cloudflare Workers + D1.

## Log format

```
Snatch Deadlift      <- exercise name (same name = same lift; capitals/spaces don't matter)
40kg 6x/6x           <- weight, then sets split by "/"
50kg 6x/4-2          <- 4-2 = cluster set, counts as one set of 6
30kg 5x4             <- 4 sets of 5
Pull Ups             <- no "kg" = bodyweight, counted in reps
5x/5x/5x/2x
```

Forwarded messages are saved under the day they were originally sent.
To set the day yourself, put the date on the first line: `2026-12-03`.
To load your history, select your old workout messages in Telegram and forward them all at once.

## Commands

| | |
|---|---|
| `/today`, `/day 2026-12-03` | one day, per lift |
| `/week`, `/lastweek` | volume per day (bars) and per lift |
| `/weeks` | total volume, last 8 weeks (bars) |
| `/lifts` | every lift: this week · last week · all time, top weight |
| `/lift snatch deadlift` | one lift: weekly volume (bars), recent sessions, top weight |
| `/undo` | delete the last message you saved |
| `/export` | all sets as CSV |

## Setup (once, on a computer with Node.js)

1. Telegram → **@BotFather** → `/newbot` → copy the token.
2. In this folder:
   ```
   npx wrangler login
   npx wrangler d1 create workout-bot          # copy the database_id into wrangler.toml
   npx wrangler d1 execute workout-bot --remote --file=schema.sql
   npx wrangler secret put BOT_TOKEN           # paste the token
   npx wrangler secret put WEBHOOK_SECRET      # type any long random string
   npx wrangler deploy                         # prints https://workout-bot.<you>.workers.dev
   ```
3. Open `https://workout-bot.<you>.workers.dev/setup?key=<WEBHOOK_SECRET>` in a browser. It should show `"ok":true`.
4. Message the bot `/start`. It replies with your user ID. Put that ID in `ALLOWED_USERS`
   in `wrangler.toml`, set `TZ_NAME` to your timezone, then `npx wrangler deploy` again.
5. Optional, in @BotFather: `/setjoingroups` → Disable, so nobody can add the bot to a group.

## Privacy

- Only user IDs in `ALLOWED_USERS` can save or read data. Once it's set, everyone else is ignored
  without a reply. Group chats and channels are always ignored.
- Your workouts are stored in your own Cloudflare D1 database. The bot token and webhook secret
  are Cloudflare secrets, never in this repo.
- Anyone can still find the bot by its username in Telegram search; they just get no response.
