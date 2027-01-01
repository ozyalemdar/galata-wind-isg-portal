// Galata Wind İSG Portalı — Cloudflare Worker
// Görevleri: Cloudflare Access (Entra ID) oturumunu doğrulamak, kullanıcıyı
// portal listesiyle eşleştirmek, rol bazlı yetkiyi sunucuda uygulamak,
// D1 veritabanına okuma/yazma ve kayıt geçmişini (audit log) tutmak.
//
// Gerekli ayarlar (Worker > Settings):
//   Bağlantı (binding): DB  -> D1 veritabanı "isg-portal-pilot"
//   Değişkenler: TEAM_DOMAIN, POLICY_AUD, ADMIN_EMAILS

/* Panel kurulumunda portal arayüzü bu dosyanın içine gömülüdür.
   Proje (wrangler) kurulumunda arayüz public/index.html'den sunulur. */
const INDEX_HTML = /*__INDEX_HTML__*/null;

const DOC_COLLS = new Set(['bildirimler', 'dof', 'risk', 'egitimler', 'kkd', 'dokumanlar', 'iso45001',
  'duyurular', 'acil', 'yukleniciler', 'kullanicilar', 'ayarlar', 'videoegitim', 'videoilerleme', 'ypersonel',
  'sinav', 'sinavdenemeleri', 'nokta']);
const LOG_KINDS = new Set(['audit', 'eposta']);
// Tamamlanmış İSG form kayıtları: DOC_COLLS dışında; /api/data ile herkese dağıtılmaz, /api/form üzerinden okunur
const FORM_COLL = 'formkayitlari';
// saha: sahada çalışan (Çalışan yetkileri + kendi sahasındaki kontrol formu kayıtlarını paylaşma)
// guvenlik: kapı görevlisi (yalnızca kapı sorgusu)
const ROLES = ['calisan', 'saha', 'yonetici', 'isg', 'guvenlik'];
const TUR_PREFIX = { ramak: 'RK', tehlike: 'TH', kaza: 'KZ' };
const NUMBERED = { dof: 'DOF', risk: 'RD' };           // bildirimler: türe göre
const BIL_DURUM = ['Yeni', 'İnceleniyor', 'DÖF Açıldı', 'Kapatıldı'];
const DOF_DURUM = ['Açık', 'Devam Ediyor', 'Doğrulama Bekliyor', 'Kapandı'];
const BIL_FIELDS = ['baslik', 'tarih', 'saat', 'saha', 'konum', 'aciklama', 'siddet', 'anlikOnlem', 'kazaTuru',
  'etkilenen', 'yaraliSayisi', 'kayipGun', 'yaraBolge', 'tanik', 'oneri', 'ekler', 'anonim'];
const DOF_PROGRESS = ['ilerleme', 'durum', 'guncellemeNotu', 'ekler'];
const MAX_DOC_BYTES = 1_900_000;   // D1 satır sınırı ~2 MB
const MAX_BODY_BYTES = 2_600_000;
const LOG_DAYS = 45;

const SEC_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://www.youtube.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://cdn.jsdelivr.net",
    "worker-src 'self' blob:",
    // Video eğitimleri dış bağlantıdan (https) oynatılır
    "media-src 'self' https:",
    // YouTube videoları gizlilik odaklı gömme adresiyle (youtube-nocookie) oynatılır
    "frame-src https://www.youtube-nocookie.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

