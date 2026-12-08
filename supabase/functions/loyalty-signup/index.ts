// loyalty-signup
//
// The only door the public loyalty sign-up page (card.html on the booking site)
// has into SpaceCo data. The database stays locked to signed-in staff.
//
//   'join' {name, phone, consent, hp}
//     -> a phone number that already has a card gets the SAME card back
//        (lost phone / new phone: the stamps stay);
//     -> otherwise ONE new card with the welcome stamp.
//   Answer: {ok, card, stamps, full, isNew}. Never returns another customer's
//   name or phone, never edits stamps, never removes anything.
//
// Deploy: npx supabase functions deploy loyalty-signup --remote=<project ref> --use-api --yes
// (no JWT check needed: it is a public page; the anon key is sent anyway).

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const KEY = 'loyaltyCards';
const FULL = 8;
const EXPIRE_DAYS = 183;
const PER_DEVICE_PER_HOUR = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const H = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` };

async function getKey(key: string): Promise<Record<string, unknown>[]> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&select=value`, { headers: H });
  if (!r.ok) throw new Error('read failed');
  const rows = await r.json();
  if (Array.isArray(rows) && rows.length && rows[0].value != null) {
    const v = JSON.parse(rows[0].value);
    return Array.isArray(v) ? v : [];
  }
  return [];
}
// Update in place; create only if missing. Never deletes.
async function putKey(key: string, val: unknown) {
  const u = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.${encodeURIComponent(key)}&select=key`, {
    method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ value: JSON.stringify(val) }),
  });
  if (!u.ok) throw new Error('write failed');
  const rows = await u.json().catch(() => []);
  if (Array.isArray(rows) && rows.length) return;
  const p = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ key, value: JSON.stringify(val) }),
  });
  if (!p.ok) throw new Error('write failed');
}

function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
// Customer text is shown inside the staff app: no HTML, no control characters.
const clean = (s: unknown, max: number) =>
  String(s ?? '').replace(/[\u0000-\u001f\u007f<>"'`&\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanPhone = (s: unknown) => String(s ?? '').replace(/[^\d+]/g, '').slice(0, 20);
const last10 = (s: unknown) => String(s ?? '').replace(/\D/g, '').slice(-10);
const days = (a: string, b: string) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);

// Random card number: SC- + 8 letters/digits (no 0/O/1/I). Never derived from the phone.
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newId(list: Record<string, unknown>[]): string {
  for (;;) {
    const r = crypto.getRandomValues(new Uint8Array(8));
    const id = 'SC-' + Array.from(r, (x) => ALPHA[x % ALPHA.length]).join('');
    if (!list.some((c) => c.id === id)) return id;
  }
}
// What the customer may see about their own card: the number and the stamp count only.
function view(c: Record<string, unknown>, isNew: boolean) {
  const last = String(c.lastStampDate || String(c.createdAt || '').slice(0, 10));
  const stamps = Number(c.stamps || 0);
  const s = stamps > 0 && last && days(last, cairoToday()) > EXPIRE_DAYS ? 0 : stamps;
  return { ok: true, card: c.id, stamps: s, full: FULL, isNew };
}

async function deviceTag(req: Request): Promise<string> {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('cf-connecting-ip') || 'unknown';
  const data = new TextEncoder().encode('loyalty|' + ip + '|' + cairoToday() + '|' + SERVICE.slice(-16));
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(h.slice(0, 8)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (Number(req.headers.get('content-length') || 0) > 4000) return json({ error: 'Request too large' }, 413);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { return json({ error: 'bad request' }, 400); }

  try {
    if (b.action !== 'join') return json({ error: 'Unknown action.' }, 400);
    // Bots fill the hidden box; people never see it. Pretend it worked, save nothing.
    if (String(b.hp || '').trim()) return json({ ok: true, card: 'SC-' + 'X'.repeat(8), stamps: 1, full: FULL, isNew: true });

    const name = clean(b.name, 60), phone = cleanPhone(b.phone), digits = last10(phone);
    if (name.length < 2) return json({ error: 'name' }, 400);
    const all = phone.replace(/\D/g, '');
    if (all.length < 10 || all.length > 15) return json({ error: 'phone' }, 400);
    const dev = await deviceTag(req);
    const now = new Date().toISOString(), day = cairoToday();

    for (let attempt = 0; attempt < 4; attempt++) {
      const list = await getKey(KEY);
      const had = list.find((c) => last10(c.phone) === digits);
      if (had) return json(view(had, false));
      const hourAgo = Date.now() - 3600_000;
      if (list.filter((c) => c.dev === dev && Date.parse(String(c.createdAt || '')) > hourAgo).length >= PER_DEVICE_PER_HOUR)
        return json({ error: 'busy' }, 429);
      const card = {
        id: newId(list), name, phone, createdAt: now, source: 'signup', consent: b.consent === true, createdBy: 'online',
        stamps: 1, lastStampDate: day, rewardsUsed: 0, reviewBonus: false, dev,
        history: [{ at: now, date: day, type: 'welcome', n: 1, by: 'online', why: 'welcome gift' }],
      };
      list.push(card);
      await putKey(KEY, list);
      // Read back: another save at the same moment could have replaced the list.
      await sleep(400 + Math.floor(Math.random() * 300));
      const check = await getKey(KEY);
      const mine = check.find((c) => c.id === card.id);
      if (mine) return json(view(mine, true));
      const other = check.find((c) => last10(c.phone) === digits);
      if (other) return json(view(other, false));
    }
    return json({ error: 'retry' }, 503);
  } catch (e) {
    console.error('loyalty-signup', String(e));
    return json({ error: 'retry' }, 500);
  }
});
