# Getting Started

## What is Cordsim?

A mock server for Discord REST API v10.  
It lets you automate testing of bots and apps without connecting to the real Discord.

**What it can do:**

- Send, fetch, edit, and delete messages
- Reactions, pins, Webhooks
- Guild / channel / member / role operations
- OAuth2 flows (Authorization Code / Client Credentials)
- File attachments
- Audit log entries and AutoMod rules that act on what users write
- Permissions, role hierarchy and timeouts: requests fail with the same errors
  as on Discord
- Rate limits (`RATE_LIMIT=true`) and any other error on demand
- Gateway (WebSocket): Identify / Heartbeat / Resume, sharding, client commands,
  and Dispatch events for everything a request changes

**What it cannot do:**

- Voice / video connections (voice _states_ work, see [test-api.md](./test-api.md))
- ETF/zlib compression

---

## 1. Start the server

### Docker (recommended)

```bash
docker run -p 3000:3000 ghcr.io/drbroty/cordsim:latest
```

To persist data:

```bash
docker run -p 3000:3000 -v cordsim-data:/data ghcr.io/drbroty/cordsim:latest
```

### Docker Compose

```bash
# Download compose.yaml and start
curl -O https://raw.githubusercontent.com/DrBroty/cordsim/master/compose.yaml
docker compose up -d
```

### Local (Node.js + pnpm; see `.node-version` for the exact version)

```bash
git clone https://github.com/DrBroty/cordsim
cd cordsim
pnpm install
pnpm dev     # Dev mode (auto-restarts on file changes)
```

Verify it's running:

```bash
curl http://localhost:3000/_mock/health
# → {"status":"ok","version":"1.0.0","db":"ok","uptime":1}
```

---

## 2. Set up a Bot

Cordsim keeps track of which Bot tokens are valid.  
Before running your tests, register a token and Guild via `/_test/setup`.

```bash
curl -X POST http://localhost:3000/_test/setup \
  -H "Content-Type: application/json" \
  -d '{
    "token": "Bot mytoken",
    "user": {
      "id": "111111111111111111",
      "username": "MyTestBot"
    },
    "guilds": [
      {
        "id": "222222222222222222",
        "name": "My Test Server",
        "channels": [
          { "id": "333333333333333333", "name": "general", "type": 0 },
          { "id": "444444444444444444", "name": "logs",    "type": 0 }
        ]
      }
    ]
  }'
```

> All `id` fields are optional. When omitted, a Discord-compatible Snowflake ID is generated automatically.

---

## 3. Call the API

Once set up, you can make requests using the same URL format as the real Discord API.

### Send a message

```bash
curl -X POST http://localhost:3000/api/v10/channels/333333333333333333/messages \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello, Cordsim!"}'
```

```json
{
  "id": "1513052391153471489",
  "content": "Hello, Cordsim!",
  "author": { "id": "111111111111111111", "username": "MyTestBot", "bot": true },
  "timestamp": "2026-06-07T10:00:00.000Z",
  ...
}
```

### List messages

```bash
curl http://localhost:3000/api/v10/channels/333333333333333333/messages \
  -H "Authorization: Bot mytoken"
```

### Create and execute a Webhook

```bash
# Create
WH=$(curl -s -X POST http://localhost:3000/api/v10/channels/333333333333333333/webhooks \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Webhook"}')

WH_ID=$(echo $WH | jq -r '.id')
WH_TOKEN=$(echo $WH | jq -r '.token')

# Execute
curl -X POST "http://localhost:3000/webhooks/$WH_ID/$WH_TOKEN?wait=true" \
  -H "Content-Type: application/json" \
  -d '{"content": "Webhook message!"}'
```

---

## 4. URL formats

All of the following formats are accepted.

| URL format              | Behavior                       |
| ----------------------- | ------------------------------ |
| `/api/v10/channels/...` | Recommended (Discord standard) |
| `/api/channels/...`     | Handled as v10                 |
| `/channels/...`         | Handled as v10                 |

> Anything other than v10, such as `/api/v9/`, returns `400 (50041)`.

---

## 5. Reset test data

You can reset data before and after each test case.

```bash
# Delete all messages and Webhooks (Bot / Guild / Channel are kept)
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{}'

# Reset only a specific Bot's data
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{"token": "Bot mytoken"}'
```

For full details on the test control API → [test-api.md](./test-api.md)

---

## 6. Seed data automatically at startup (SEED_FILE)

Instead of calling `/_test/setup` every time, you can load data automatically at startup.

```bash
pnpm build && SEED_FILE=/path/to/seed.json pnpm start
```

See `seed.example.json` for the format of `seed.json`.

---

## 7. Disable authentication (DISABLE_AUTH)

If you want to allow access with any token:

```bash
pnpm build && DISABLE_AUTH=true pnpm start
```

