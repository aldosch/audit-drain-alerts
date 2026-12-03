// Vercel Audit Log Drain receiver.
// Vercel POSTs team activity events here (JSON array, schema vercel.audit_log.v1).
// We keep only the actions listed in ALERT_ACTIONS (default: a project being
// connected to a GitHub repository) and forward each one to a webhook —
// Teams, Slack, Discord, or any plain HTTP endpoint.
//
// Configure on your team: Settings -> Logs/Drains -> Audit Log Drain -> JSON
// -> https://<deployment-url>/api/drain?token=<DRAIN_TOKEN>

const memory = globalThis.__events || (globalThis.__events = []);

const ACTIONS = (process.env.ALERT_ACTIONS || 'project-git-repository-connected')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function detectFormat(url) {
  if (!url) return 'raw';
  if (/hooks\.slack\.com|api\.slack\.com/.test(url)) return 'slack';
  if (/discord\.com\/api\/webhooks/.test(url)) return 'discord';
  if (/office\.com|outlook\.com|teams\.microsoft/.test(url)) return 'teams';
  return 'raw';
}

function summary(event) {
  const actor = event.actor || {};
  const payload = event.payload || {};
  const when = event.timestamp
    ? new Date(event.timestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    : 'unknown time';
  const who = actor.name || actor.email || 'unknown user';
  const email = actor.email && actor.email !== who ? ` (${actor.email})` : '';
  const repo = payload.repo || payload.repository || payload.url || 'a repository';
  const org = payload.org || payload.owner || '';
  const project = payload.projectName || event.projectId || 'unknown project';
  return {
    who,
    email,
    when,
    project,
    repoLabel: org ? `${org}/${repo}` : repo,
  };
}

function formatFor(kind, event) {
  const s = summary(event);

  if (kind === 'teams') {
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.thumbnail',
          content: {
            title: '🔗 GitHub repository connected',
            text: [
              `**Who:** ${s.who}${s.email}`,
              `**Project:** ${s.project}`,
              `**Repo:** ${s.repoLabel}`,
              `**When:** ${s.when}`,
            ].join('\n'),
            facts: [],
          },
        },
      ],
    };
  }

  if (kind === 'slack') {
    return {
      text: `🔗 GitHub repository connected\n• *Who:* ${s.who}${s.email}\n• *Project:* ${s.project}\n• *Repo:* ${s.repoLabel}\n• *When:* ${s.when}`,
    };
  }

  if (kind === 'discord') {
    return {
      content: `🔗 **GitHub repository connected**\n**Who:** ${s.who}${s.email}\n**Project:** ${s.project}\n**Repo:** ${s.repoLabel}\n**When:** ${s.when}`,
    };
  }

  // raw: the unmodified event, so anything can consume it
  return { event };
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
  const hits = events.filter((e) => e && ACTIONS.includes(e.action));

  const webhook = process.env.WEBHOOK_URL || process.env.TEAMS_WEBHOOK_URL;
  const kind = process.env.WEBHOOK_FORMAT || detectFormat(webhook);
  let forwarded = 0;
  let failures = 0;

  for (const hit of hits) {
    memory.push({
      action: hit.action,
      actor: hit.actor?.email || hit.actor?.name || 'unknown',
      projectId: hit.projectId || null,
      payload: hit.payload || {},
      timestamp: hit.timestamp || Date.now(),
    });
    if (memory.length > 100) memory.shift();

    if (webhook) {
      try {
        const r = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(formatFor(kind, hit)),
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
    matched: hits.length,
    forwarded,
    failures,
  });
}