/* ---------------- yardımcılar ---------------- */
const enc = new TextEncoder();
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS },
});
const fail = (status, error, extra = {}) => json({ error, ...extra }, status);
const str = (v, n) => String(v ?? '').slice(0, n);
const pick = (o, keys) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]));
const trDate = (ms = Date.now()) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10); // Türkiye saati (UTC+3)
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const cleanDomain = d => String(d || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const deny = (msg = 'Bu işlem için yetkiniz yok.') => { throw new HttpError(403, msg); };

function isConfigured(env) {
  const t = cleanDomain(env.TEAM_DOMAIN), a = String(env.POLICY_AUD || '');
  return !!(t && a && !t.includes('TAKIM-ADI') && !a.includes('ACCESS_AUD'));
}
function isDev(env, url) {
  return !!env.DEV_EMAIL && ['localhost', '127.0.0.1'].includes(url.hostname);
}

/* ---------------- Cloudflare Access JWT doğrulama ---------------- */
let JWKS = { keys: null, at: 0 };
function b64u(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const b = atob(s), u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
async function getKeys(team, force) {
  if (!force && JWKS.keys && Date.now() - JWKS.at < 3600e3) return JWKS.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error('Access sertifikaları alınamadı');
  const j = await r.json(), keys = {};
  for (const k of j.keys || []) {
    if (k.kty !== 'RSA' || !k.kid) continue;
    keys[k.kid] = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  JWKS = { keys, at: Date.now() };
  return keys;
}
function cookie(req, name) {
  const c = req.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
async function verifyAccess(req, env) {
  const token = req.headers.get('Cf-Access-Jwt-Assertion') || cookie(req, 'CF_Authorization');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const header = parse(new TextDecoder().decode(b64u(parts[0])));
  const payload = parse(new TextDecoder().decode(b64u(parts[1])));
  if (!header || !payload || header.alg !== 'RS256') return null;
  const team = cleanDomain(env.TEAM_DOMAIN);
  let keys = await getKeys(team);
  if (!keys[header.kid]) keys = await getKeys(team, true);
  const key = keys[header.kid];
  if (!key) return null;
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const now = Date.now() / 1000;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(String(env.POLICY_AUD).trim())) return null;
  if (!payload.exp || payload.exp < now) return null;
  if (payload.nbf && payload.nbf > now + 60) return null;
  if (payload.iss !== `https://${team}`) return null;
  return String(payload.email || '').trim().toLowerCase() || null;
}
async function identify(req, env, url) {
  if (isDev(env, url)) return String(env.DEV_EMAIL).trim().toLowerCase();
  if (!isConfigured(env)) return null;
  return verifyAccess(req, env);
}

/* ---------------- kullanıcı ve görünürlük ---------------- */
async function loadUser(env, email) {
  const row = await env.DB.prepare(
    "SELECT id, data FROM docs WHERE coll = 'kullanicilar' AND deleted = 0 AND lower(json_extract(data, '$.eposta')) = ?1 LIMIT 1"
  ).bind(email).first();
  if (row) {
    const u = parse(row.data) || {};
    return { ...u, id: row.id, eposta: email, rol: ROLES.includes(u.rol) ? u.rol : 'calisan' };
  }
  const admins = String(env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (admins.includes(email)) {
    return { id: 'gecici', username: email.split('@')[0], ad: email, rol: 'isg', ekip: 'İSG', saha: '', eposta: email, gecici: true };
  }
  return null;
}
async function userIndex(env) {
  const { results } = await env.DB.prepare(
    "SELECT json_extract(data, '$.username') AS un, json_extract(data, '$.ekip') AS ek, lower(json_extract(data, '$.eposta')) AS ep FROM docs WHERE coll = 'kullanicilar' AND deleted = 0"
  ).all();
  const ekip = new Map(), mails = new Set();
  for (const r of results) { if (r.un) ekip.set(r.un, r.ek || ''); if (r.ep) mails.add(r.ep); }
  return { ekipOf: un => ekip.get(un) || '', mails };
}
function canSee(u, coll, d, ekipOf) {
  if (u.rol === 'isg') return true;
  if (u.rol === 'guvenlik') return false;   // güvenlik rolü yalnızca /api/gate kullanır
  const me = u.username, mgr = u.rol === 'yonetici';
  switch (coll) {
    case 'bildirimler': return d.bildiren === me || (mgr && !!u.ekip && d.ekip === u.ekip);
    case 'dof': return d.sorumlu === me || (mgr && !!u.ekip && d.ekip === u.ekip);
    case 'egitimler': return (d.katilimcilar || []).some(k => k && (k.u === me || (mgr && !!u.ekip && ekipOf(k.u) === u.ekip)));
    case 'kkd':
    case VIDEO_PROG:
    case EXAM_ATT: return d.u === me || (mgr && !!u.ekip && ekipOf(d.u) === u.ekip);
    case FORM_COLL: return false;   // formVisible() ile, yalnızca /api/form üzerinden
    case YP_COLL: return false;     // yüklenici personeli yalnızca İSG'ye açık
    case VIDEO_COURSE: return d.taslak !== true;   // sınavı eklenmemiş (taslak) eğitimi yalnızca İSG görür
    default: return true;
  }
}
const hidesReporter = (u, coll, d) => coll === 'bildirimler' && u.rol !== 'isg' && !!d.anonim && d.bildiren !== u.username;
const redact = (u, coll, d) => hidesReporter(u, coll, d) ? { ...d, bildiren: '', olusturan: '' } : d;

// Rol isg değilse: görebildiği kayıtlar (anahtar "coll/id") -> bildiren gizli mi?
async function visibleMap(env, u, ekipOf) {
  const { results } = await env.DB.prepare(
    `SELECT coll, id, json_extract(data,'$.bildiren') AS bildiren, json_extract(data,'$.ekip') AS ekip, json_extract(data,'$.sorumlu') AS sorumlu, json_extract(data,'$.u') AS uu, json_extract(data,'$.katilimcilar') AS kat, json_extract(data,'$.anonim') AS anonim, json_extract(data,'$.taslak') AS taslak FROM docs WHERE deleted = 0 AND coll <> '${FORM_COLL}'`
  ).all();
  const m = new Map();
  for (const r of results) {
    const d = { bildiren: r.bildiren, ekip: r.ekip, sorumlu: r.sorumlu, u: r.uu, katilimcilar: parse(r.kat) || [], anonim: !!r.anonim, taslak: !!r.taslak };
    if (canSee(u, r.coll, d, ekipOf)) m.set(r.coll + '/' + r.id, hidesReporter(u, r.coll, d));
  }
  return m;
}

/* ---------------- yazma yetkisi ---------------- */
function authorize(u, coll, old, data) {
  const me = u.username, mgr = u.rol === 'yonetici';
  if (u.rol === 'isg') {
    if (coll === YP_COLL) return cleanPersonel(data, old);
    const rec = { ...data };
    if (coll === 'bildirimler') {
      if (!old) {
        if (!TUR_PREFIX[rec.tur]) throw new HttpError(400, 'Geçersiz bildirim türü.');
        rec.bildiren = rec.bildiren || me; rec.durum = rec.durum || 'Yeni'; rec.ekip = rec.ekip ?? (u.ekip || '');
      } else { rec.tur = old.tur; rec.bildiren = old.bildiren; }
    }
    return rec;
  }
  switch (coll) {
    case 'bildirimler': {
      if (!old) {
        if (!TUR_PREFIX[data.tur]) throw new HttpError(400, 'Geçersiz bildirim türü.');
        const rec = { ...pick(data, BIL_FIELDS), tur: data.tur, durum: 'Yeni', bildiren: me, ekip: u.ekip || '' };
        if (rec.tur === 'kaza') rec.anonim = false;
        return rec;
      }
      if (old.bildiren === me && old.durum === 'Yeni' && (!data.durum || data.durum === 'Yeni')) {
        const rec = { ...old, ...pick(data, BIL_FIELDS) };
        if (old.tur === 'kaza') rec.anonim = false;
        return rec;
      }
      if (mgr && u.ekip && old.ekip === u.ekip) {
        if (!BIL_DURUM.includes(data.durum)) throw new HttpError(400, 'Geçersiz durum.');
        return { ...old, durum: data.durum };
      }
      return deny();
    }
    case 'dof': {
      if (!old || !(old.sorumlu === me || (mgr && u.ekip && old.ekip === u.ekip))) return deny();
      if (old.durum === 'Kapandı') return deny('Kapanmış DÖF güncellenemez.');
      const p = pick(data, DOF_PROGRESS);
      if (p.durum !== undefined && !DOF_DURUM.includes(p.durum)) throw new HttpError(400, 'Geçersiz durum.');
      if (p.durum === 'Kapandı') return deny('Kapatma, İSG departmanının etkinlik doğrulamasıyla yapılır.');
      if (p.ilerleme !== undefined) p.ilerleme = Math.max(0, Math.min(100, Number(p.ilerleme) || 0));
      return { ...old, ...p };
    }
    case 'kkd': {
      if (old && old.u === me && old.durum === 'Teslim Bekliyor' && data.durum === 'Teslim Edildi') {
        return { ...old, durum: 'Teslim Edildi', onay: new Date().toISOString() };
      }
      return deny();
    }
    default: return deny();
  }
}

async function writeAudit(env, entry) {
  const ts = entry.ts || new Date().toISOString();
  await env.DB.prepare('INSERT INTO logs (kind, ts, gun, data) VALUES (?1, ?2, ?3, ?4)')
    .bind('audit', ts, trDate(), JSON.stringify({ ...entry, ts })).run();
}

/* ---------------- uç noktalar ---------------- */
async function getData(env, u, url) {
  const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
  const logSince = Math.max(0, Number(url.searchParams.get('logSince')) || 0);
  const now = Date.now();
  const { ekipOf } = await userIndex(env);

  const rows = since
    ? (await env.DB.prepare(`SELECT coll, id, data, deleted FROM docs WHERE updated_at > ?1 AND coll <> '${FORM_COLL}'`).bind(since - 5000).all()).results
    : (await env.DB.prepare(`SELECT coll, id, data, deleted FROM docs WHERE deleted = 0 AND coll <> '${FORM_COLL}'`).all()).results;
  const docs = [];
  for (const r of rows) {
    if (!DOC_COLLS.has(r.coll)) continue;
    if (r.deleted) { docs.push({ coll: r.coll, id: r.id, deleted: 1 }); continue; }
    const d = parse(r.data);
    if (!d) continue;
    if (canSee(u, r.coll, d, ekipOf)) docs.push({ coll: r.coll, id: r.id, data: redact(u, r.coll, d) });
    else if (since) docs.push({ coll: r.coll, id: r.id, deleted: 1 });
  }

  const lr = (logSince
    ? await env.DB.prepare('SELECT id, kind, gun, data FROM logs WHERE id > ?1 AND kind <> \'kapi\' ORDER BY id LIMIT 5000').bind(logSince).all()
    : await env.DB.prepare('SELECT id, kind, gun, data FROM logs WHERE gun >= ?1 AND kind <> \'kapi\' ORDER BY id DESC LIMIT 20000').bind(trDate(now - LOG_DAYS * 864e5)).all()
  ).results;
  let lastLog = logSince, vis = null;
  const logs = [];
  for (const l of lr) {
    lastLog = Math.max(lastLog, l.id);
    if (!LOG_KINDS.has(l.kind)) continue;
    if (l.kind === 'eposta' && u.rol !== 'isg') continue;
    let e = parse(l.data);
    if (!e) continue;
    if (l.kind === 'audit' && u.rol !== 'isg') {
      if (!vis) vis = await visibleMap(env, u, ekipOf);
      const key = e.coll + '/' + e.kayit;
      if (!vis.has(key)) { if (e.u !== u.username) continue; }
      else if (vis.get(key) && e.u !== u.username) e = { ...e, u: '' };
    }
    logs.push({ kind: l.kind, gun: l.gun, entry: e });
  }
  if (!logSince) logs.reverse();
  return json({ docs, logs, now, lastLog });
}

async function putDoc(env, u, coll, id, body) {
  const data = body && body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Geçersiz veri.');
  const cur = await env.DB.prepare('SELECT data, deleted FROM docs WHERE coll = ?1 AND id = ?2').bind(coll, id).first();
  if (cur && cur.deleted) throw new HttpError(409, 'Bu kayıt silinmiş.');
  const old = cur ? parse(cur.data) : null;
  if (old && !canSee(u, coll, old, (await userIndex(env)).ekipOf)) deny();

  if (coll === VIDEO_PROG) deny('İzleme ilerlemesi yalnızca video oynatıcı üzerinden kaydedilir.');
  if (coll === EXAM_META || coll === EXAM_ATT) deny('Sınav kayıtları yalnızca sınav ekranından yazılır.');
  if (coll === POINT_META) deny('Etkileşim noktaları yalnızca nokta düzenleyicisinden yazılır.');
  const rec = authorize(u, coll, old, data);
  delete rec.id;
  if (coll === VIDEO_COURSE) cleanCourse(rec, old);
  const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
  rec.olusturan = old ? (old.olusturan ?? rec.olusturan ?? '') : u.username;
  rec.olusturma = old ? (old.olusturma ?? rec.olusturma ?? nowIso) : nowIso;
  rec.guncelleme = nowIso;
  rec.guncelleyen = u.username;

  if (coll === 'kullanicilar') {
    rec.eposta = String(rec.eposta || '').trim().toLowerCase();
    rec.username = String(rec.username || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rec.eposta)) throw new HttpError(400, 'Geçerli bir e-posta girin.');
    if (!rec.username) throw new HttpError(400, 'Kullanıcı adı gerekli.');
    if (!ROLES.includes(rec.rol)) throw new HttpError(400, 'Geçersiz rol.');
    const dup = await env.DB.prepare(
      "SELECT id FROM docs WHERE coll = 'kullanicilar' AND deleted = 0 AND id <> ?2 AND (lower(json_extract(data, '$.eposta')) = ?1 OR json_extract(data, '$.username') = ?3) LIMIT 1"
    ).bind(rec.eposta, id, rec.username).first();
    if (dup) throw new HttpError(409, 'Bu e-posta ya da kullanıcı adı başka bir kullanıcıda tanımlı.');
  }

  const prefix = !old && (coll === 'bildirimler' ? TUR_PREFIX[rec.tur] : NUMBERED[coll]);
  if (old && old.no) rec.no = old.no;
  const payload = JSON.stringify(rec);
  if (enc.encode(payload).length > MAX_DOC_BYTES) throw new HttpError(413, 'Kayıt çok büyük. Ekleri küçültüp ya da azaltıp tekrar deneyin.');

  let row;
  if (prefix) {
    const pre = `${prefix}-${trDate().slice(0, 4)}-`;
    row = await env.DB.prepare(
      `INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by)
       VALUES (?1, ?2, json_set(?3, '$.no', ?4 || printf('%04d', 1 + COALESCE((
         SELECT MAX(CAST(substr(json_extract(data, '$.no'), ?5) AS INTEGER)) FROM docs
         WHERE coll = ?1 AND json_extract(data, '$.no') LIKE ?4 || '%'), 0))), 0, ?6, ?7)
       RETURNING data`
    ).bind(coll, id, payload, pre, pre.length + 1, nowMs, u.eposta).first();
  } else {
    row = await env.DB.prepare(
      `INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, 0, ?4, ?5)
       ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at, updated_by = excluded.updated_by
       RETURNING data`
    ).bind(coll, id, payload, nowMs, u.eposta).first();
  }
  const saved = parse(row.data);
  const meta = (body && body.meta) || {};
  await writeAudit(env, {
    u: u.username, islem: str(meta.islem || (old ? 'Güncelleme' : 'Oluşturma'), 60), coll, kayit: id,
    detay: str(prefix ? saved.no : (meta.detay || saved.no || saved.baslik || saved.ad || ''), 160),
  });
  return json({ ok: true, data: redact(u, coll, saved) });
}

async function deleteDoc(env, u, coll, id, body) {
  if (u.rol !== 'isg') deny('Kayıt silme yetkisi yalnızca İSG departmanındadır.');
  const r = await env.DB.prepare('UPDATE docs SET deleted = 1, updated_at = ?1, updated_by = ?2 WHERE coll = ?3 AND id = ?4 AND deleted = 0')
    .bind(Date.now(), u.eposta, coll, id).run();
  if (!r.meta.changes) throw new HttpError(404, 'Kayıt bulunamadı.');
  const meta = (body && body.meta) || {};
  await writeAudit(env, { u: u.username, islem: 'Silme', coll, kayit: id, detay: str(meta.detay, 160) });
  return json({ ok: true });
}

/* ---------------- İSG form kayıtları ---------------- */
// Görünürlük: İSG hepsini; diğerleri kendi kayıtlarını ve (ekibi tanımlıysa) ekip arkadaşlarının kayıtlarını görür.
// Ekip paylaşımı, "listeyi son kayıttan al" akışı içindir (ekipman listesi başka bir teknik personelden devralınabilir).
// Saha çalışanı ayrıca aynı sahadaki diğer saha çalışanlarının kayıtlarını görür (formlar saha için doldurulur).
const FORM_ID_RE = /^[a-z0-9-]{3,60}$/;
async function listForms(env, u, url) {
  const f = url.searchParams.get('f') || '';
  if (!FORM_ID_RE.test(f)) throw new HttpError(400, 'Geçersiz form.');
  const limit = Math.max(1, Math.min(60, Number(url.searchParams.get('limit')) || 20));
  const scoped = u.rol !== 'isg';
  const { results } = await env.DB.prepare(
    `SELECT data FROM docs WHERE coll = ?1 AND deleted = 0 AND json_extract(data, '$.formId') = ?2
     ${scoped ? "AND (json_extract(data, '$.olusturan') = ?4 OR (?5 <> '' AND json_extract(data, '$.ekip') = ?5) OR (?6 <> '' AND json_extract(data, '$.saha') = ?6))" : ''}
     ORDER BY updated_at DESC LIMIT ?3`
  ).bind(...(scoped ? [FORM_COLL, f, limit, u.username, u.ekip || '', u.rol === 'saha' ? (u.saha || '') : ''] : [FORM_COLL, f, limit])).all();
  return json({ ok: true, kayitlar: results.map(r => parse(r.data)).filter(Boolean).map(r => r.data) });
}

async function createForm(env, u, body) {
  const formId = body && body.formId, data = body && body.data;
  if (!FORM_ID_RE.test(String(formId || ''))) throw new HttpError(400, 'Geçersiz form.');
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.meta || typeof data.meta !== 'object') throw new HttpError(400, 'Geçersiz veri.');
  const code = String(body.code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 20) || 'FORM';
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const pre = `${code}-${trDate(now).replaceAll('-', '')}-`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const m = await env.DB.prepare("SELECT MAX(CAST(substr(id, ?3) AS INTEGER)) AS n FROM docs WHERE coll = ?1 AND id LIKE ?2 || '%'")
      .bind(FORM_COLL, pre, pre.length + 1).first();
    const no = pre + String((m && m.n || 0) + 1 + attempt).padStart(4, '0');
    // Sunucu alanları istemciden gelene üstün gelir
    const rec = {
      formId, no, olusturan: u.username, ekip: u.ekip || '', saha: u.saha || '', olusturma: nowIso,
      data: { ...data, meta: { ...data.meta, formId, recordNo: no, completedAt: nowIso, by: u.ad || u.username } },
    };
    const payload = JSON.stringify(rec);
    if (enc.encode(payload).length > MAX_DOC_BYTES) throw new HttpError(413, 'Kayıt çok büyük.');
    try {
      await env.DB.prepare('INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, 0, ?4, ?5)')
        .bind(FORM_COLL, no, payload, now, u.eposta).run();
    } catch (e) {
      if (/UNIQUE|constraint/i.test(String(e && e.message))) continue;   // aynı anda başka kayıt aynı numarayı aldı
      throw e;
    }
    await writeAudit(env, { u: u.username, islem: 'Form kaydı', coll: FORM_COLL, kayit: no, detay: str(code + ' ' + formId, 160) });
    return json({ ok: true, data: rec.data });
  }
  throw new HttpError(409, 'Kayıt numarası atanamadı, tekrar deneyin.');
}

async function deleteForm(env, u, no) {
  if (u.rol !== 'isg') deny('Kayıt silme yetkisi yalnızca İSG departmanındadır.');
  const r = await env.DB.prepare('UPDATE docs SET deleted = 1, updated_at = ?1, updated_by = ?2 WHERE coll = ?3 AND id = ?4 AND deleted = 0')
    .bind(Date.now(), u.eposta, FORM_COLL, no).run();
  if (!r.meta.changes) throw new HttpError(404, 'Kayıt bulunamadı.');
  await writeAudit(env, { u: u.username, islem: 'Silme', coll: FORM_COLL, kayit: no, detay: str(no, 160) });
  return json({ ok: true });
}

/* ---------------- yüklenici personeli ve kapı kontrolü ---------------- */
// ypersonel: yüklenici firma personeli. TCKN tutulmaz; kapıda güvenlik görevlisi fiziksel kimlik kontrolü yapar.
// Kart kodu yalnızca sunucuda üretilir ve sonradan değişmez. Uygunluk kuralı yalnızca burada (evalPersonel) hesaplanır;
// arayüz sonucu /api/ypdurum ve /api/gate yanıtlarından gösterir. Kapı okumaları logs tablosuna kind='kapi' ile yalnızca eklenir.
// TODO: doğrulanacak: zorunlu personel belgeleri ve hangilerinin süreli olduğu İSG departmanınca onaylanmalı.
const YP_COLL = 'ypersonel';
const YP_BELGE = [
  { tip: 'SGK İşe Giriş Bildirgesi', sureli: false },
  { tip: 'Sağlık Raporu', sureli: true },
  { tip: 'İSG Eğitim Belgesi', sureli: true },
];
const KART_RE = /^GWK-[A-HJ-NP-Z2-9]{10}$/;       // 32 karakterlik alfabe: I, O, 0, 1 yok
const KART_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const trTarih = s => String(s || '').split('-').reverse().join('.');
function newKart() {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return 'GWK-' + Array.from(b, x => KART_ABC[x % 32]).join('');   // 256 % 32 = 0: sapma yok
}
function cleanPersonel(data, old) {
  const out = {
    ad: str(data.ad, 120).trim(),
    firmaId: str(data.firmaId, 120),
    gorev: str(data.gorev, 120).trim(),
    durum: data.durum === 'Pasif' ? 'Pasif' : 'Aktif',
    kart: old && KART_RE.test(old.kart || '') ? old.kart : newKart(),
    belgeler: [],
  };
  if (!out.ad) throw new HttpError(400, 'Ad soyad gerekli.');
  if (!out.firmaId) throw new HttpError(400, 'Firma seçin.');
  const seen = new Set();
  for (const b of Array.isArray(data.belgeler) ? data.belgeler : []) {
    const t = YP_BELGE.find(x => b && x.tip === b.tip);
    if (!t || seen.has(t.tip)) continue;
    seen.add(t.tip);
    const bitis = str(b.bitis, 10);
    if (t.sureli && !DATE_RE.test(bitis)) throw new HttpError(400, `${t.tip} için geçerlilik bitiş tarihi gerekli.`);
    out.belgeler.push({ tip: t.tip, bitis: t.sureli ? bitis : '' });
  }
  return out;
}
// Çalışmaya uygun: kayıt aktif + zorunlu belgelerin hepsi var ve süresi dolmamış + bağlı firmanın sözleşmesi sürüyor.
// Tarihler YYYY-MM-DD olduğundan metin karşılaştırması doğrudur; bitiş günü dahil geçerlidir.
function evalPersonel(p, firma, bugun) {
  const n = [];
  if (p.durum !== 'Aktif') n.push('Personel kaydı pasif.');
  for (const t of YP_BELGE) {
    const b = (p.belgeler || []).find(x => x.tip === t.tip);
    if (!b) n.push(`${t.tip} eksik.`);
    else if (t.sureli && (!DATE_RE.test(b.bitis || '') || b.bitis < bugun)) n.push(`${t.tip} süresi dolmuş${b.bitis ? ' (' + trTarih(b.bitis) + ')' : ''}.`);
  }
  if (!firma) n.push('Bağlı firma kaydı bulunamadı.');
  else if (firma.durum === 'Askıda') n.push('Firma askıya alınmış.');
  else if (!DATE_RE.test(firma.sozlesmeBitis || '')) n.push('Firmanın sözleşme bitiş tarihi girilmemiş.');
  else if (firma.sozlesmeBitis < bugun) n.push(`Firma sözleşmesi sona ermiş (${trTarih(firma.sozlesmeBitis)}).`);
  return { ok: n.length === 0, nedenler: n };
}
async function ypDurum(env, u) {
  if (u.rol !== 'isg') deny();
  const bugun = trDate();
  const [pr, fr] = await Promise.all([
    env.DB.prepare('SELECT id, data FROM docs WHERE coll = ?1 AND deleted = 0').bind(YP_COLL).all(),
    env.DB.prepare("SELECT id, data FROM docs WHERE coll = 'yukleniciler' AND deleted = 0").all(),
  ]);
  const firmalar = new Map(fr.results.map(r => [r.id, parse(r.data)]));
  const durum = {};
  for (const r of pr.results) {
    const p = parse(r.data);
    if (p) durum[r.id] = evalPersonel(p, firmalar.get(p.firmaId), bugun);
  }
  return json({ ok: true, belgeTipleri: YP_BELGE, durum });
}
async function postGate(env, u, body) {
  if (u.rol !== 'guvenlik' && u.rol !== 'isg') deny('Kapı kontrolü yetkiniz yok.');
  const kod = String((body && body.kod) || '').trim().toUpperCase();
  const now = Date.now(), ts = new Date(now).toISOString();
  let sonuc = 'bulunamadi', nedenler = ['Kart tanınmadı. Kodu kontrol edin.'], pid = '', p = null, firmaAd = '';
  if (KART_RE.test(kod)) {
    const row = await env.DB.prepare("SELECT id, data FROM docs WHERE coll = ?1 AND deleted = 0 AND json_extract(data, '$.kart') = ?2 LIMIT 1").bind(YP_COLL, kod).first();
    p = row && parse(row.data);
    if (p) {
      pid = row.id;
      const fr = await env.DB.prepare("SELECT data FROM docs WHERE coll = 'yukleniciler' AND id = ?1 AND deleted = 0").bind(String(p.firmaId || '')).first();
      const firma = fr && parse(fr.data);
      firmaAd = firma ? str(firma.firma, 120) : '';
      const r = evalPersonel(p, firma, trDate(now));
      sonuc = r.ok ? 'uygun' : 'eksik';
      nedenler = r.nedenler;
    }
  }
  const out = {
    ts, sonuc, nedenler, kod: p ? kod : '', personelId: pid, ad: p ? str(p.ad, 120) : '', gorev: p ? str(p.gorev, 120) : '', firma: firmaAd, okutan: u.username,
  };
  await env.DB.prepare('INSERT INTO logs (kind, ts, gun, data) VALUES (?1, ?2, ?3, ?4)').bind('kapi', ts, trDate(now), JSON.stringify(out)).run();
  return json({ ok: true, ...out });
}
async function listGate(env, u, url) {
  if (u.rol !== 'isg') deny();
  const g = url.searchParams.get('gun') || '';
  const gun = DATE_RE.test(g) ? g : trDate();
  const { results } = await env.DB.prepare("SELECT data FROM logs WHERE kind = 'kapi' AND gun = ?1 ORDER BY id DESC LIMIT 500").bind(gun).all();
  return json({ ok: true, gun, okumalar: results.map(r => parse(r.data)).filter(Boolean) });
}

/* ---------------- video eğitimleri ---------------- */
// videoegitim: İSG'nin tanımladığı eğitimler; her biri sıralı bölüm listesi (videolar: video ya da etkileşimli HTML) içerir.
// videoilerleme: kullanıcı başına eğitim ilerlemesi (id "<eğitim>:<kullanıcı>"); yalnızca /api/video ve /api/etkilesim ile yazılır.
// İleri sarma engeli: tarayıcı ileri atlamayı geri alır; sunucu da izlenen konumun, videonun açılışından bu yana
// geçen gerçek süreyi aşmasına izin vermez. Bir bölüm ancak önceki bölümler tamamlandıysa tamamlanabilir.
const VIDEO_COURSE = 'videoegitim', VIDEO_PROG = 'videoilerleme';
const VID_ID_RE = /^[\p{L}\p{N}_.-]{1,60}$/u;
const VID_RATE = 1.25, VID_SLACK_S = 5, VID_END_S = 3;
const VID_POINT_SLACK_S = 2, VID_POINTS_MAX = 20, VID_SESS_MAX = 80;
// Bölümler (videolar listesi) karışık olabilir: dosya alanı olan bölüm etkileşimli (HTML), url alanı olan videodur.
// İlerleme bölüm kimliğine bağlıdır; bu yüzden var olan bir bölümün türü değiştirilemez (kaldırılıp yenisi eklenir).
const isHtmlItem = v => !!(v && v.dosya);
const itemsOf = c => (c && Array.isArray(c.videolar) ? c.videolar : []);
// Ek-1 konu kodu (ör. "3f"); "diger": Ek-1 dışı konu
const KONU_RE = /^(1[abcç]|2[abcçd]|3[abcçdefgğhıi]|4|diger)$/;
function cleanCourse(rec, old) {
  rec.ad = str(rec.ad, 200).trim();
  if (!rec.ad) throw new HttpError(400, 'Eğitim adı gerekli.');
  rec.aciklama = str(rec.aciklama, 2000);
  rec.kapsam = 'destekleyici';   // şimdilik tüm eğitimler destekleyicidir; temel eğitim yerine geçmez
  rec.konu = str(rec.konu, 10).trim();
  rec.hazirlayan = str(rec.hazirlayan, 200).trim();
  rec.surum = str(rec.surum, 20).trim();
  if (rec.konu && !KONU_RE.test(rec.konu)) throw new HttpError(400, 'Geçersiz eğitim konusu.');
  if (!old && !(rec.konu && rec.hazirlayan && rec.surum)) throw new HttpError(400, 'Eğitimin konusu, hazırlayanı ve içerik sürümü gerekli.');
  // Yeni eğitim taslaktır; sınav eklenince yayına girer (putExam). Bu alanı istemci değiştiremez.
  rec.taslak = old ? old.taslak === true : true;
  const eski = new Map(itemsOf(old).map(v => [v.id, isHtmlItem(v)]));
  const seen = new Set();
  rec.videolar = itemsOf(rec).slice(0, 200).map(v => {
    const id = str(v && v.id, 60);
    if (!VID_ID_RE.test(id) || seen.has(id)) throw new HttpError(400, 'Geçersiz bölüm kimliği.');
    seen.add(id);
    const html = isHtmlItem(v);
    if (eski.has(id) && eski.get(id) !== html) throw new HttpError(400, 'Bölümün türü değiştirilemez; bölümü kaldırıp yenisini ekleyin.');
    const baslik = str(v.baslik, 200).trim(), aciklama = str(v.aciklama, 1000), dosyaAd = str(v.dosyaAd, 200).trim();
    const ek = dosyaAd ? { dosyaAd } : {};
    const sure = Math.max(0, Math.min(86400, Math.round(Number(v.sure) || 0)));
    if (html) {
      const dosya = str(v.dosya, 300).trim();
      if (!validHtmlPath(dosya)) throw new HttpError(400, 'Etkileşimli bölüm için bir .html dosyası yükleyin ya da portalın /egitimler/ klasöründeki dosyanın yolunu girin. Dış adresler kabul edilmez.');
      if (sure < 1) throw new HttpError(400, 'Etkileşimli bölümün süresini girin.');
      // sureli: dosya ilerleme bildirmez; bölüm, girilen süre kadar açık kalınca tamamlanabilir (postInteractive)
      return { id, baslik: baslik || rec.ad, dosya, sure, aciklama, ...ek, ...(v.sureli === true ? { sureli: true } : {}) };
    }
    const url = str(v.url, 2000).trim();
    if (!validFilePath(url, 'mp4') && !/^https:\/\/[^\s"'<>]+$/i.test(url)) throw new HttpError(400, 'Video için bir MP4 dosyası yükleyin ya da https:// ile başlayan bağlantı girin.');
    return { id, baslik: baslik || 'Video', url, sure, aciklama, ...ek };
  });
  // tur yalnızca özet bilgidir, bölümlerden türetilir
  const h = rec.videolar.filter(isHtmlItem).length;
  rec.tur = !h ? 'video' : h === rec.videolar.length ? 'html' : 'karma';
}
// Çalışanın açabileceği eğitim; taslak eğitim İSG dışındakiler için yok hükmündedir
async function openCourse(env, u, egitim) {
  const course = await docGet(env, VIDEO_COURSE, egitim);
  if (!course || (course.taslak === true && u.rol !== 'isg')) throw new HttpError(404, 'Eğitim bulunamadı.');
  return course;
}
// Etkileşimli bölümlerin ilerlemesi: { <bölüm>: { yuzde, adim, toplam, deneme } }. Tek dosyalık eski kayıtlarda bu alanlar üst düzeydedir.
function etkOf(rec) {
  if (rec.etk && typeof rec.etk === 'object') return { ...rec.etk };
  return rec.yuzde == null ? {} : { [HTML_ITEM]: pick(rec, ['yuzde', 'adim', 'toplam', 'deneme']) };
}
// Bir bölüm tamamlanınca kalınan yer: sonraki bölüm videoysa süresi şimdi başlar, etkileşimliyse video konumu tutulmaz
const nextActive = (next, now) => next && !isHtmlItem(next) ? { v: next.id, t: 0, ileri: 0, bas: now, son: now } : null;

async function postVideo(env, u, body) {
  const egitim = str(body && body.egitim, 120), video = str(body && body.video, 60);
  if (!/^[\p{L}\p{N}_.:@-]{1,80}$/u.test(egitim) || !VID_ID_RE.test(video)) throw new HttpError(400, 'Geçersiz istek.');
  const course = await openCourse(env, u, egitim);
  const vids = itemsOf(course);
  const idx = vids.findIndex(v => v.id === video);
  if (idx < 0) throw new HttpError(404, 'Video bulunamadı.');
  if (isHtmlItem(vids[idx])) throw new HttpError(400, 'Bu bölüm etkileşimlidir; ilerlemesi /api/etkilesim ile kaydedilir.');

  const id = `${egitim}:${u.username}`;
  const cur = await env.DB.prepare('SELECT data, deleted FROM docs WHERE coll = ?1 AND id = ?2').bind(VIDEO_PROG, id).first();
  const old = cur && !cur.deleted ? parse(cur.data) || {} : {};
  const tamam = old.tamam && typeof old.tamam === 'object' ? { ...old.tamam } : {};
  if (vids.slice(0, idx).some(v => !tamam[v.id])) throw new HttpError(409, 'Önce önceki bölümleri tamamlayın.');

  const now = Date.now(), nowIso = new Date(now).toISOString();
  const num = (x, max) => Math.max(0, Math.min(max, Number(x) || 0));
  const t = num(body.t, 86400);
  const prev = old.aktif && old.aktif.v === video ? old.aktif : null;
  const bas = prev && prev.bas ? prev.bas : now;
  // İzlenen konum, videonun ilk açılışından bu yana geçen gerçek süreyi (küçük bir payla) aşamaz
  const cap = (now - bas) / 1000 * VID_RATE + VID_SLACK_S;
  // Cevaplanmamış ilk soru/bilgi noktası, izlenen konumun üst sınırıdır (tamamlanmış videoda aranmaz)
  const pm = tamam[video] ? null : await docGet(env, POINT_META, egitim);
  const bekleyen = pointsOf(pm, video).find(x => !pointDone(old, x.id)) || null;
  const lim = bekleyen ? bekleyen.t + VID_POINT_SLACK_S : Infinity;
  const ileri = Math.max(prev ? prev.ileri || 0 : 0, Math.min(num(body.ileri, 86400), cap, lim));
  let aktif = { v: video, t: Math.min(t, ileri + VID_SLACK_S), ileri, bas, son: now };
  let tamamlandi = false;

  if (body.bitti && !tamam[video]) {
    const sure = vids[idx].sure || num(body.sure, 86400);
    if (!sure) throw new HttpError(400, 'Video süresi bilinmiyor; İSG departmanına bildirin.');
    if (bekleyen) throw new HttpError(409, 'Videodaki soru ve bilgi pencerelerini tamamlamadan video bitirilemez.');
    if (ileri < sure - VID_END_S) throw new HttpError(409, 'Video sonuna kadar izlenmeden tamamlanamaz.');
    tamam[video] = nowIso;
    tamamlandi = true;
    aktif = nextActive(vids[idx + 1], now);
  } else if (tamam[video] && !prev) {
    aktif = old.aktif || null;   // tamamlanmış videoyu tekrar izlemek, kaldığı yeri değiştirmez
  }

  // Oturum kaydı (giriş/çıkış): her video açılışı bir oturumdur. İzlenen süre, oturumun gerçek süresini aşamaz.
  let oturum = Array.isArray(old.oturum) ? old.oturum : [];
  const os = body.oturum;
  if (os && typeof os === 'object' && /^[\p{L}\p{N}_.-]{1,40}$/u.test(String(os.id || ''))) {
    let ses = oturum.find(x => x.id === os.id);
    if (!ses) { ses = { id: os.id, v: video, bas: nowIso, son: nowIso, sn: 0 }; oturum = [...oturum, ses].slice(-VID_SESS_MAX); }
    const wall = (now - Date.parse(ses.bas)) / 1000 * VID_RATE + VID_SLACK_S;
    ses.sn = Math.round(Math.max(ses.sn || 0, Math.min(num(os.sn, 86400), wall)));
    ses.son = nowIso;
    if (body.cikis) ses.bit = nowIso;
  }

  const rec = {
    u: u.username, ekip: u.ekip || '', egitim, tamam, aktif,
    baslama: old.baslama || nowIso,
    bitis: vids.every(v => tamam[v.id]) ? (old.bitis || nowIso) : '',
    guncelleme: nowIso,
    nokta: old.nokta || {},
    etk: etkOf(old),
    oturum,
    ...(old.tekrar ? { tekrar: old.tekrar } : {}),
  };
  const saved = await env.DB.prepare(
    `INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, 0, ?4, ?5)
     ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at, updated_by = excluded.updated_by
     RETURNING data`
  ).bind(VIDEO_PROG, id, JSON.stringify(rec), now, u.eposta).first();
  if (tamamlandi) {
    await writeAudit(env, { u: u.username, islem: rec.bitis && !old.bitis ? 'Video eğitimi tamamlandı' : 'Video tamamlandı', coll: VIDEO_PROG, kayit: id,
      detay: str(`${course.ad}: ${vids[idx].baslik}`, 160) });
  }
  return json({ ok: true, id, data: parse(saved.data) });
}

/* ---------------- etkileşimli eğitim (HTML) ---------------- */
// Etkileşimli bölüm ({ id, baslik, dosya, sure }), portalın kendi /egitimler/ yolundaki tek bir HTML dosyasıdır.
// Videolarla aynı bölüm listesinde yer alır; ilerleme (videoilerleme), sınav, izleme raporu ve sıfırlama ortaktır.
// Dosya portalda sandbox="allow-scripts" çerçevede (allow-same-origin yok) açılır ve ilerlemesini postMessage ile
// portala bildirir; portal bunu /api/etkilesim ile buraya iletir. Kullanıcı oturumdan, saatler sunucudan alınır.
// Kurallar: bir oturumda "basladi" ile "tamamlandi" arası 60 saniyeden kısaysa tamamlandı sayılmaz; tamamlanmış kayıt
// sonraki açılışlarda geri düşmez (yüzde 100, bitiş ve deneme ilk tamamlamadaki gibi kalır).
const SURE_ARA = 30, SURE_PAY = 3;   // süreli bölüm: iki bildirim arası en fazla sayılan saniye; tamamlamada tanınan pay
const HTML_ITEM = 'etkilesim', HTML_MIN_S = 60;   // HTML_ITEM: tek dosyalık eski eğitimlerin bölüm kimliği
const HTML_EVENTS = new Set(['hazir', 'basladi', 'ilerleme', 'tamamlandi', 'cikis']);
// Yalnızca portalın kendi /egitimler/ yolu; dış adres, sorgu, "..", çift eğik çizgi ve boşluk kabul edilmez
const HTML_PATH_RE = /^\/egitimler\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.html$/;
// Formdan yüklenen dosyalar R2 deposundadır ve yalnızca oturum açmış kullanıcılara /api/dosya/<anahtar> ile sunulur
const FILE_KEY_RE = /^[0-9a-f-]{36}\.(mp4|html)$/, FILE_PATH = '/api/dosya/';
const validFilePath = (p, ext) => p.startsWith(FILE_PATH) && FILE_KEY_RE.test(p.slice(FILE_PATH.length)) && p.endsWith('.' + ext);
const validHtmlPath = p => (HTML_PATH_RE.test(p) && !p.includes('..')) || validFilePath(p, 'html');

async function postInteractive(env, u, body) {
  const egitim = str(body && body.egitim, 120), olay = str(body && body.olay, 20), sid = str(body && body.oturum, 40);
  if (!/^[\p{L}\p{N}_.:@-]{1,80}$/u.test(egitim) || !HTML_EVENTS.has(olay) || !/^[\p{L}\p{N}_.-]{1,40}$/u.test(sid)) throw new HttpError(400, 'Geçersiz istek.');
  const course = await openCourse(env, u, egitim);
  // bolum göndermeyen (güncelleme öncesi açılmış) sayfalar tek dosyalık eğitimler içindir
  const vids = itemsOf(course), bolum = str(body.bolum, 60) || HTML_ITEM;
  const idx = vids.findIndex(v => v.id === bolum), item = vids[idx];
  if (!item) throw new HttpError(404, 'Bölüm bulunamadı.');
  if (!isHtmlItem(item)) throw new HttpError(400, 'Bu bölüm etkileşimli değil.');

  const id = `${egitim}:${u.username}`;
  const old = (await docGet(env, VIDEO_PROG, id)) || {};
  const tamam = old.tamam && typeof old.tamam === 'object' ? { ...old.tamam } : {};
  if (vids.slice(0, idx).some(v => !tamam[v.id])) throw new HttpError(409, 'Önce önceki bölümleri tamamlayın.');
  const wasDone = !!tamam[item.id];
  const etk = etkOf(old), eo = etk[item.id] || {};
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const int = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(x) || 0)));

  // Oturum (giriş-çıkış): her çerçeve açılışı bir oturumdur; giriş ilk mesajın, başlama "basladi"nın sunucu saatidir
  let oturum = Array.isArray(old.oturum) ? old.oturum.map(x => ({ ...x })) : [];
  let ses = oturum.find(x => x.id === sid);
  if (!ses) { ses = { id: sid, v: item.id, bas: nowIso, son: nowIso, sn: 0 }; oturum = [...oturum, ses].slice(-VID_SESS_MAX); }
  if (olay === 'basladi' && !ses.basladi) ses.basladi = nowIso;
  ses.son = nowIso;
  if (ses.basladi) ses.sn = Math.max(0, Math.round((now - Date.parse(ses.basladi)) / 1000));
  if (olay === 'cikis') ses.bit = nowIso;

  let yuzde = wasDone ? 100 : int(eo.yuzde, 0, 99);
  // Süreli bölümde geçen süreyi sunucu sayar; sekme gizliyken bildirim gelmez ve ara en fazla SURE_ARA sayılır
  const sureli = item.sureli === true;
  let sn = Number(eo.sn) || 0;
  if (sureli && !wasDone) {
    if (ses.basladi && eo.son && olay !== 'hazir' && olay !== 'basladi') sn += Math.max(0, Math.min(SURE_ARA, (now - Date.parse(eo.son)) / 1000));
    sn = Math.round(sn * 10) / 10;
    yuzde = int(sn / item.sure * 100, 0, 99);
  }
  let adim = eo.adim, toplam = eo.toplam, deneme = eo.deneme, uyari = '', tamamlandi = false;
  if (!wasDone && !sureli && olay === 'ilerleme') {
    yuzde = Math.max(yuzde, int(body.yuzde, 0, 99));   // 100 yalnızca sunucunun kabul ettiği tamamlamayla
    if (body.adim != null) adim = int(body.adim, 0, 1000);
    if (body.toplam != null) toplam = int(body.toplam, 0, 1000);
  }
  if (!wasDone && olay === 'tamamlandi') {
    const gecen = ses.basladi ? (now - Date.parse(ses.basladi)) / 1000 : 0;
    if (!ses.basladi) uyari = 'Eğitimin başladığı kaydedilmediği için tamamlandı sayılmadı. Eğitimi baştan başlatın.';
    else if (sureli && sn < item.sure - SURE_PAY) uyari = `Bölümü bitirmek için ${Math.ceil(item.sure - sn)} saniye daha eğitimde kalmanız gerekiyor.`;
    else if (!sureli && gecen < HTML_MIN_S) uyari = `Eğitim ${HTML_MIN_S} saniyeden kısa sürede bittiği için tamamlandı sayılmadı. Eğitimi baştan, adımları okuyarak tamamlayın.`;
    else {
      tamam[item.id] = nowIso; yuzde = 100; tamamlandi = true;
      deneme = body.deneme == null ? undefined : int(body.deneme, 1, 99);
      if (toplam) adim = toplam;
    }
  }

  etk[item.id] = { yuzde, ...(sureli ? { sn, son: nowIso } : {}), ...(adim != null ? { adim } : {}), ...(toplam != null ? { toplam } : {}), ...(deneme != null ? { deneme } : {}) };
  const rec = {
    u: u.username, ekip: u.ekip || '', egitim, tamam,
    aktif: tamamlandi ? nextActive(vids[idx + 1], now) : (old.aktif || null),
    baslama: old.baslama || (ses.basladi ? ses.basladi : ''),
    bitis: vids.every(v => tamam[v.id]) ? (old.bitis || nowIso) : '',
    etk,
    guncelleme: nowIso,
    nokta: old.nokta || {},
    oturum,
    ...(old.tekrar ? { tekrar: old.tekrar } : {}),
  };
  await docUpsert(env, VIDEO_PROG, id, rec, u.eposta).run();
  if (tamamlandi) await writeAudit(env, { u: u.username, islem: 'Etkileşimli bölüm tamamlandı', coll: VIDEO_PROG, kayit: id, detay: str(`${course.ad}: ${item.baslik}${deneme ? ', ' + deneme + '. denemede' : ''}`, 160) });
  else if (uyari) await writeAudit(env, { u: u.username, islem: 'Tamamlama reddedildi', coll: VIDEO_PROG, kayit: id, detay: str(`${course.ad}: ${ses.basladi ? Math.floor((now - Date.parse(ses.basladi)) / 1000) + ' sn' : 'başlama kaydı yok'}`, 160) });
  return json({ ok: true, id, data: rec, tamamlandi, ...(uyari ? { uyari } : {}) });
}