> Tokens that have been set up continue to work with their registered user information.  
> Unregistered tokens are treated as a dummy Bot (`MockBot`).

### Test a bot with limited permissions

By default the bot owns the guilds you set up, so it may do everything. Give
`bot_permissions` to have somebody else own the guild; the bot then gets a
managed role with these permissions, like a bot added through an invite link.
What `@everyone` may do is allowed as well.

```json
{ "name": "Test Guild", "bot_permissions": "268435456" }
```

This bot may manage roles, but only below its own. Everything else is answered with `403` and `50013: Missing Permissions` or
`50001: Missing Access`. See [test-api.md](./test-api.md#permissions).
`ENFORCE_PERMISSIONS=false` turns the checks off.

---

## 8. Connect to the Gateway (WebSocket)

Connecting to the URL returned by `/gateway/bot` (`ws://localhost:3000`) lets you receive Dispatch events (such as `MESSAGE_CREATE`) after completing the HELLO → IDENTIFY → READY handshake.

```javascript
import WebSocket from 'ws'

const ws = new WebSocket('ws://localhost:3000')
ws.on('message', (raw) => {
  const payload = JSON.parse(raw.toString())
  if (payload.op === 10) {
    // HELLO -> IDENTIFY
    ws.send(
      JSON.stringify({
        op: 2,
        d: { token: 'Bot mytoken', intents: 513 },
      })
    )
  }
  console.log(payload)
})
```

Which events a bot receives follows Discord's rules:

- **Intents**: `GUILD_MESSAGES` for guild messages, `GUILD_VOICE_STATES` for voice
  states and so on. Without `MESSAGE_CONTENT`, the content of messages the bot
  neither wrote nor is mentioned in arrives empty.
- **Permissions**: messages, reactions and threads only reach bots that can view
  the channel. Ban events need `BAN_MEMBERS` or `VIEW_AUDIT_LOG`,
  `GUILD_AUDIT_LOG_ENTRY_CREATE` needs `VIEW_AUDIT_LOG`. The bot created via
  `/_test/setup` owns its guilds and may do everything.
- **Shards**: with `shard: [id, count]` in IDENTIFY, a connection only receives
  its own guilds. Direct messages go to shard 0.

---

## 9. Slash commands and interactions

Register a global command, then simulate a user invoking it via the
`/_test/interactions` endpoint (no real Discord client required):

```bash
# Register a global command
curl -X POST http://localhost:3000/api/v10/applications/111111111111111111/commands \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"name": "ping", "description": "Replies with pong"}'

# Simulate a user running /ping
curl -X POST http://localhost:3000/_test/interactions \
  -H "Content-Type: application/json" \
  -d '{
    "application_id": "111111111111111111",
    "command_name": "ping",
    "guild_id": "222222222222222222",
    "channel_id": "333333333333333333"
  }'
```

Your bot receives an `INTERACTION_CREATE` Gateway event for the simulated
interaction and responds via the callback endpoint:

```bash
curl -X POST "http://localhost:3000/interactions/<interaction_id>/<interaction_token>/callback" \
  -H "Content-Type: application/json" \
  -d '{"type": 4, "data": {"content": "pong"}}'
```

Followup messages reuse the Webhook API, treating the application ID as the
webhook ID and the interaction token as the webhook token:

```bash
curl -X POST "http://localhost:3000/webhooks/111111111111111111/<interaction_token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "a followup message"}'
```

See [test-api.md](./test-api.md) for the full `/_test/interactions` request
shape.

---

## Environment variables

| Variable       | Default                 | Description                                         |
| -------------- | ----------------------- | --------------------------------------------------- |
| `PORT`         | `3000`                  | Port number                                         |
| `HOST`         | `0.0.0.0`               | Bind address                                        |
| `DB_PATH`      | `/data/mock.db`         | SQLite file path                                    |
| `UPLOAD_PATH`  | `/data/uploads`         | Attachment storage directory                        |
| `BASE_URL`     | `http://localhost:3000` | Used to generate attachment URLs                    |
| `DISABLE_AUTH` | `false`                 | Set `true` to bypass authentication                 |
| `ENFORCE_PERMISSIONS` | `true`           | Set `false` to allow everything, whatever permissions the bot has |
| `RATE_LIMIT`   | `false`                 | Set `true` to reject requests above Discord's rate limits with `429` |
| `LATENCY_MS`   | `0`                     | Artificial latency added to all responses (ms)      |
| `SEED_FILE`    | _(none)_                | Path to a JSON file loaded automatically at startup |
| `INTERACTION_TIMEOUT_MS` | `3000` | Deadline for a bot's answer to an HTTP interaction (ms) |

---

## Next steps

- [test-api.md](./test-api.md) — Details of the test control API
- [libraries.md](./libraries.md) — How to connect discord.js / discord.py / Discord.Net and more
