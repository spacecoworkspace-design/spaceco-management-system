// grace-period-check
//
// Server-side source of truth for the 20-minute reservation grace period.
// Runs on a schedule (see ../../migrations/20260812000000_grace_period_cron.sql,
// every minute via pg_cron + pg_net) so the auto-cancel timer keeps working even
// if every staff device is closed. index.html only ever *reads* the fields this
// function writes (no_show_grace_deadline, graceExtensionsUsed, status,
// whatsappNoShowPending) to render the countdown/pulsing UI — it never flips
// status to 'no-show' on its own, which avoids two staff devices racing to do
// the same write.
//
// Data model note: this project doesn't use normalized tables for reservations —
// everything lives as a JSON blob in the `spaceco_kv` table (key='reservations'
// -> value=JSON array), read and replaced whole on every write, exactly like the
// sbGet/sbSet helpers in index.html and book.html. This function follows the
// same read-modify-write pattern server-side instead of inventing a new one.
//
// Deploy: supabase functions deploy grace-period-check
// (Needs to be run by someone with access to the live project — vfevpvfaeiwltixgdmln —
// this was written and tested for logic only; it has not been deployed.)

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
// Service role key is auto-injected into every deployed Edge Function's
// environment by Supabase — nothing to configure manually.
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

interface Reservation {
  id: string;
  client: string;
  phone?: string;
  room: string;
  date: string;       // YYYY-MM-DD
  from: string;        // HH:MM
  to: string;
  status?: string;      // 'pending' | 'upcoming' | 'arrived' | 'no-show'
  source?: string;      // 'online' when submitted through book.html
  academyKey?: string | null;
  no_show_grace_deadline?: string; // ISO timestamp
  graceExtensionsUsed?: number;
  whatsappNoShowPending?: boolean;
  autoNoShow?: boolean;
  [key: string]: unknown;
}

interface Academy {
  enforceNoShowRule?: boolean;
  enforce_no_show_rule?: boolean; // the name the staff app saves (Dec 2026)
  [key: string]: unknown;
}

interface ClientProfile {
  name: string;
  noShows?: number;
  [key: string]: unknown;
}

async function kvGet<T>(key: string, fallback: T): Promise<T> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&select=value`,
    { headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` } }
  );
  const rows = await res.json();
  if (Array.isArray(rows) && rows.length && rows[0].value !== null) {
    return JSON.parse(rows[0].value) as T;
  }
  return fallback;
}

// Read a value with its version (spaceco_kv.version, sql/06_kv_version.sql). version is
// null when that column does not exist yet.
async function kvGetV<T>(key: string, fallback: T): Promise<{ value: T; version: number | null }> {
  const h = { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` };
  let res = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&select=value,version`, { headers: h });
  if (res.status === 400) {
    await res.text().catch(() => '');
    return { value: await kvGet<T>(key, fallback), version: null };
  }
  const rows = await res.json();
  if (Array.isArray(rows) && rows.length && rows[0].value !== null) {
    return { value: JSON.parse(rows[0].value) as T, version: rows[0].version ?? null };
  }
  return { value: fallback, version: null };
}

// Write only if nobody changed the value since it was read. false = changed meanwhile.
async function kvSetIfSame(key: string, value: unknown, version: number): Promise<boolean> {
  const u = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&version=eq.${version}&select=version`, {
    method: 'PATCH',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ value: JSON.stringify(value) }),
  });
  if (!u.ok) throw new Error('kvSetIfSame failed for ' + key);
  const rows = await u.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

// Read, change, write; if someone saved in between, read again and redo the change.
async function kvUpdate<T>(key: string, fallback: T, change: (v: T) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { value, version } = await kvGetV<T>(key, fallback);
    if (!change(value)) return;
    if (version === null) { await kvSet(key, value); return; }   // no version column yet
    if (await kvSetIfSame(key, value, version)) return;
    await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
  }
  throw new Error('kvUpdate gave up on ' + key + ' (too many saves at the same time)');
}

async function kvSet(key: string, value: unknown): Promise<void> {
  // Update in place; create only if missing. Never deletes first, so a failed
  // write can never make the record disappear.
  const u = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&select=key`, {
    method: 'PATCH',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ value: JSON.stringify(value) }),
  });
  if (!u.ok) throw new Error('kvSet failed for ' + key);
  const rows = await u.json().catch(() => []);
  if (Array.isArray(rows) && rows.length) return;
  await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({ key, value: JSON.stringify(value) }),
  });
}