/* ---------------- eğitim dosyaları (R2) ---------------- */
// Yükleme yalnızca İSG'ye açıktır. Dosya belleğe alınmadan depoya akıtılır; ardından ilk baytlarına bakılır, türü uymayan silinir.
const FILE_MAX = 95e6;   // Cloudflare istek sınırı 100 MB
const FILE_TYPES = { mp4: 'video/mp4', html: 'text/html; charset=utf-8' };
// Yüklenen HTML'de "sandbox" zorunludur: dosya adresi doğrudan açılsa bile portalın oturumuna ve API'sine erişemez
const FILE_HTML_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob: data:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
async function putFile(req, env, u, url) {
  if (u.rol !== 'isg') deny('Eğitim dosyasını yalnızca İSG departmanı yükleyebilir.');
  if (!env.EGITIM) throw new HttpError(503, 'Dosya deposu (R2) bağlı değil.');
  const ad = str(url.searchParams.get('ad'), 200).trim(), ext = (/\.(mp4|html)$/i.exec(ad) || [])[1]?.toLowerCase();
  if (!ext) throw new HttpError(400, 'Yalnızca .mp4 ve .html dosyaları yüklenebilir.');
  const boyut = Number(req.headers.get('Content-Length'));
  if (!boyut || !req.body) throw new HttpError(400, 'Dosya boş.');
  if (boyut > FILE_MAX) throw new HttpError(413, 'Dosya en fazla 95 MB olabilir.');
  const key = `${crypto.randomUUID()}.${ext}`;
  await env.EGITIM.put(key, req.body, { httpMetadata: { contentType: FILE_TYPES[ext] }, customMetadata: { ad: encodeURIComponent(ad), yukleyen: encodeURIComponent(u.username) } });
  const bas = await env.EGITIM.get(key, { range: { offset: 0, length: Math.min(boyut, 1024) } });
  const ilk = bas ? new TextDecoder().decode(await bas.arrayBuffer()) : '';
  if (ext === 'mp4' ? ilk.slice(4, 8) !== 'ftyp' : !/<!doctype html|<html[\s>]/i.test(ilk)) {
    await env.EGITIM.delete(key);
    throw new HttpError(400, ext === 'mp4' ? 'Dosya geçerli bir MP4 videosu değil.' : 'Dosya geçerli bir HTML eğitimi değil.');
  }
  await writeAudit(env, { u: u.username, islem: 'Eğitim dosyası yüklendi', coll: VIDEO_COURSE, kayit: key, detay: str(`${ad} (${(boyut / 1e6).toFixed(1)} MB)`, 160) });
  return json({ ok: true, yol: FILE_PATH + key, ad, boyut });
}
// Video oynatıcıları dosyayı parça parça ister (Range); ileri/geri sarma ve kaldığı yerden devam buna bağlıdır
async function getFile(req, env, key) {
  if (!env.EGITIM) throw new HttpError(503, 'Dosya deposu (R2) bağlı değil.');
  const head = FILE_KEY_RE.test(key) ? await env.EGITIM.head(key) : null;
  if (!head) throw new HttpError(404, 'Dosya bulunamadı.');
  const html = key.endsWith('.html'), size = head.size;
  const h = {
    'Content-Type': FILE_TYPES[html ? 'html' : 'mp4'], 'Accept-Ranges': 'bytes', ETag: head.httpEtag,
    'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': html ? FILE_HTML_CSP : "default-src 'none'; media-src 'self'; sandbox",
  };
  let status = 200, bas = 0, son = size - 1;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { bas = Number(m[1]); if (m[2]) son = Math.min(son, Number(m[2])); }
    else bas = Math.max(0, size - Number(m[2]));
    if (bas > son || bas >= size) return new Response(null, { status: 416, headers: { ...h, 'Content-Range': `bytes */${size}` } });
    status = 206; h['Content-Range'] = `bytes ${bas}-${son}/${size}`;
  }
  h['Content-Length'] = String(son - bas + 1);
  if (req.method === 'HEAD') return new Response(null, { status, headers: h });
  const obj = await env.EGITIM.get(key, { range: { offset: bas, length: son - bas + 1 } });
  if (!obj) throw new HttpError(404, 'Dosya bulunamadı.');
  return new Response(obj.body, { status, headers: h });
}

