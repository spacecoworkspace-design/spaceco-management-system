// loyalty-wallet
//
// Puts SpaceCo loyalty cards into Google Wallet and keeps them up to date.
//
//   'save'   {card, phone}            public (card sign-up page). The card number AND the
//                                     phone it belongs to must match. Creates or refreshes the
//                                     Wallet card and returns {saveUrl} for "Add to Google Wallet".
//   'sync'   {card, note?, remove?}   signed-in staff only. Refreshes the card on the phone from
//                                     kv 'loyaltyCards' (stamps, reward) and can show a short note.
//                                     remove:true marks a deleted card as no longer valid.
//   'design' {}                       owner/admin only. Publishes the card design (class).
//
// Secrets: GOOGLE_WALLET_KEY_B64 (service-account JSON, base64), GOOGLE_WALLET_ISSUER_ID.
// The private key never leaves this function. Customers only ever see their own card.
//
// Deploy: npx supabase functions deploy loyalty-wallet --remote=<ref> --use-api --yes

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON = Deno.env.get('SUPABASE_ANON_KEY') || '';
const ISSUER = Deno.env.get('GOOGLE_WALLET_ISSUER_ID') || '';
const KEY_B64 = Deno.env.get('GOOGLE_WALLET_KEY_B64') || '';
const WALLET = Deno.env.get('GOOGLE_WALLET_API') || 'https://walletobjects.googleapis.com/walletobjects/v1';
const TOKEN_URL = Deno.env.get('GOOGLE_TOKEN_URL') || 'https://oauth2.googleapis.com/token';

const FULL = 8;
const CLASS_SUFFIX = 'spaceco_stamps_v1';
const HERO = `/wallet/hero2.png`; // change the file name to make phones load a new banner
const SITE = 'https://card.spacecoworkspace.com';
const BOOK = 'https://book.spacecoworkspace.com/';
const WHATSAPP = 'https://wa.me/201033104912';
// SpaceCo's pin (from the Google Maps link in Business Info). Phones show the card when the
// holder is near and stays a while; Google sets the distance. Max 10 locations.
const LOCATIONS = [{ latitude: 30.1519151, longitude: 31.6035843 }];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const H = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` };
const last10 = (s: unknown) => String(s ?? '').replace(/\D/g, '').slice(-10);
const cardId = (s: unknown) => (/^SC-[A-Z2-9]{8}$/.test(String(s || '')) ? String(s) : '');

type Card = { id: string; name?: string; phone?: string; stamps?: number; rewardsUsed?: number };

async function getCards(): Promise<Card[]> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/spaceco_kv?key=eq.loyaltyCards&select=value`, { headers: H });
  if (!r.ok) throw new Error('read failed');
  const rows = await r.json();
  if (Array.isArray(rows) && rows.length && rows[0].value != null) {
    const v = JSON.parse(rows[0].value);
    return Array.isArray(v) ? v : [];
  }
  return [];
}