function normalizeStr(s: string | undefined | null): string {
  return (s || '').trim().toLowerCase();
}

// Only the database scheduler (service key) may run this. The gateway has already
// checked the token's signature (verify_jwt), so its role claim can be trusted.
function callerRole(req: Request): string {
  try {
    const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(p + '='.repeat((4 - p.length % 4) % 4))).role || '';
  } catch { return ''; }
}

Deno.serve(async (_req) => {
  if (callerRole(_req) !== 'service_role') {
    return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  }
  try {
    const [reservations, academies] = await Promise.all([
      kvGet<Reservation[]>('reservations', []),
      kvGet<Record<string, Academy>>('academies', {}),
    ]);

    const now = Date.now();
    const autoNoShows: Reservation[] = [];

    for (const r of reservations) {
      // Must be EXPLICITLY 'upcoming' AND have its own no_show_grace_deadline —
      // i.e. created through the grace-period-aware code path. Historical
      // reservations (most of this table) have neither and must never be
      // touched: an earlier version of this function fell back to `r.status ||
      // 'upcoming'` and computed a deadline from date/from for rows missing
      // both, which silently flipped ~293 old reservations to no-show the
      // first time it ran. Never treat a missing field as an implicit default
      // here again.
      if (r.status !== 'upcoming') continue;
      if (!r.no_show_grace_deadline) continue;

      // Academy sessions with enforceNoShowRule === false hold the room regardless —
      // skip grace-period tracking entirely, matching index.html's isAcademyNoShowExempt().
      const ac = r.academyKey ? academies[r.academyKey] : undefined;
      if (ac && (ac.enforce_no_show_rule === false || ac.enforceNoShowRule === false)) continue;

      // The deadline is stored as a real moment (start in Cairo time + grace), so it is
      // the only time to compare. date+from have no time zone: read here (UTC) they were
      // 2-3 hours late, so no-shows were marked hours after the grace ended (Dec 23 2026).
      const deadline = new Date(r.no_show_grace_deadline).getTime();
      if (isNaN(deadline)) continue;

      if (now >= deadline) autoNoShows.push(r);
    }

    // Change only these bookings, on the newest copy, and only if they are still
    // 'upcoming' (staff may have marked them arrived in the meantime). Never write
    // back the whole list read above: that wiped changes saved in the same second.
    const ids = new Set(autoNoShows.map((r) => r.id));
    const flipped: Reservation[] = [];
    await kvUpdate<Reservation[]>('reservations', [], (list) => {
      flipped.length = 0;
      for (const r of list) {
        if (!ids.has(r.id) || r.status !== 'upcoming' || !r.no_show_grace_deadline) continue;
        r.status = 'no-show';
        r.autoNoShow = true;
        // The client (index.html) surfaces a "Notify" button for this — a background
        // job can't open a wa.me link in anyone's browser, so it can only flag it.
        if (r.source === 'online' && r.phone) r.whatsappNoShowPending = true;
        flipped.push(r);
      }
      return flipped.length > 0;
    });
    if (flipped.length) {
      await kvUpdate<ClientProfile[]>('clientProfiles', [], (profiles) => {
        let n = 0;
        for (const r of flipped) {
          const profile = profiles.find((p) => normalizeStr(p.name) === normalizeStr(r.client));
          if (profile) { profile.noShows = (profile.noShows || 0) + 1; n++; }
        }
        return n > 0;
      });
    }

    return new Response(
      JSON.stringify({ ok: true, checked: reservations.length, autoNoShows: flipped.length }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    console.error('grace-period-check failed', err);
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});