/* ---------------- videoda etkileşim noktaları (aralıklı soru / bilgi pencereleri) ---------------- */
// nokta: videodaki noktalar (zaman, tür, metin, seçenekler); herkese dağıtılır, doğru cevap içermez.
// noktatanim: aynı noktalar + doğru cevaplar; DOC_COLLS dışındadır, yalnızca İSG'ye /api/nokta/<eğitim>/tanim ile verilir.
// Çalışanın cevapları videoilerleme.nokta içinde tutulur ({ <nokta>: { ts, yanlis } }; ts yoksa henüz doğru cevaplanmamıştır).
// Kural: bir videodaki cevaplanmamış ilk noktanın zamanı, izlenen konumun üst sınırıdır; tüm noktalar tamamlanmadan video bitirilemez.
// Soruda yanlış cevap sınırsız tekrar denenebilir; yanlış sayısı kayda geçer.
const POINT_META = 'nokta', POINT_KEY = 'noktatanim';
const pointsOf = (meta, video) => (meta && meta.videolar && Array.isArray(meta.videolar[video]) ? meta.videolar[video] : []).slice().sort((a, b) => a.t - b.t);
const pointDone = (rec, id) => !!(rec && rec.nokta && rec.nokta[id] && rec.nokta[id].ts);

function cleanPoints(course, body) {
  const vids = Array.isArray(course.videolar) ? course.videolar : [];
  const src = body && body.videolar && typeof body.videolar === 'object' && !Array.isArray(body.videolar) ? body.videolar : {};
  const meta = {}, key = {};
  for (const [vid, list] of Object.entries(src)) {
    const v = vids.find(x => x.id === vid);
    if (!v || isHtmlItem(v)) throw new HttpError(400, 'Etkileşim noktası yalnızca video bölümlerine eklenir.');
    if (!Array.isArray(list) || !list.length) continue;
    if (list.length > VID_POINTS_MAX) throw new HttpError(400, `${v.baslik}: en fazla ${VID_POINTS_MAX} nokta girilebilir.`);
    const seen = new Set(), times = new Set();
    const pts = list.map((p, i) => {
      const where = `${v.baslik}, ${i + 1}. nokta`;
      let id = str(p && p.id, 60);
      if (!VID_ID_RE.test(id) || seen.has(id)) id = 'n' + crypto.randomUUID().slice(0, 8);
      seen.add(id);
      const t = Math.round(Number(p && p.t)), max = v.sure ? v.sure - 3 : 86400;
      if (!Number.isFinite(t) || t < 1 || t > max) throw new HttpError(400, `${where}: zaman 0:01 ile videonun bitişinden 3 sn öncesi arasında olmalı.`);
      if (times.has(t)) throw new HttpError(400, `${where}: aynı saniyede iki nokta olamaz.`);
      times.add(t);
      const tip = p && p.tip;
      if (tip !== 'bilgi' && tip !== 'soru') throw new HttpError(400, `${where}: tür "bilgi" ya da "soru" olmalı.`);
      const metin = str(p.metin, 1000).trim();
      if (!metin) throw new HttpError(400, `${where}: metin gerekli.`);
      const base = { id, t, tip, baslik: str(p.baslik, 120).trim(), metin };
      if (tip === 'bilgi') return { pub: base, sec: base };
      const secenekler = (Array.isArray(p.secenekler) ? p.secenekler : []).map(x => str(x, 500).trim());
      if (secenekler.length < 2 || secenekler.length > 6 || secenekler.some(x => !x)) throw new HttpError(400, `${where}: 2 ile 6 arasında, boş olmayan seçenek gerekli.`);
      if (!Number.isInteger(p.dogru) || p.dogru < 0 || p.dogru >= secenekler.length) throw new HttpError(400, `${where}: doğru cevabı işaretleyin.`);
      return { pub: { ...base, secenekler }, sec: { ...base, secenekler, dogru: p.dogru } };
    }).sort((a, b) => a.pub.t - b.pub.t);
    meta[vid] = pts.map(x => x.pub);
    key[vid] = pts.map(x => x.sec);
  }
  return { meta, key };
}