// ── Google service-account sign-in (RS256), done with WebCrypto ──
type SA = { client_email: string; private_key: string };
let _sa: SA | null = null;
let _key: CryptoKey | null = null;
function sa(): SA {
  if (!_sa) _sa = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(KEY_B64), (c) => c.charCodeAt(0))));
  return _sa!;
}
async function signingKey(): Promise<CryptoKey> {
  if (_key) return _key;
  const pem = sa().private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  _key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  return _key;
}
const b64url = (b: Uint8Array | string) => {
  const bytes = typeof b === 'string' ? new TextEncoder().encode(b) : b;
  let s = ''; bytes.forEach((x) => (s += String.fromCharCode(x)));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function jwt(claims: Record<string, unknown>): Promise<string> {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(), new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}
let _tok: { t: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  if (_tok && _tok.exp > Date.now() + 60_000) return _tok.t;
  const now = Math.floor(Date.now() / 1000);
  const assertion = await jwt({ iss: sa().client_email, scope: 'https://www.googleapis.com/auth/wallet_object.issuer', aud: TOKEN_URL, iat: now, exp: now + 3600 });
  const r = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${assertion}`,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('google sign-in failed: ' + r.status);
  _tok = { t: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return _tok.t;
}
async function wallet(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const r = await fetch(`${WALLET}/${path}`, {
    method, headers: { Authorization: `Bearer ${await googleToken()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

// ── the card design (one class) and each customer's card (one object) ──
const classId = () => `${ISSUER}.${CLASS_SUFFIX}`;
const objectId = (id: string) => `${ISSUER}.${id}`;
function classBody() {
  return {
    id: classId(),
    issuerName: 'SpaceCo Workspace',
    programName: 'SpaceCo Card',
    localizedProgramName: { defaultValue: { language: 'en', value: 'SpaceCo Card' }, translatedValues: [{ language: 'ar', value: 'كارت سبيس كو' }] },
    programLogo: { sourceUri: { uri: `${SITE}/wallet/logo.png` }, contentDescription: { defaultValue: { language: 'en', value: 'SpaceCo logo' } } },
    heroImage: { sourceUri: { uri: `${SITE}${HERO}` }, contentDescription: { defaultValue: { language: 'en', value: 'SpaceCo Workspace' } } },
    hexBackgroundColor: '#15161c',
    reviewStatus: 'UNDER_REVIEW',
    multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
    merchantLocations: LOCATIONS,
  };
}
const loc = (en: string, ar: string) => ({ defaultValue: { language: 'en', value: en }, translatedValues: [{ language: 'ar', value: ar }] });
function objectBody(c: Card, active = true) {
  const s = Math.max(0, Number(c.stamps) || 0);
  const ready = s >= FULL;
  return {
    id: objectId(c.id),
    classId: classId(),
    state: active ? 'ACTIVE' : 'INACTIVE',
    accountId: c.id,
    accountName: String(c.name || '').slice(0, 60) || 'SpaceCo member',
    loyaltyPoints: { label: 'Stamps', localizedLabel: loc('Stamps', 'الأختام'), balance: { string: `${Math.min(s, FULL)} / ${FULL}${s > FULL ? ` +${s - FULL}` : ''}` } },
    secondaryLoyaltyPoints: { label: 'Free reward', localizedLabel: loc('Free reward', 'المكافأة'), balance: { string: ready ? 'Ready 🎁' : `${FULL - s} stamp${FULL - s === 1 ? '' : 's'} to go` } },
    barcode: { type: 'QR_CODE', value: c.id, alternateText: c.id },
    merchantLocations: LOCATIONS,
    textModulesData: [
      { id: 'how', header: 'How it works', body: `A stamp every visit. ${FULL} stamps = a free Shared Space day or your first hour free in a private room. Show this card or give your mobile number at the desk.` },
      { id: 'how_ar', header: 'إزاي بيشتغل', body: `ختم في كل زيارة. ${FULL} أختام = يوم مجاني في المساحة المشتركة أو أول ساعة مجانًا في غرفة خاصة. وري الكارت ده أو قول رقم موبايلك في الاستقبال.` },
    ],
    linksModuleData: { uris: [
      { id: 'book', uri: BOOK, description: 'Book a room / احجز' },
      { id: 'wa', uri: WHATSAPP, description: 'WhatsApp SpaceCo' },
    ] },
  };
}
let _classReady = false;
async function ensureClass(force = false) {
  if (_classReady && !force) return;
  const g = await wallet('GET', `loyaltyClass/${classId()}`);
  if (g.status === 404) {
    const p = await wallet('POST', 'loyaltyClass', classBody());
    if (p.status >= 300) throw new Error('class create failed: ' + p.status + ' ' + JSON.stringify(p.data).slice(0, 300));
  } else if (g.status === 200) {
    // A design published before a new field existed is brought up to date once.
    const stale = !Array.isArray(g.data?.merchantLocations) || !g.data.merchantLocations.length || g.data?.heroImage?.sourceUri?.uri !== `${SITE}${HERO}`;
    if (force || stale) {
      const u = await wallet('PUT', `loyaltyClass/${classId()}`, classBody());
      if (u.status >= 300) throw new Error('class update failed: ' + u.status + ' ' + JSON.stringify(u.data).slice(0, 300));
    }
  } else throw new Error('class read failed: ' + g.status);
  _classReady = true;
}
// Create the card, or bring an existing one up to date. Returns 'created' | 'updated'.
async function upsertObject(c: Card, active = true): Promise<string> {
  const body = objectBody(c, active);
  const p = await wallet('PATCH', `loyaltyObject/${body.id}`, body);
  if (p.status === 200) return 'updated';
  if (p.status !== 404) throw new Error('card update failed: ' + p.status + ' ' + JSON.stringify(p.data).slice(0, 300));
  const i = await wallet('POST', 'loyaltyObject', body);
  if (i.status >= 300) throw new Error('card create failed: ' + i.status + ' ' + JSON.stringify(i.data).slice(0, 300));
  return 'created';
}
const clean = (s: unknown, max: number) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function caller(req: Request): Promise<{ role: string; name: string } | null> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || token === ANON || token === SERVICE) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: ANON || SERVICE, Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const u = await r.json();
  const role = String(u?.app_metadata?.role || '');
  return role ? { role, name: String(u?.app_metadata?.name || '') } : null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (Number(req.headers.get('content-length') || 0) > 4000) return json({ error: 'Request too large' }, 413);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { return json({ error: 'bad request' }, 400); }
  if (!ISSUER || !KEY_B64) return json({ error: 'not configured' }, 503);

  try {
    if (b.action === 'save') {
      const id = cardId(b.card), digits = last10(b.phone);
      if (!id || digits.length < 10) return json({ error: 'card' }, 400);
      const c = (await getCards()).find((x) => x.id === id);
      // Same answer whether the card is missing or the phone does not match: no guessing.
      if (!c || last10(c.phone) !== digits) return json({ error: 'card' }, 404);
      await ensureClass();
      await upsertObject(c);
      const token = await jwt({
        iss: sa().client_email, aud: 'google', typ: 'savetowallet', iat: Math.floor(Date.now() / 1000),
        origins: [SITE], payload: { loyaltyObjects: [{ id: objectId(c.id), classId: classId() }] },
      });
      return json({ ok: true, saveUrl: `https://pay.google.com/gp/v/save/${token}` });
    }

    const me = await caller(req);
    if (!me) return json({ error: 'Please sign in again.' }, 401);

    if (b.action === 'sync') {
      const id = cardId(b.card);
      if (!id) return json({ error: 'card' }, 400);
      if (b.remove === true) {
        const g = await wallet('GET', `loyaltyObject/${objectId(id)}`);
        if (g.status === 404) return json({ ok: true, inWallet: false });
        const p = await wallet('PATCH', `loyaltyObject/${objectId(id)}`, { state: 'INACTIVE' });
        return json({ ok: p.status === 200, inWallet: true });
      }
      const c = (await getCards()).find((x) => x.id === id);
      if (!c) return json({ error: 'card' }, 404);
      const g = await wallet('GET', `loyaltyObject/${objectId(id)}`);
      if (g.status === 404) return json({ ok: true, inWallet: false }); // not added to a phone yet
      if (g.status !== 200) throw new Error('card read failed: ' + g.status);
      const p = await wallet('PATCH', `loyaltyObject/${objectId(id)}`, objectBody(c));
      if (p.status !== 200) throw new Error('card update failed: ' + p.status);
      const note = clean(b.note, 160);
      let notified = false;
      if (note) {
        const m = await wallet('POST', `loyaltyObject/${objectId(id)}/addMessage`, { message: {
          id: 'm' + Date.now(), header: clean(b.noteHeader, 40) || 'SpaceCo Workspace', body: note, messageType: 'TEXT_AND_NOTIFY',
        } });
        notified = m.status === 200;
      }
      return json({ ok: true, inWallet: true, notified });
    }

    if (b.action === 'design') {
      if (me.role !== 'owner' && me.role !== 'admin') return json({ error: 'Owner or admin only.' }, 403);
      await ensureClass(true);
      return json({ ok: true, classId: classId() });
    }

    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error('loyalty-wallet', String(e));
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
