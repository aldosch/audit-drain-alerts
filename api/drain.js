// Vercel Audit Log Drain receiver.
// Vercel POSTs team activity events here (JSON array, schema vercel.audit_log.v1).
//
// Two kinds of alerts:
//
// 1. Direct alerts — any action listed in ALERT_ACTIONS (default:
//    `project-git-repository-connected`, i.e. a v0 project being ejected to GitHub).
//
// 2. Database region checks — when DB_REGION is set, every `storage-create`
//    event gets its store's region checked against it. Wrong region → alert.
//    Set DB_ALERT_ALL=true to alert on every store creation regardless.
//
// Matched events are forwarded to a webhook — Teams, Slack, Discord, or any
// plain HTTP endpoint — and kept in a short in-memory list for /api/events.
//
// Configure on your team: Settings -> Logs/Drains -> Audit Log Drain -> JSON
// -> https://<deployment-url>/api/drain?token=<DRAIN_TOKEN>

const memory = globalThis.__events || (globalThis.__events = []);

const ACTIONS = (process.env.ALERT_ACTIONS || 'project-git-repository-connected')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const DB_REGION = process.env.DB_REGION || '';
const DB_ALERT_ALL = process.env.DB_ALERT_ALL === 'true';
const API_TOKEN = process.env.VERCEL_TOKEN || '';
const TEAM_ID = process.env.VERCEL_TEAM_ID || '';

function detectFormat(url) {
  if (!url) return 'raw';
  if (/hooks\.slack\.com|api\.slack\.com/.test(url)) return 'slack';
  if (/discord\.com\/api\/webhooks/.test(url)) return 'discord';
  if (/office\.com|outlook\.com|teams\.microsoft/.test(url)) return 'teams';
  return 'raw';
}

function when(event) {
  return event.timestamp
    ? new Date(event.timestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    : 'unknown time';
}

function who(event) {
  const a = event.actor || {};
  const name = a.name || a.email || 'unknown user';
  return a.email && a.email !== name ? `${name} (${a.email})` : name;
}

// An alert is a title plus labeled rows; rendered per webhook type below.
function gitAlert(event) {
  const p = event.payload || {};
  const repo = p.repo || p.repository || p.url || 'a repository';
  const org = p.org || p.owner || '';
  return {
    title: '🔗 GitHub repository connected',
    rows: [
      ['Who', who(event)],
      ['Project', p.projectName || event.projectId || 'unknown project'],
      ['Repo', org ? `${org}/${repo}` : repo],
      ['When', when(event)],
    ],
    event,
  };
}

function regionAlert(event, store, expected) {
  return {
    title: '⚠️ Store created in the wrong region',
    rows: [
      ['Store', store.name || 'unknown store'],
      ['Region', store.region || 'unknown'],
      ['Expected', expected],
      ['Who', who(event)],
      ['When', when(event)],
    ],
    event,
  };
}

function render(kind, alert) {
  if (kind === 'teams') {
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.thumbnail',
          content: {
            title: alert.title,
            text: alert.rows.map(([k, v]) => `**${k}:** ${v}`).join('\n'),
            facts: [],
          },
        },
      ],
    };
  }
  if (kind === 'slack') {
    return {
      text: `${alert.title}\n` + alert.rows.map(([k, v]) => `• *${k}:* ${v}`).join('\n'),
    };
  }
  if (kind === 'discord') {
    return {
      content: `**${alert.title}**\n` + alert.rows.map(([k, v]) => `**${k}:** ${v}`).join('\n'),
    };
  }
  // raw: the alert plus the unmodified event, so anything can consume it
  return { alert: alert.title, fields: Object.fromEntries(alert.rows), event: alert.event };
}

// For `storage-create` events: figure out the new store's region.
// Try the audit payload first, then fall back to a store lookup via the API.
async function storeFromEvent(event) {
  const p = event.payload || {};
  const store = { name: p.name || p.store?.name || null, region: null, id: null };

  store.region =
    p.region || p.metadata?.region || p.store?.metadata?.region || null;
  store.id = p.storeId || p.id || p.store?.id || p.resourceId || p.externalResourceId || null;

  if (!store.region && store.id && API_TOKEN && TEAM_ID) {
    try {
      const r = await fetch(
        `https://api.vercel.com/v1/storage/stores/${store.id}?teamId=${TEAM_ID}`,
        { headers: { Authorization: `Bearer ${API_TOKEN}` } }
      );
      if (r.ok) {
        const data = await r.json();
        const s = data.store || {};
        store.region = s.metadata?.region || null;
        store.name = store.name || s.name || null;
      }
    } catch {
      // lookup failed; region stays null and the event is still recorded
    }
  }
  return store;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }

  // The drain URL includes ?token=<DRAIN_TOKEN> so only Vercel's drain can post here.
  const url = new URL(req.url, 'https://example.vercel.app');
  if (process.env.DRAIN_TOKEN && url.searchParams.get('token') !== process.env.DRAIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // Drains send a JSON array (or a single event object if a batch had one entry).
  const events = Array.isArray(req.body) ? req.body : req.body ? [req.body] : [];

  const webhook = process.env.WEBHOOK_URL || process.env.TEAMS_WEBHOOK_URL;
  const kind = process.env.WEBHOOK_FORMAT || detectFormat(webhook);

  const alerts = [];
  let matched = 0;

  for (const event of events) {
    if (!event || !event.action) continue;

    if (ACTIONS.includes(event.action)) {
      matched++;
      memory.push({
        action: event.action,
        actor: event.actor?.email || event.actor?.name || 'unknown',
        projectId: event.projectId || null,
        payload: event.payload || {},
        timestamp: event.timestamp || Date.now(),
      });
      alerts.push(gitAlert(event));
      continue;
    }

    if (event.action === 'storage-create' && (DB_REGION || DB_ALERT_ALL)) {
      matched++;
      const store = await storeFromEvent(event);
      const wrong = Boolean(DB_REGION && store.region && store.region !== DB_REGION);
      // Region unknown (e.g. a store type without region metadata, or no API token
      // to look it up): recorded, not alerted. DB_ALERT_ALL covers that gap.
      const outcome = wrong ? 'wrong-region' : store.region ? 'ok' : 'unknown';
      memory.push({
        action: event.action,
        actor: event.actor?.email || event.actor?.name || 'unknown',
        storeName: store.name,
        region: store.region,
        outcome,
        timestamp: event.timestamp || Date.now(),
      });
      if (wrong || (DB_ALERT_ALL && !store.region)) {
        alerts.push(regionAlert(event, store, DB_REGION));
      } else if (DB_ALERT_ALL) {
        alerts.push({
          title: '📦 Store created',
          rows: [
            ['Store', store.name || 'unknown store'],
            ['Region', store.region || 'unknown'],
            ['Who', who(event)],
            ['When', when(event)],
          ],
          event,
        });
      }
    }
  }

  while (memory.length > 100) memory.shift();

  let forwarded = 0;
  let failures = 0;
  if (webhook) {
    for (const alert of alerts) {
      try {
        const r = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(render(kind, alert)),
        });
        if (r.ok) forwarded++;
        else failures++;
      } catch {
        failures++;
      }
    }
  }

  return res.status(200).json({
    received: events.length,
    matched,
    alerts: alerts.length,
    forwarded,
    failures,
  });
}