async function putPoints(env, u, egitim, body) {
  if (u.rol !== 'isg') deny('Etkileşim noktalarını yalnızca İSG departmanı düzenleyebilir.');
  const course = await docGet(env, VIDEO_COURSE, egitim);
  if (!course) throw new HttpError(404, 'Eğitim bulunamadı.');
  const { meta, key } = cleanPoints(course, body), ts = new Date().toISOString();
  await env.DB.batch([
    docUpsert(env, POINT_KEY, egitim, { egitim, videolar: key, guncelleme: ts, guncelleyen: u.username }, u.eposta),
    docUpsert(env, POINT_META, egitim, { egitim, videolar: meta, guncelleme: ts, guncelleyen: u.username }, u.eposta),
  ]);
  const n = Object.values(meta).reduce((a, l) => a + l.length, 0);
  await writeAudit(env, { u: u.username, islem: 'Etkileşim noktaları güncellendi', coll: POINT_META, kayit: egitim, detay: str(`${course.ad}: ${n} nokta`, 160) });
  return json({ ok: true, nokta: n });
}
async function getPointsDef(env, u, egitim) {
  if (u.rol !== 'isg') deny('Cevap anahtarını yalnızca İSG departmanı görebilir.');
  const key = await docGet(env, POINT_KEY, egitim);
  return json({ ok: true, videolar: key && key.videolar ? key.videolar : {} });
}

// Çalışan bir noktayı cevaplar (bilgi için onaylar). Soruda yanlış cevap kaydedilir ve tekrar denenebilir.
async function postPoint(env, u, body) {
  const egitim = str(body && body.egitim, 120), video = str(body && body.video, 60), nokta = str(body && body.nokta, 60);
  if (!/^[\p{L}\p{N}_.:@-]{1,80}$/u.test(egitim) || !VID_ID_RE.test(video) || !VID_ID_RE.test(nokta)) throw new HttpError(400, 'Geçersiz istek.');
  const course = await openCourse(env, u, egitim), key = await docGet(env, POINT_KEY, egitim);
  const vids = Array.isArray(course.videolar) ? course.videolar : [];
  const idx = vids.findIndex(v => v.id === video);
  if (idx < 0) throw new HttpError(404, 'Video bulunamadı.');
  const p = key && key.videolar && Array.isArray(key.videolar[video]) ? key.videolar[video].find(x => x.id === nokta) : null;
  if (!p) throw new HttpError(404, 'Bu nokta tanımlı değil.');
  const id = `${egitim}:${u.username}`;
  const old = (await docGet(env, VIDEO_PROG, id)) || {};
  const tamam = old.tamam && typeof old.tamam === 'object' ? old.tamam : {};
  if (vids.slice(0, idx).some(v => !tamam[v.id])) throw new HttpError(409, 'Önce önceki bölümleri tamamlayın.');
  if (pointDone(old, nokta)) return json({ ok: true, id, dogru: true, data: old });
  const nk = { ...(old.nokta || {}) }, cur = nk[nokta] || {}, ts = new Date().toISOString();
  const dogru = p.tip === 'bilgi' || (Number.isInteger(body.cevap) && body.cevap === p.dogru);
  nk[nokta] = dogru ? { ts, yanlis: cur.yanlis || 0 } : { yanlis: (cur.yanlis || 0) + 1 };
  const rec = { ...old, u: u.username, ekip: u.ekip || '', egitim, tamam, aktif: old.aktif || null, baslama: old.baslama || ts, bitis: old.bitis || '', nokta: nk, guncelleme: ts };
  await docUpsert(env, VIDEO_PROG, id, rec, u.eposta).run();
  return json({ ok: true, id, dogru, data: rec });
}

