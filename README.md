# audit-drain-alerts

A tiny Vercel app that receives your team's **Audit Log Drain** and posts an alert
whenever a watched action happens — by default, a project getting connected
to a GitHub repository (`project-git-repository-connected`, the event that fires
when a v0 project is ejected to GitHub).

Useful when you want to know, the moment it happens, that someone linked a
project to a personal GitHub account.

```
Vercel audit log ──drain──▶ /api/drain?token=… ──▶ filter ──▶ webhook (Teams / Slack / Discord / raw)
                                               └──▶ /api/events (status page)
```

## Deploy

```bash
vercel deploy --prod
```

Set environment variables:

| Variable | What it does |
| --- | --- |
| `DRAIN_TOKEN` | Any random string. It goes in the drain URL so only Vercel's drain can post. Without it, the endpoint accepts anything. |
| `WEBHOOK_URL` | Your alert webhook — Teams, Slack, Discord, or any HTTP endpoint. Until it's set, events are caught and listed but not posted. |
| `WEBHOOK_FORMAT` | Optional: `teams`, `slack`, `discord`, or `raw`. If unset, the type is detected from the URL (hooks.slack.com → Slack, discord.com/api/webhooks → Discord, office.com/outlook.com/teams.microsoft → Teams, anything else → raw JSON). |
| `ALERT_ACTIONS` | Optional: comma-separated audit log actions that alert directly. Defaults to `project-git-repository-connected`. Example: `project-git-repository-connected,ai-gateway-api-key-created` |
| `DB_REGION` | Optional: the region your team's databases are supposed to live in (e.g. `aws-ap-southeast-2`). When set, every `storage-create` event is checked against it and a wrong-region store triggers an alert. |
| `DB_ALERT_ALL` | Optional: `true` to alert on **every** store creation, not just wrong-region ones. Covers stores whose region can't be determined. |
| `VERCEL_TOKEN` | Optional: a Vercel API token, used to look up a new store's region when the audit payload doesn't include it. |
| `VERCEL_TEAM_ID` | Optional: the team ID for that lookup. |

### Watching for databases created in the wrong region

Set `DB_REGION` and every `storage-create` audit event gets checked:

- Region found and matches `DB_REGION` → recorded, no alert.
- Region found and doesn't match → alert: store, region, expected region, who, when.
- Region can't be determined (some store types have no region metadata; a lookup
  needs `VERCEL_TOKEN` + `VERCEL_TEAM_ID`) → recorded as `unknown`, no alert.
  Set `DB_ALERT_ALL=true` if you want to see those too.

Region values are the provider's, not Vercel's — Neon uses AWS region ids like
`aws-ap-southeast-2`. Check the product's `metadataSchema` for valid values; the
alert shows the store's actual `metadata.region` so mismatches are easy to spot.

Formats:
- **teams** — a card with who / project / repo / when
- **slack** — a message with the same fields
- **discord** — a message with the same fields
- **raw** — the unmodified audit event as JSON, so anything can consume it

`TEAMS_WEBHOOK_URL` also works as an alias for `WEBHOOK_URL`.

## Point your team's drain at it

On your team: **Settings → Logs → Drains → Audit Log Drain**, format **JSON**, URL:

```
https://<your-deployment>/api/drain?token=<DRAIN_TOKEN>
```

Audit Log Drains are an Enterprise feature and apply to the whole team — filtering
happens in this app, not in Vercel.

## Test without a drain

```bash
curl -X POST "https://<your-deployment>/api/drain?token=<DRAIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '[{
    "schema": "vercel.audit_log.v1",
    "id": "uev_test",
    "teamId": "team_xxx",
    "projectId": "prj_xxx",
    "action": "project-git-repository-connected",
    "timestamp": '"$(date +%s000)"',
    "actor": { "type": "user", "id": "user_xxx", "name": "Test User", "email": "test@example.com" },
    "payload": { "org": "someuser", "repo": "my-app", "provider": "github" }
  }]'
```

Expected response:

```json
{ "received": 1, "matched": 1, "forwarded": 1, "failures": 0 }
```

…and a card in your Teams channel.

## Notes

- `/api/events` (and the status page) keep an in-memory list per serverless
  instance. It's for a quick look — the Teams channel is the real record. Swap in
  Vercel Blob or Upstash if you want persisted history.
- Drains send every team activity event; filtering server-side keeps it simple.
  If you'd rather not ship all events out, poll the activity log API on a
  schedule instead.
- The full list of watchable action names is in the
  [Activity Log docs](https://vercel.com/docs/activity-log).

## License

MIT
