const STORE_PREFIX = 'articraft-visuals-share-v1';
const ONLINE_TTL_MS = 60_000;
const MAX_BODY_BYTES = 12_000;
const MAX_COSMETICS = 12;

const SERVER_RE = /^[a-z0-9._:-]{1,80}$/;
const IGN_RE = /^[a-zA-Z0-9_]{1,16}$/;
const COSMETIC_TYPE_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const ANIMATION_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function normalizeServer(value) {
  if (typeof value !== 'string') return null;
  const server = value.trim().toLowerCase();
  if (!SERVER_RE.test(server)) return null;
  return server;
}

function normalizeIgn(value) {
  if (typeof value !== 'string') return null;
  const ign = value.trim();
  return IGN_RE.test(ign) ? ign : null;
}

function profileKey(server, ign) {
  return `${STORE_PREFIX}/profiles/${server}/${ign.toLowerCase()}`;
}

function presenceKey(server, ign) {
  return `${STORE_PREFIX}/online/${server}/${ign.toLowerCase()}`;
}

function emoteKey(server, ign) {
  return `${STORE_PREFIX}/emotes/${server}/${ign.toLowerCase()}`;
}

async function readJson(store, key) {
  return store.get(key, { type: 'json', consistency: 'strong' });
}

function cleanCosmetics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const output = {};
  for (const [type, raw] of Object.entries(value).slice(0, MAX_COSMETICS)) {
    if (!COSMETIC_TYPE_RE.test(type)) continue;
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 0 || index > 100_000) continue;
    output[type.toLowerCase()] = index;
  }
  return output;
}

function cleanCape(value) {
  if (value === null || value === undefined || value === '') return null;
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 && index <= 100_000 ? index : null;
}

function cleanAnimation(value) {
  if (typeof value !== 'string') return 'none';
  const animation = value.trim();
  return animation === 'none' || ANIMATION_RE.test(animation) ? animation : 'none';
}

async function saveProfile(store, server, ign, payload, now) {
  const key = profileKey(server, ign);
  const previous = await readJson(store, key).catch(() => null);
  const profile = {
    ign,
    server,
    cosmetics: cleanCosmetics(payload.cosmetics ?? previous?.cosmetics),
    cape: payload.cape === undefined ? (previous?.cape ?? null) : cleanCape(payload.cape),
    version: now,
    updatedAt: now,
  };
  await store.setJSON(key, profile);
  return profile;
}

export async function handleCosmeticsRequest(request, store, now = Date.now()) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }

  const url = new URL(request.url);
  if (request.method === 'GET') {
    const action = (url.searchParams.get('action') || '').toLowerCase();
    const server = normalizeServer(url.searchParams.get('server'));
    if (!server) return json({ ok: false, error: 'Invalid server id' }, 400);

    if (action === 'get') {
      const ign = normalizeIgn(url.searchParams.get('ign'));
      if (!ign) return json({ ok: false, found: false, error: 'Invalid player name' }, 400);
      let profile = await readJson(store, profileKey(server, ign)).catch(() => null);
      if (!profile && server !== 'global') {
        profile = await readJson(store, profileKey('global', ign)).catch(() => null);
      }
      if (!profile) return json({ ok: true, found: false });
      return json({
        ok: true,
        found: true,
        ign: profile.ign || ign,
        version: Number(profile.version) || Number(profile.updatedAt) || 1,
        cosmetics: cleanCosmetics(profile.cosmetics),
        cape: cleanCape(profile.cape),
      });
    }

    if (action === 'active') {
      const prefix = `${STORE_PREFIX}/online/${server}/`;
      const { blobs = [] } = await store.list({ prefix });
      const active = {};
      for (const item of blobs) {
        const presence = await readJson(store, item.key).catch(() => null);
        if (!presence || !Number.isFinite(Number(presence.lastSeen)) || now - Number(presence.lastSeen) > ONLINE_TTL_MS) {
          await store.delete(item.key).catch(() => {});
          continue;
        }
        const ign = normalizeIgn(presence.ign);
        if (ign) active[ign] = Number(presence.version) || Number(presence.lastSeen);
      }
      return json({ ok: true, active });
    }

    if (action === 'emotes') {
      const players = (url.searchParams.get('players') || '').split(',').map(normalizeIgn).filter(Boolean).slice(0, 80);
      const emotes = [];
      for (const ign of players) {
        const [presence, emote] = await Promise.all([
          readJson(store, presenceKey(server, ign)).catch(() => null),
          readJson(store, emoteKey(server, ign)).catch(() => null),
        ]);
        if (presence && now - Number(presence.lastSeen || 0) <= ONLINE_TTL_MS && emote && emote.anim && emote.anim !== 'none') {
          emotes.push({ ign, anim: cleanAnimation(emote.anim) });
        }
      }
      return json({ ok: true, emotes });
    }

    if (action === 'health') {
      return json({ ok: true, service: 'ArtiCraft Visual Sync', storage: 'Netlify Blobs', ttlMs: ONLINE_TTL_MS });
    }

    return json({ ok: false, error: 'Unknown action' }, 400);
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);

  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) return json({ ok: false, error: 'Request too large' }, 413);

  let body;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ ok: false, error: 'Request too large' }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: 'Invalid JSON' }, 400);
  }

  const action = typeof body.action === 'string' ? body.action.toLowerCase() : 'sync';
  const server = normalizeServer(body.server);
  const ign = normalizeIgn(body.ign);
  if (!server || !ign) return json({ ok: false, error: 'Invalid server or player name' }, 400);

  if (action === 'sync') {
    const profile = await saveProfile(store, server, ign, body, now);
    if (body.profileOnly !== true) {
      await store.setJSON(presenceKey(server, ign), {
        ign,
        server,
        version: profile.version,
        lastSeen: now,
      });
    }
    return json({ ok: true, action: 'sync', ign, version: profile.version, online: body.profileOnly !== true });
  }

  if (action === 'leave') {
    await store.delete(presenceKey(server, ign));
    await store.delete(emoteKey(server, ign));
    return json({ ok: true, action: 'leave', ign });
  }

  if (action === 'emote') {
    const anim = cleanAnimation(body.anim);
    await store.setJSON(emoteKey(server, ign), { ign, anim, updatedAt: now });
    // Also refresh presence so an emote packet keeps the player online.
    const existing = await readJson(store, presenceKey(server, ign)).catch(() => null);
    await store.setJSON(presenceKey(server, ign), {
      ign,
      server,
      version: Number(existing?.version) || now,
      lastSeen: now,
    });
    return json({ ok: true, action: 'emote', ign, anim });
  }

  return json({ ok: false, error: 'Unknown action' }, 400);
}