/* ---------------- video eğitimi sınavı ---------------- */
// sinav: sınav özeti (soru sayısı, geçme notu, hak); herkese dağıtılır, cevap anahtarı içermez.
// sinavtanim: sorular ve doğru cevaplar; DOC_COLLS dışındadır, /api/data ile hiç dağıtılmaz, yalnızca İSG'ye /api/sinav/<eğitim>/tanim ile verilir.
// sinavdenemeleri: kullanıcı başına sınav geçmişi (id "<eğitim>:<kullanıcı>"); yalnızca /api/sinav uçlarıyla yazılır.
// Kurallar: 100 üzerinden 60 ile geçilir; ilk sınav + en fazla 2 ek hak (toplam 3 deneme). Üçünde de kalan kullanıcının
// video ilerlemesi sıfırlanır ve eğitim baştan tekrarlanır (tur +1); eski denemeler kayıtta kalır.
// Puan ve geçme kararı tamsayı oranıyla verilir (yuvarlama nedeniyle geçti/kaldı değişmez).
const EXAM_META = 'sinav', EXAM_KEY = 'sinavtanim', EXAM_ATT = 'sinavdenemeleri';
const EXAM_PASS = 60, EXAM_TRIES = 3;
const examKey = (egitim, user) => `${egitim}:${user}`;
// Eğitimin yayın durumu sınava bağlıdır: sınav eklenince yayına girer, silinince taslağa döner.
// updated_at da değişir; böylece açık sayfalar eğitimi bir sonraki yenilemede alır ya da kaldırır.
const setDraft = (env, egitim, taslak, by) => env.DB.prepare(
  "UPDATE docs SET data = json_set(data, '$.taslak', json(?1)), updated_at = ?2, updated_by = ?3 WHERE coll = ?4 AND id = ?5 AND deleted = 0"
).bind(taslak ? 'true' : 'false', Date.now(), by, VIDEO_COURSE, egitim);

