// Best-effort list of recently caught events, for the status page.
// In-memory per instance, so it can be empty after a cold start — the Teams
// channel is the real record. Swap in Blob/KV if you want persisted history.

const memory = globalThis.__events || (globalThis.__events = []);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    count: memory.length,
    events: memory.slice().reverse(),
  });
}
