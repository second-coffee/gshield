# gshield

gshield is a security proxy that sits between an AI agent and your Google account. Instead of giving the agent direct OAuth access to Gmail and Calendar, the agent talks to gshield — and gshield enforces exactly what it can read, what it can send, and who it can contact.

## Why this exists

Giving an AI agent raw OAuth access to your Gmail is like handing it a master key. If anything goes wrong — a compromised agent, a bad prompt injection, a malicious MCP tool — an attacker can read every email you've ever received going back years or decades. They can see every calendar event you've ever had, every location you've ever been, every meeting attendee, every address. They can contact anyone in your history. And they can do all of this silently, while you're asleep.

gshield limits the blast radius. Instead of raw OAuth, the agent gets a narrow API with only what it needs right now:

- The agent never touches Google credentials directly
- Every request is logged with who made it and what they got
- Security-sensitive emails (OTPs, 2FA codes, password resets) are blocked before the agent ever sees them
- Outbound email is restricted — replies only by default, with optional throttling and recipient controls
- All time windows, rate limits, and payload sizes are hard-capped by config

## What gshield can access

gshield uses a Google account authorized via [`gws`](https://github.com/googleworkspace/cli), which handles OAuth. The permissions required depend on which surfaces you enable:

| Surface | Google permission needed |
|---------|--------------------------|
| Read unread email | `gmail.readonly` |
| Send replies | `gmail.send` |
| Read calendar events | `calendar.readonly` |
| Create/update calendar events | `calendar` (read/write) |

**The agent never sees these credentials.** It only receives a short-lived signed token (default 2 minutes) issued by gshield in exchange for an API key.

## What agents can and can't do

### Email
- **Can read**: unread messages within the configured lookback window (default: 2 days)
- **Cannot read**: emails containing OTP codes, login links, 2FA prompts, or password reset flows — these are blocked entirely by default
- **Outbound** is controlled by three escalating trust levels:
  - **Replies only** (`replyOnlyDefault: true`, default) — the agent can only respond to existing threads, never initiate contact
  - **Restricted** (`replyOnlyDefault: false`) — the agent can also send new emails, but only to specific addresses or domains you list. Replies to anyone who has already emailed you are always allowed regardless of the allowlist, since you're responding to someone who contacted you first — not cold-emailing strangers
  - **Unrestricted** (`allowAllRecipients: true`) — the agent can send to anyone; only use this if you fully trust it
- **Throttled**: hourly and daily send caps apply at all levels

### Calendar
- **Can read**: events within the configured time window (default: this week)
- **Can create/update**: only when `calendarWrite.enabled` is `true` (off by default)
  - Restricted to calendars in `calendarWrite.allowedCalendarIds` (falls back to `calendar.ids`)
  - Attendee invites blocked by default (`allowAttendees: false`)
  - Google notification emails controlled by `sendUpdates` policy (default: `'none'`)
  - Rate limited: hourly and daily caps on calendar mutations
- **Location, attendee emails, and meeting URLs** are each off by default — you opt in per field in config

### Everything else
- All other routes return `404`. There is no route an agent can discover that isn't explicitly defined.

## How a request flows

```
Agent
  │  API key or short-lived bearer token
  ▼
gshield
  ├─ authenticates the caller
  ├─ checks rate limit
  ├─ clamps time ranges to policy bounds
  ├─ calls Google via gws
  ├─ filters/redacts response per policy
  ├─ writes audit log entry
  └─ returns sanitized JSON
```

All audit entries are appended to `logs/audit.jsonl` and include the principal, action, parameters, and result count.

## Security controls implemented

- **Deny-by-default** routing (`404` for unknown routes)
- **AuthN/AuthZ**
  - API key (`x-api-key` / `x-agent-key`)
  - Short-lived HMAC signed bearer tokens (`/v1/auth/token`)
  - Replay protection (`jti` one-time use persisted in `logs/token-replay.json`)
- **Unread Gmail bound**: max 2 days by policy clamp
- **Security-email filtering**: OTP/reset/login/2FA patterns can hard-block entire emails (`block`) or pass with warnings (`warn`)
- **Calendar bounds**: clamped to configured past/future windows (defaults to this week)
- **Outbound controls**
  - reply-only default
  - recipient/domain allowlists
  - send caps per hour/day
- **Payload limit**: request body size capped (`server.maxPayloadBytes`)
- **Rate limits**: per-principal request cap per minute
- **Audit log**: append-only JSONL at `logs/audit.jsonl`

## Getting started

### 1. Install dependencies

```bash
npm install
```

### 2. Authorize Google access

gshield uses [`gws`](https://github.com/googleworkspace/cli) to talk to Google. Install it and authorize the account you want the agent to use:

```bash
npm install -g @googleworkspace/cli
gws auth login --account you@gmail.com
```

This stores OAuth tokens locally for `gws` to use. gshield never touches them directly.

### 3. Generate config

```bash
npm run setup -- --gmail-account you@gmail.com --calendar-ids primary --port 8787 --bind 127.0.0.1
```

This creates `config/wrapper-config.json` with safe defaults:
- Email lookback: 2 days
- Calendar window: this week only
- Outbound: reply-only, no send allowlist (you add recipients manually)
- Auth-sensitive emails: blocked
- Calendar location / attendees / meeting URLs: off

The API key printed to stdout is what the agent uses. Store it somewhere safe (password manager, secret manager). It won't be shown again but is readable in the config file (`0600` permissions).

To enable multiple calendars:
```bash
npm run setup -- --gmail-account you@gmail.com --calendar-ids primary,work,team@example.com
```

### 4. Start gshield

```bash
npm start
```

gshield listens on `127.0.0.1:8787` by default — local only, not exposed to the internet.

### 5. Connect your agent

Have the agent mint a short-lived token before making requests:

```bash
# Mint a token (valid for 2 minutes by default)
curl -s -X POST http://localhost:8787/v1/auth/token \
  -H "x-api-key: YOUR_API_KEY" \
  -H "content-type: application/json" \
  -d '{"sub":"my-agent"}' | jq .token

# Use it
curl -s http://localhost:8787/v1/email/unread \
  -H "authorization: Bearer TOKEN"
```

Each token is single-use. The agent should mint a fresh one per request, or per session.

## API

### `GET /healthz`
Liveness check.

### `POST /v1/auth/token`
Mint short-lived bearer token using API key.

Headers:
- `x-api-key: <apiKey>`

Body:
```json
{"sub":"agent-name"}
```

### `GET /v1/email/unread?days=2&contextMode=full_thread|latest_only`
- `days` clamped by `policy.email.maxRecentDays` (default 2)
- `contextMode` controls full thread vs latest-only view (quote/reply content stripped)
- Sensitive auth/security emails are policy-driven:
  - `authHandlingMode=block` (default): full email withheld
  - `authHandlingMode=warn`: pass through with `warnings[]` showing what would have been blocked

### `GET /v1/calendar/events?start=<iso>&end=<iso>&calendars=primary,work`
- Range clamped to policy bounds
- Defaults to this week when omitted
- Supports multiple calendars via configured `calendar.ids` or request override

### `POST /v1/calendar/events`
Create a calendar event. Requires `calendarWrite.enabled: true`.

Body:
```json
{"calendarId":"primary","summary":"Meeting","start":"2025-01-15T10:00:00Z","end":"2025-01-15T11:00:00Z","attendees":["a@example.com"],"location":"Room 1"}
```
- `attendees` stripped if `calendarWrite.allowAttendees` is `false`
- `sendUpdates` forced to policy value regardless of request

### `PATCH /v1/calendar/events/:id`
Update an existing calendar event. Requires `calendarWrite.enabled: true`.

Body:
```json
{"calendarId":"primary","summary":"Updated Meeting","start":"2025-01-15T10:00:00Z","end":"2025-01-15T11:30:00Z","addAttendees":["b@example.com"],"location":"Room 2"}
```
- `addAttendees` stripped if `calendarWrite.allowAttendees` is `false`
- `sendUpdates` forced to policy value regardless of request

### `POST /v1/email/reply`
Allowed by default subject to allowlist + send caps.

### `POST /v1/email/send`
Blocked when `policy.outbound.replyOnlyDefault=true`.

## Configuration reference

The config lives at `config/wrapper-config.json` (or the path in `$SECURE_WRAPPER_CONFIG`). `npm run setup` generates it with safe defaults. Edit the file directly to change any setting — restart gshield to apply.

### Setup parameters

These wire gshield to your Google account and control how it listens.

| Key | Default | Description |
|-----|---------|-------------|
| `gmail.account` | *(required)* | Gmail address `gws` is authorized for |
| `calendar.ids` | `["primary"]` | Calendar IDs to query. Find a calendar's ID in Google Calendar settings. Agents can request a subset but cannot go outside this list |
| `server.port` | `8787` | Port to listen on |
| `server.bind` | `127.0.0.1` | Interface to bind. Keep as loopback unless behind a reverse proxy |
| `server.maxPayloadBytes` | `32768` | Max request body size in bytes. Requests over this limit get `413` |
| `server.rateLimitPerMinute` | `60` | Max requests per principal per minute before returning `429` |
| `auth.apiKey` | *(generated)* | Static secret the agent sends as `x-api-key`. Treat like a password |
| `auth.tokenSigningKey` | *(generated)* | HMAC key used to sign bearer tokens. Never share this |
| `auth.previousTokenSigningKey` | `""` | Previous signing key, kept during key rotation so in-flight tokens still verify |
| `auth.tokenTtlSeconds` | `120` | How long a minted bearer token is valid. Tokens are also single-use |

### Restriction parameters

These control what the agent is allowed to read and send.

#### Email

| Key | Default | Description |
|-----|---------|-------------|
| `policy.email.maxRecentDays` | `2` | Max days of unread email the agent can request. Requests for more are silently clamped |
| `policy.email.authHandlingMode` | `"block"` | How to handle emails that look like OTPs, login codes, 2FA prompts, or password resets. `block` withholds them entirely; `warn` passes them through with a `warnings[]` field |
| `policy.email.threadContextMode` | `"full_thread"` | `full_thread` returns the full message body. `latest_only` strips quoted reply content, showing only the newest message in a thread |

#### Calendar

| Key | Default | Description |
|-----|---------|-------------|
| `policy.calendar.defaultThisWeek` | `true` | When the agent omits `start`/`end`, default to the current week |
| `policy.calendar.maxPastDays` | `0` | How far back the agent can query. `0` means current and future only |
| `policy.calendar.maxFutureDays` | `7` | How far ahead the agent can query. Requests beyond this are clamped |
| `policy.calendar.allowAttendeeEmails` | `true` | Include attendee names, emails, and RSVP status in responses |
| `policy.calendar.allowLocation` | `false` | Include the event location field (may contain physical addresses or room names) |
| `policy.calendar.allowMeetingUrls` | `false` | Include Google Meet links (`hangoutLink`) in responses |

#### Calendar write

| Key | Default | Description |
|-----|---------|-------------|
| `policy.calendarWrite.enabled` | `false` | Master switch for calendar create/update. When `false`, both endpoints return `403` |
| `policy.calendarWrite.allowedCalendarIds` | `[]` | Which calendars are writable. Empty means fall back to `calendar.ids` |
| `policy.calendarWrite.allowAttendees` | `false` | Whether the agent can add attendees to events. When `false`, attendee fields are silently stripped to prevent spam invites |
| `policy.calendarWrite.sendUpdates` | `"none"` | Controls Google notification emails: `none`, `all`, or `externalOnly`. Always overrides the request value |
| `policy.calendarWrite.maxEventsPerHour` | `10` | Rolling hourly cap on calendar create/update operations |
| `policy.calendarWrite.maxEventsPerDay` | `50` | Rolling daily cap on calendar create/update operations |

#### Outbound email

| Key | Default | Description |
|-----|---------|-------------|
| `policy.outbound.replyOnlyDefault` | `true` | When `true`, new emails (`POST /v1/email/send`) are blocked with `403`. The agent can only reply to existing threads |
| `policy.outbound.allowReplyToAnyone` | `true` | When `true`, replies bypass the allowlist entirely — the agent can reply to anyone who has emailed you. When `false`, even replies must match the allowlist |
| `policy.outbound.allowAllRecipients` | `false` | When `true`, new sends go to any address with no allowlist check. **Only enable if you fully trust the agent** |
| `policy.outbound.recipientAllowlist` | `[]` | Exact email addresses the agent is allowed to send new emails to (replies are unaffected when `allowReplyToAnyone` is `true`) |
| `policy.outbound.domainAllowlist` | `[]` | Domains the agent is allowed to send new emails to, e.g. `"example.com"` covers any address at that domain |
| `policy.outbound.maxSendsPerHour` | `5` | Rolling hourly send cap. Applies to all outbound routes at all trust levels |
| `policy.outbound.maxSendsPerDay` | `25` | Rolling daily send cap. Applies to all outbound routes at all trust levels |

## Non-root Linux/macOS deployment

### Principle
Run wrapper under a **dedicated local user** separate from the agent account so credentials remain isolated.

### Linux (systemd user service)
1. Create dedicated user (`wrappersvc`) and install config/secrets under that user home.
2. Log in as `wrappersvc`, run `gws` auth for Gmail/Calendar once.
3. Create `~/.config/systemd/user/secure-wrapper.service`:

```ini
[Unit]
Description=Secure Wrapper Service
After=network-online.target

[Service]
WorkingDirectory=/home/wrappersvc/secure-wrapper-service
ExecStart=/usr/bin/npm start
Environment=NODE_ENV=production
Restart=on-failure

[Install]
WantedBy=default.target
```

4. Enable:
```bash
systemctl --user daemon-reload
systemctl --user enable --now secure-wrapper.service
```

### macOS (launchd)
Create `~/Library/LaunchAgents/com.local.secure-wrapper.plist` under dedicated user and run `npm start` in repo directory.

## Credential isolation guidance

- Keep `config/wrapper-config.json` mode `0600`.
- Keep Google OAuth context only in wrapper service user profile.
- Never expose OAuth tokens or raw credential files in API responses.
- Agent only receives API key and short-lived tokens.

## Tests

Unit tests (mocked, no Google account needed):

```bash
npm test
```

Integration tests (requires a real Gmail account with `gws` authenticated):

```bash
GMAIL_ACCOUNT=you@gmail.com npm run test:integration
```

The integration tests send emails to `+` addressed variants of your account (e.g. `you+test1@gmail.com`), create and delete calendar events, and clean up after themselves.