async function docGet(env, coll, id) {
  const r = await env.DB.prepare('SELECT data FROM docs WHERE coll = ?1 AND id = ?2 AND deleted = 0').bind(coll, id).first();
  return r ? parse(r.data) : null;
}
function docUpsert(env, coll, id, rec, by) {
  return env.DB.prepare(
    `INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, 0, ?4, ?5)
     ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  ).bind(coll, id, JSON.stringify(rec), Date.now(), by);
}
function shuffled(list) {
  const a = [...list], r = new Uint32Array(a.length);
  crypto.getRandomValues(r);
  for (let i = a.length - 1; i > 0; i--) { const j = r[i] % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function cleanExam(body) {
  const list = Array.isArray(body && body.sorular) ? body.sorular : [];
  if (!list.length) throw new HttpError(400, 'En az bir soru gerekli.');
  if (list.length > 100) throw new HttpError(400, 'En fazla 100 soru girilebilir.');
  const seen = new Set();
  return list.map((q, i) => {
    let id = str(q && q.id, 60);
    if (!VID_ID_RE.test(id) || seen.has(id)) id = 's' + crypto.randomUUID().slice(0, 8);
    seen.add(id);
    const metin = str(q && q.metin, 1000).trim();
    const sec = (Array.isArray(q && q.secenekler) ? q.secenekler : []).map(x => str(x, 500).trim());
    if (!metin) throw new HttpError(400, `${i + 1}. soru: soru metni gerekli.`);
    if (sec.length < 2 || sec.length > 6 || sec.some(x => !x)) throw new HttpError(400, `${i + 1}. soru: 2 ile 6 arasında, boş olmayan seçenek gerekli.`);
    const dogru = q && q.dogru;
    if (!Number.isInteger(dogru) || dogru < 0 || dogru >= sec.length) throw new HttpError(400, `${i + 1}. soru: doğru cevabı işaretleyin.`);
    return { id, metin, secenekler: sec, dogru };
  });
}

async function putExam(env, u, egitim, body) {
  if (u.rol !== 'isg') deny('Sınavı yalnızca İSG departmanı düzenleyebilir.');
  const course = await docGet(env, VIDEO_COURSE, egitim);
  if (!course) throw new HttpError(404, 'Eğitim bulunamadı.');
  if (!itemsOf(course).length) throw new HttpError(409, 'Önce eğitime en az bir bölüm ekleyin.');
  const sorular = cleanExam(body), ts = new Date().toISOString();
  await env.DB.batch([
    docUpsert(env, EXAM_KEY, egitim, { egitim, sorular, guncelleme: ts, guncelleyen: u.username }, u.eposta),
    docUpsert(env, EXAM_META, egitim, { egitim, soru: sorular.length, gecme: EXAM_PASS, hak: EXAM_TRIES, guncelleme: ts, guncelleyen: u.username }, u.eposta),
    setDraft(env, egitim, false, u.eposta),
  ]);
  if (course.taslak === true) await writeAudit(env, { u: u.username, islem: 'Eğitim yayınlandı', coll: VIDEO_COURSE, kayit: egitim, detay: str(course.ad, 160) });
  await writeAudit(env, { u: u.username, islem: 'Sınav güncellendi', coll: EXAM_META, kayit: egitim, detay: str(`${course.ad}: ${sorular.length} soru`, 160) });
  return json({ ok: true, soru: sorular.length });
}
async function getExamDef(env, u, egitim) {
  if (u.rol !== 'isg') deny('Cevap anahtarını yalnızca İSG departmanı görebilir.');
  const key = await docGet(env, EXAM_KEY, egitim);
  return json({ ok: true, sorular: key ? key.sorular : [] });
}
async function deleteExam(env, u, egitim) {
  if (u.rol !== 'isg') deny('Sınavı yalnızca İSG departmanı silebilir.');
  const r = await env.DB.prepare('UPDATE docs SET deleted = 1, updated_at = ?1, updated_by = ?2 WHERE coll IN (?3, ?4) AND id = ?5 AND deleted = 0')
    .bind(Date.now(), u.eposta, EXAM_META, EXAM_KEY, egitim).run();
  if (!r.meta.changes) throw new HttpError(404, 'Sınav bulunamadı.');
  await setDraft(env, egitim, true, u.eposta).run();
  await writeAudit(env, { u: u.username, islem: 'Sınav silindi', coll: EXAM_META, kayit: egitim, detay: str(egitim, 160) });
  return json({ ok: true });
}

async function startExam(env, u, egitim) {
  const course = await openCourse(env, u, egitim);
  const key = await docGet(env, EXAM_KEY, egitim);
  if (!key) throw new HttpError(404, 'Bu eğitim için sınav tanımlı değil.');
  const id = examKey(egitim, u.username);
  const prog = await docGet(env, VIDEO_PROG, id);
  const vids = Array.isArray(course.videolar) ? course.videolar : [];
  if (!vids.length || vids.some(v => !(prog && prog.tamam && prog.tamam[v.id]))) throw new HttpError(409, 'Sınava girmek için önce eğitimdeki tüm bölümleri tamamlayın.');
  const rec = (await docGet(env, EXAM_ATT, id)) || { u: u.username, egitim, tur: 1, denemeler: [], aktif: null, durum: 'bekliyor', sertifika: null };
  if (rec.durum === 'gecti') throw new HttpError(409, 'Bu sınavı zaten geçtiniz.');
  rec.ekip = u.ekip || '';
  if (!rec.aktif) {
    const used = rec.denemeler.filter(d => d.tur === rec.tur).length;
    if (used >= EXAM_TRIES) throw new HttpError(409, 'Sınav hakkınız doldu.');
    rec.aktif = { tur: rec.tur, no: used + 1, baslama: new Date().toISOString(), sira: shuffled(key.sorular.map(q => q.id)) };
    await docUpsert(env, EXAM_ATT, id, rec, u.eposta).run();
    await writeAudit(env, { u: u.username, islem: 'Sınav başladı', coll: EXAM_ATT, kayit: id, detay: str(`${course.ad}: ${rec.aktif.no}. deneme`, 160) });
  }
  const byId = new Map(key.sorular.map(q => [q.id, q]));
  const sorular = rec.aktif.sira.map(s => byId.get(s)).filter(Boolean).map(q => ({ id: q.id, metin: q.metin, secenekler: q.secenekler }));
  return json({ ok: true, id, deneme: rec.aktif.no, hak: EXAM_TRIES, gecme: EXAM_PASS, sorular, data: rec });
}

async function submitExam(env, u, egitim, body) {
  const id = examKey(egitim, u.username);
  const rec = await docGet(env, EXAM_ATT, id);
  if (!rec || !rec.aktif) throw new HttpError(409, 'Açık bir sınavınız yok. Sınavı yeniden başlatın.');
  const course = await docGet(env, VIDEO_COURSE, egitim), key = await docGet(env, EXAM_KEY, egitim);
  if (!course || !key) throw new HttpError(404, 'Sınav bulunamadı.');
  const cev = body && body.cevaplar && typeof body.cevaplar === 'object' ? body.cevaplar : {};
  const byId = new Map(key.sorular.map(q => [q.id, q]));
  const qs = rec.aktif.sira.map(s => byId.get(s)).filter(Boolean);
  if (!qs.length) throw new HttpError(409, 'Sınav soruları bulunamadı.');
  const dogru = qs.filter(q => Number.isInteger(cev[q.id]) && cev[q.id] === q.dogru).length, toplam = qs.length;
  const puan = Math.round(dogru * 1000 / toplam) / 10, gecti = dogru * 100 >= EXAM_PASS * toplam;
  const ts = new Date().toISOString();
  const deneme = { tur: rec.aktif.tur, no: rec.aktif.no, baslama: rec.aktif.baslama, bitis: ts, dogru, toplam, puan, gecti };
  rec.denemeler = [...rec.denemeler, deneme];
  rec.aktif = null;
  rec.ekip = u.ekip || '';
  const kullanilan = rec.denemeler.filter(d => d.tur === deneme.tur).length;
  const tekrar = !gecti && kullanilan >= EXAM_TRIES;
  rec.durum = gecti ? 'gecti' : tekrar ? 'tekrar' : 'bekliyor';
  if (tekrar) rec.tur = deneme.tur + 1;

  let saved = rec, ilerleme = null;
  if (gecti) {
    // Konu, hazırlayan ve sürüm belgeye o günkü haliyle yazılır (eğitim sonradan güncellense de belge değişmez)
    rec.sertifika = { no: '', tarih: ts, puan, tur: deneme.tur, deneme: deneme.no, ...pick(course, ['konu', 'hazirlayan', 'surum']) };
    const pre = `SRT-${trDate().slice(0, 4)}-`;
    // Sertifika numarası tek komutta üretilir (eşzamanlı iki geçişte aynı numara çıkmasın)
    const row = await env.DB.prepare(
      `INSERT INTO docs (coll, id, data, deleted, updated_at, updated_by)
       VALUES (?1, ?2, json_set(?3, '$.sertifika.no', ?4 || printf('%04d', 1 + COALESCE((
         SELECT MAX(CAST(substr(json_extract(data, '$.sertifika.no'), ?5) AS INTEGER)) FROM docs
         WHERE coll = ?1 AND json_extract(data, '$.sertifika.no') LIKE ?4 || '%'), 0))), 0, ?6, ?7)
       ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at, updated_by = excluded.updated_by
       RETURNING data`
    ).bind(EXAM_ATT, id, JSON.stringify(rec), pre, pre.length + 1, Date.now(), u.eposta).first();
    saved = parse(row.data);
  } else if (tekrar) {
    // Eğitim tekrarı: deneme kaydı ve video ilerlemesinin sıfırlanması birlikte yazılır
    const old = (await docGet(env, VIDEO_PROG, id)) || {};
    ilerleme = { u: u.username, ekip: u.ekip || '', egitim, tamam: {}, aktif: null, baslama: '', bitis: '', guncelleme: ts, tekrar: (old.tekrar || 0) + 1, nokta: {}, oturum: old.oturum || [] };
    await env.DB.batch([docUpsert(env, EXAM_ATT, id, rec, u.eposta), docUpsert(env, VIDEO_PROG, id, ilerleme, u.eposta)]);
  } else {
    await docUpsert(env, EXAM_ATT, id, rec, u.eposta).run();
  }
  await writeAudit(env, { u: u.username, islem: gecti ? 'Sınav geçildi' : 'Sınavdan kalındı', coll: EXAM_ATT, kayit: id,
    detay: str(`${course.ad}: ${puan} puan, ${deneme.no}. deneme${gecti ? ', ' + saved.sertifika.no : ''}`, 160) });
  if (tekrar) await writeAudit(env, { u: u.username, islem: 'Eğitim tekrarı', coll: VIDEO_PROG, kayit: id, detay: str(`${course.ad}: ${EXAM_TRIES} hakta da kalındı`, 160) });
  return json({ ok: true, id, sonuc: { ...deneme, kalanHak: tekrar || gecti ? 0 : EXAM_TRIES - kullanilan, tekrar, sertifika: gecti ? saved.sertifika.no : '' }, data: saved, ...(ilerleme ? { ilerleme } : {}) });
}

async function postLog(env, u, kind, body) {
  const e = (body && body.entry) || {};
  const ts = new Date().toISOString();
  if (kind === 'audit') {
    // Kayıt işlemlerinin geçmişini sunucu kendisi yazar; istemciden gelen kopyası atlanır.
    if (DOC_COLLS.has(e.coll)) return json({ ok: true, skipped: true });
    await writeAudit(env, { ts, u: u.username, islem: str(e.islem, 60), coll: str(e.coll, 40), kayit: str(e.kayit, 120), detay: str(e.detay, 160) });
    return json({ ok: true });
  }
  // E-posta kuyruğu: yalnızca portalda tanımlı adreslere
  const { mails } = await userIndex(env);
  const alici = [...new Set(String(e.alici || '').split(',').map(s => s.trim().toLowerCase()).filter(a => mails.has(a)))];
  if (!alici.length) return json({ ok: true, skipped: true });
  // İsteğe bağlı kayıt bağlantısı: gönderimde e-posta içeriği bu kayıttan sunucuda üretilir.
  // Yalnızca gönderenin görebildiği kayıt bağlanır; aksi halde içerik e-postayla sızabilirdi.
  let ref = {};
  if (MAIL_COLLS.has(e.coll) && /^[\p{L}\p{N}_.:@-]{1,120}$/u.test(String(e.kayit || ''))) {
    const d = await env.DB.prepare('SELECT data FROM docs WHERE coll = ?1 AND id = ?2 AND deleted = 0').bind(e.coll, e.kayit).first();
    const doc = d && parse(d.data);
    if (doc && canSee(u, e.coll, doc, (await userIndex(env)).ekipOf)) ref = { coll: e.coll, kayit: e.kayit, ...(MAIL_OLAY[e.olay] ? { olay: e.olay } : {}) };
  }
  await queueMail(env, { ts, alici: alici.join(', '), konu: str(e.konu, 300), gonderen: u.username, ...ref });
  return json({ ok: true });
}

function queueMail(env, entry) {
  const ts = entry.ts || new Date().toISOString();
  return env.DB.prepare('INSERT INTO logs (kind, ts, gun, data) VALUES (?1, ?2, ?3, ?4)').bind('eposta', ts, trDate(),
    JSON.stringify({ ...entry, ts, durum: 'Kuyruğa alındı' })).run();
}

/* ---------------- e-posta gönderimi (Microsoft Graph) ---------------- */
// Zamanlanmış görev kuyruktaki e-postaları MAIL_FROM kutusundan gönderir.
// Gerekli secret'lar: GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, MAIL_FROM
// Graph hazır değilse geçici yol: RESEND_API_KEY (+ isteğe bağlı RESEND_FROM). Kişisel/sağlık verisi
// üçüncü taraf servisten geçmesin diye Resend e-postaları yalnızca konu ve portal bağlantısı içerir.
const REMINDER_CRON = '0 6 * * MON-FRI'; // hafta içi 09:00 (TR); Cloudflare'de 1 = pazar, bu yüzden gün adı
const MAIL_BATCH = 20, MAIL_MAX_TRY = 3, MAIL_MAX_AGE_MS = 2 * 864e5, REMINDER_DAYS = 3;
const graphReady = env => !!(env.GRAPH_TENANT_ID && env.GRAPH_CLIENT_ID && env.GRAPH_CLIENT_SECRET && env.MAIL_FROM);
const mailReady = env => graphReady(env) || !!env.RESEND_API_KEY;
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const trD = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.split('-').reverse().join('.') : (d || '—');
const MAIL_COLLS = new Set(['bildirimler', 'dof']);
const MAIL_TUR = { ramak: 'Ramak kala', tehlike: 'Tehlikeli durum', kaza: 'İş kazası' };
// İstemcinin seçebileceği e-posta olayları ve giriş cümleleri ({tur}: olay tipi)
const MAIL_OLAY = {
  'bildirim-yeni': 'Sorumluluk alanınızda yeni bir {tur} bildirimi yapıldı.',
  'bildirim-durum': 'Yaptığınız bildirimin durumu güncellendi.',
  'dof-yeni': 'Sorumluluğunuzda yeni bir düzeltici/önleyici faaliyet (DÖF) açıldı.',
  'dof-atama': 'Aşağıdaki DÖF size atandı.',
  'dof-dogrulama': 'Aşağıdaki DÖF tamamlandı olarak bildirildi ve İSG etkinlik doğrulamasını bekliyor.',
};

async function graphToken(env) {
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.GRAPH_TENANT_ID)}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: env.GRAPH_CLIENT_ID, client_secret: env.GRAPH_CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Graph erişim anahtarı alınamadı: ' + (j.error_description || j.error || r.status));
  return j.access_token;
}

// Olay ve DÖF e-postaları: giriş cümlesi + "Detaylar" tablosu + açıklama + kaydı açan bağlantı
function mailHtml(env, e, doc, nameOf, brief) {
  const url = String(env.PORTAL_URL || '').replace(/\/+$/, '');
  const row = (k, v) => v === undefined || v === null || v === '' ? '' :
    `<tr><td style="padding:6px 16px 6px 0;color:#6E6F72;vertical-align:top;white-space:nowrap">${escHtml(k)}</td><td style="padding:6px 0;vertical-align:top">${escHtml(v)}</td></tr>`;
  const block = (k, v) => v ? `<p style="margin:18px 0 4px;font-weight:600">${escHtml(k)}</p><p style="margin:0;white-space:pre-wrap">${escHtml(v)}</p>` : '';
  const ekler = d => Array.isArray(d.ekler) && d.ekler.length ? `${d.ekler.length} dosya (portalda görüntülenebilir)` : '';
  let intro = '', rows = '', text = '', page = '', btn = "İSG Portalı'nda aç";
  if (e.coll === 'bildirimler' && doc) {
    const tur = MAIL_TUR[doc.tur] || 'Olay';
    intro = (MAIL_OLAY[e.olay] || 'Bir olay bildirimi hakkında bilgilendirme:').replace('{tur}', tur.toLocaleLowerCase('tr-TR'));
    rows = row('Bildirim no', doc.no) + row('Olay tipi', tur) + row('Başlık', doc.baslik)
      + (doc.tur === 'kaza'
        ? row('Kaza türü', doc.kazaTuru) + row('Etkilenen kişi', doc.etkilenen) + row('Yaralı / kayıp iş günü', `${doc.yaraliSayisi ?? 0} / ${doc.kayipGun ?? 0}`) + row('Yaralanan bölge', doc.yaraBolge) + row('Tanıklar', doc.tanik)
        : row('Olası sonucun önemi', doc.siddet))
      + row('Tarih / saat', trD(doc.tarih) + (doc.saat ? ' – ' + doc.saat : '')) + row('Saha', doc.saha) + row('Konum', doc.konum)
      + row('Bildiren', doc.anonim ? 'Anonim' : nameOf(doc.bildiren)) + row('Ekip', doc.ekip) + row('Durum', doc.durum) + row('Ekler', ekler(doc));
    text = block('Rapor detayı', doc.aciklama) + block('Anlık alınan önlem', doc.anlikOnlem) + block('Önleme önerisi', doc.oneri);
    page = '#/' + (doc.tur === 'kaza' ? 'kaza' : 'ramak') + '/' + encodeURIComponent(e.kayit);
    btn = 'İlgili bildirimi görüntüle';
  } else if (e.coll === 'dof' && doc) {
    const gecikti = doc.termin && doc.durum !== 'Kapandı' && doc.termin < trDate();
    intro = MAIL_OLAY[e.olay] || 'Bir DÖF hakkında bilgilendirme:';
    rows = row('DÖF no', doc.no) + row('Başlık', doc.baslik) + row('Tip', doc.tip) + row('Kaynak', doc.kaynak)
      + row('Sorumlu', nameOf(doc.sorumlu)) + row('Saha', doc.saha) + row('Açılış', trD(doc.acilis))
      + row('Termin', trD(doc.termin) + (gecikti ? ' (termin geçti)' : '')) + row('Durum', doc.durum)
      + row('İlerleme', doc.ilerleme === undefined ? '' : '%' + doc.ilerleme) + row('Ekler', ekler(doc));
    text = block('Kök neden', doc.kokNeden) + block('Planlanan faaliyet', doc.faaliyet)
      + (e.olay === 'dof-dogrulama' ? block('Yapılanlar (son güncelleme)', doc.guncellemeNotu) : '');
    page = '#/dof/' + encodeURIComponent(e.kayit);
    btn = "İlgili DÖF'ü görüntüle";
  } else if (Array.isArray(e.ozet)) {
    intro = 'Sorumluluğunuzdaki aşağıdaki DÖF\'lerin termini geçti ya da yaklaşıyor:';
    rows = `<tr><th align="left" style="padding:6px 16px 6px 0">DÖF</th><th align="left" style="padding:6px 16px 6px 0">Başlık</th><th align="left" style="padding:6px 0">Termin</th></tr>${
      e.ozet.map(d => `<tr><td style="padding:6px 16px 6px 0;white-space:nowrap">${escHtml(d.no)}</td><td style="padding:6px 16px 6px 0">${escHtml(d.baslik)}</td><td style="padding:6px 0;white-space:nowrap${d.gecikti ? ';color:#C23B00;font-weight:600' : ''}">${trD(d.termin)}${d.gecikti ? ' (termin geçti)' : ''}</td></tr>`).join('')}`;
    page = '#/dof';
    btn = 'DÖF Takibi\'ni aç';
  }
  if (brief) { intro = "Ayrıntılar için kaydı İSG Portalı'nda görüntüleyin."; rows = ''; text = ''; }
  const link = url ? `<p style="margin:24px 0 0"><a href="${escHtml(url + '/' + page)}" style="display:inline-block;background:#002F87;color:#fff;text-decoration:none;padding:10px 18px;border-radius:4px;font-weight:600">${escHtml(btn)}</a></p>` : '';
  const details = rows ? `<p style="margin:20px 0 6px;font-size:16px;font-weight:600;color:#002F87">Detaylar</p><table role="presentation" style="border-collapse:collapse;width:100%">${rows}</table>` : '';
  return `<div style="background:#F4F5F5;padding:24px 12px;font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#242628">
<table role="presentation" style="border-collapse:collapse;width:100%;max-width:640px;margin:0 auto;background:#fff;border:1px solid #E0E1E2">
<tr><td style="background:#002F87;color:#fff;padding:14px 24px;font-size:15px;font-weight:600">Galata Wind · İSG Portalı</td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 4px;font-size:17px;font-weight:600">${escHtml(e.konu)}</p>
${intro ? `<p style="margin:16px 0 0">Merhaba,</p><p style="margin:8px 0 0">${escHtml(intro)}</p>` : ''}${details}${text}${link}
</td></tr>
<tr><td style="padding:14px 24px;border-top:1px solid #E0E1E2;color:#6E6F72;font-size:12px">Bu e-posta Galata Wind İSG Portalı tarafından otomatik gönderilmiştir. Lütfen yanıtlamayın; işlemleri portal üzerinden yapın.</td></tr>
</table></div>`;
}

async function resendSend(env, e, doc, nameOf, rowId) {
  const to = String(e.alici || '').split(',').map(s => s.trim()).filter(Boolean);
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': 'isg-eposta-' + rowId },
    body: JSON.stringify({ from: env.RESEND_FROM || 'İSG Portalı <onboarding@resend.dev>', to, subject: e.konu, html: mailHtml(env, e, doc, nameOf, true) }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`Resend ${r.status}: ${j.message || ''}`); }
}

async function graphSend(env, token, e, doc, nameOf) {
  const to = String(e.alici || '').split(',').map(s => s.trim()).filter(Boolean);
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env.MAIL_FROM)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ saveToSentItems: false, message: { subject: e.konu,
      body: { contentType: 'HTML', content: mailHtml(env, e, doc, nameOf) },
      toRecipients: to.map(address => ({ emailAddress: { address } })) } }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`Graph ${r.status}: ${j.error?.message || ''}`); }
}

async function sendMailQueue(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, data FROM logs WHERE kind = 'eposta' AND json_extract(data, '$.durum') = 'Kuyruğa alındı' ORDER BY id LIMIT ?1"
  ).bind(MAIL_BATCH).all();
  if (!results.length) return;
  let token = null;
  const names = new Map((await env.DB.prepare(
    "SELECT json_extract(data, '$.username') AS un, json_extract(data, '$.ad') AS ad FROM docs WHERE coll = 'kullanicilar' AND deleted = 0"
  ).all()).results.map(r => [r.un, r.ad]));
  const nameOf = un => names.get(un) || un || '';
  for (const row of results) {
    const e = parse(row.data) || {};
    let upd;
    if (Date.now() - Date.parse(e.ts) > MAIL_MAX_AGE_MS) upd = { durum: 'Atlandı (süresi geçti)' };
    else try {
      const d = e.coll && e.kayit ? await env.DB.prepare('SELECT data FROM docs WHERE coll = ?1 AND id = ?2 AND deleted = 0').bind(e.coll, e.kayit).first() : null;
      if (graphReady(env)) { token = token || await graphToken(env); await graphSend(env, token, e, d && parse(d.data), nameOf); }
      else await resendSend(env, e, d && parse(d.data), nameOf, row.id);
      upd = { durum: 'Gönderildi', gonderim: new Date().toISOString() };
    } catch (err) {
      const deneme = (e.deneme || 0) + 1;
      upd = { deneme, hata: str(err && err.message, 300), ...(deneme >= MAIL_MAX_TRY ? { durum: 'Hata' } : {}) };
      console.error('E-posta gönderilemedi', row.id, upd.hata);
    }
    await env.DB.prepare('UPDATE logs SET data = ?2 WHERE id = ?1').bind(row.id, JSON.stringify({ ...e, ...upd })).run();
  }
}

// Termini geçen ya da REMINDER_DAYS gün içinde dolacak açık DÖF'ler için sorumluya günlük tek özet
async function queueDofReminders(env) {
  const today = trDate(), limit = trDate(Date.now() + REMINDER_DAYS * 864e5);
  const done = await env.DB.prepare(
    "SELECT 1 FROM logs WHERE kind = 'eposta' AND gun = ?1 AND json_extract(data, '$.tur') = 'dof-hatirlatma' LIMIT 1"
  ).bind(today).first();
  if (done) return;
  const { results } = await env.DB.prepare(
    "SELECT data FROM docs WHERE coll = 'dof' AND deleted = 0 AND json_extract(data, '$.durum') <> 'Kapandı' AND json_extract(data, '$.termin') <= ?1"
  ).bind(limit).all();
  const users = (await env.DB.prepare(
    "SELECT json_extract(data, '$.username') AS un, lower(json_extract(data, '$.eposta')) AS ep FROM docs WHERE coll = 'kullanicilar' AND deleted = 0"
  ).all()).results;
  const mailOf = new Map(users.map(r => [r.un, r.ep]));
  const bySor = new Map();
  for (const r of results) {
    const d = parse(r.data);
    if (!d || !d.termin || !mailOf.get(d.sorumlu)) continue;
    if (!bySor.has(d.sorumlu)) bySor.set(d.sorumlu, []);
    bySor.get(d.sorumlu).push({ no: d.no, baslik: d.baslik, termin: d.termin, gecikti: d.termin < today });
  }
  for (const [sor, list] of bySor) {
    list.sort((a, b) => a.termin.localeCompare(b.termin));
    const g = list.filter(x => x.gecikti).length, y = list.length - g;
    const konu = 'DÖF hatırlatma: ' + [g && `${g} DÖF'ün termini geçti`, y && `${y} DÖF'ün termini ${REMINDER_DAYS} gün içinde`].filter(Boolean).join(', ');
    await queueMail(env, { alici: mailOf.get(sor), konu, gonderen: 'sistem', tur: 'dof-hatirlatma', ozet: list });
  }
}

async function readBody(req) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_BODY_BYTES) throw new HttpError(413, 'Kayıt çok büyük. Ekleri küçültüp tekrar deneyin.');
  const t = await req.text();
  if (enc.encode(t).length > MAX_BODY_BYTES) throw new HttpError(413, 'Kayıt çok büyük. Ekleri küçültüp tekrar deneyin.');
  return t ? parse(t) : {};
}

async function handleApi(req, env, url) {
  if (!env.DB) return fail(503, 'Veritabanı bağlantısı (DB) tanımlı değil.');
  if (!isDev(env, url) && !isConfigured(env)) return fail(503, 'Sunucu yapılandırması eksik: TEAM_DOMAIN ve POLICY_AUD değişkenlerini girin.');
  if (req.method !== 'GET') {
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'Geçersiz istek kaynağı.');
  }
  const email = await identify(req, env, url);
  if (!email) return fail(401, 'Oturum doğrulanamadı. Sayfayı yenileyin.');
  const u = await loadUser(env, email);
  if (!u) return fail(403, 'Hesabınız portal kullanıcı listesinde yok. Erişim için İSG departmanına başvurun.', { email });

  const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', ...]
  // Güvenlik rolü yalnızca oturum bilgisi ve kapı kontrolü uçlarını kullanabilir
  if (u.rol === 'guvenlik' && !['me', 'data', 'gate'].includes(p[1])) deny();
  if (p[1] === 'me' && req.method === 'GET') return json({ user: u });
  if (p[1] === 'data' && req.method === 'GET') return getData(env, u, url);
  if (p[1] === 'doc' && p.length === 4) {
    const [, , coll, id] = p;
    if (!DOC_COLLS.has(coll)) return fail(404, 'Bilinmeyen modül.');
    if (!/^[\p{L}\p{N}_.:@-]{1,120}$/u.test(id)) return fail(400, 'Geçersiz kayıt kimliği.');
    if (req.method === 'PUT') return putDoc(env, u, coll, id, await readBody(req));
    if (req.method === 'DELETE') return deleteDoc(env, u, coll, id, await readBody(req));
  }
  if (p[1] === 'form') {
    if (p.length === 2 && req.method === 'GET') return listForms(env, u, url);
    if (p.length === 2 && req.method === 'POST') return createForm(env, u, await readBody(req));
    if (p.length === 3 && req.method === 'DELETE' && /^[A-Z0-9-]{8,60}$/.test(p[2])) return deleteForm(env, u, p[2]);
  }
  if (p[1] === 'gate' && p.length === 2 && req.method === 'POST') return postGate(env, u, await readBody(req));
  if (p[1] === 'gate' && p.length === 2 && req.method === 'GET') return listGate(env, u, url);
  if (p[1] === 'ypdurum' && p.length === 2 && req.method === 'GET') return ypDurum(env, u);
  if (p[1] === 'video' && p.length === 2 && req.method === 'POST') return postVideo(env, u, await readBody(req));
  if (p[1] === 'video' && p.length === 3 && p[2] === 'nokta' && req.method === 'POST') return postPoint(env, u, await readBody(req));
  if (p[1] === 'dosya' && p.length === 2 && req.method === 'PUT') return putFile(req, env, u, url);
  if (p[1] === 'dosya' && p.length === 3 && (req.method === 'GET' || req.method === 'HEAD')) return getFile(req, env, p[2]);
  if (p[1] === 'etkilesim' && p.length === 2 && req.method === 'POST') return postInteractive(env, u, await readBody(req));
  if (p[1] === 'nokta' && p.length >= 3) {
    const eg = p[2];
    if (!/^[\p{L}\p{N}_.:@-]{1,80}$/u.test(eg)) return fail(400, 'Geçersiz eğitim kimliği.');
    if (p.length === 3 && req.method === 'PUT') return putPoints(env, u, eg, await readBody(req));
    if (p.length === 4 && p[3] === 'tanim' && req.method === 'GET') return getPointsDef(env, u, eg);
  }
  if (p[1] === 'sinav' && p.length >= 3) {
    const eg = p[2];
    if (!/^[\p{L}\p{N}_.:@-]{1,80}$/u.test(eg)) return fail(400, 'Geçersiz eğitim kimliği.');
    if (p.length === 3 && req.method === 'PUT') return putExam(env, u, eg, await readBody(req));
    if (p.length === 3 && req.method === 'DELETE') return deleteExam(env, u, eg);
    if (p.length === 4 && p[3] === 'tanim' && req.method === 'GET') return getExamDef(env, u, eg);
    if (p.length === 4 && p[3] === 'baslat' && req.method === 'POST') return startExam(env, u, eg);
    if (p.length === 4 && p[3] === 'gonder' && req.method === 'POST') return submitExam(env, u, eg, await readBody(req));
  }
  if (p[1] === 'log' && p.length === 3 && req.method === 'POST') {
    if (!LOG_KINDS.has(p[2])) return fail(404, 'Bilinmeyen kayıt türü.');
    return postLog(env, u, p[2], await readBody(req));
  }
  return fail(404, 'Bulunamadı.');
}

function infoPage(status, title, text) {
  const html = `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:18vh auto;padding:0 20px;color:#1d1d1f"><h2>${title}</h2><p>${text}</p></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, env, url);
      if (env.ASSETS) return env.ASSETS.fetch(req);          // proje kurulumu
      if (!INDEX_HTML) return infoPage(500, 'Arayüz bulunamadı', 'Worker kodunda portal arayüzü yok.');
      if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });
      // Etkileşimli eğitim dosyaları (public/egitimler) yalnızca proje (wrangler) kurulumunda statik dosya olarak sunulur
      if (url.pathname.startsWith('/egitimler/')) return infoPage(404, 'Eğitim dosyası bulunamadı', 'Etkileşimli eğitimler yalnızca proje (wrangler) kurulumunda sunulur.');
      if (!isDev(env, url)) {
        if (!isConfigured(env)) return infoPage(503, 'Kurulum tamamlanmadı', 'Worker ayarlarında TEAM_DOMAIN ve POLICY_AUD değişkenlerini girin.');
        if (!(await identify(req, env, url))) return infoPage(401, 'Oturum doğrulanamadı', 'Portala yalnızca kurumsal Microsoft hesabıyla, Cloudflare Access üzerinden girilebilir. Sayfayı yenileyin.');
      }
      return new Response(req.method === 'HEAD' ? null : INDEX_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SEC_HEADERS },
      });
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      console.error(e && e.stack || e);
      return fail(500, 'Sunucu hatası. Birkaç dakika sonra tekrar deneyin.');
    }
  },

  // Zamanlanmış görev (wrangler.jsonc > triggers.crons): e-posta kuyruğu ve DÖF hatırlatmaları
  async scheduled(event, env) {
    if (!env.DB) return;
    if (!mailReady(env)) { console.warn('E-posta gönderimi kapalı: Graph (GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, MAIL_FROM) ya da RESEND_API_KEY tanımlı değil.'); return; }
    // Hatırlatma görevi yalnızca kuyruğa yazar; aynı dakikada çalışan gönderim göreviyle çift gönderim olmasın
    if (event.cron === REMINDER_CRON) return queueDofReminders(env);
    await sendMailQueue(env);
  },
};
