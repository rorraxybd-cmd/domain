const CATEGORIES = new Set([
  'school',
  'doctor',
  'clinic',
  'shop',
  'garments',
  'factory',
  'agency',
  'courier',
]);

const RESERVED_SUBDOMAINS = new Set([
  'www',
  'api',
  'affiliate',
  'auth',
  'b2b',
  'b2c',
  'bd2',
  'b',
  'retail',
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = (
      request.headers.get('x-forwarded-host') ||
      request.headers.get('host') ||
      ''
    )
      .split(':')[0]
      .toLowerCase();

    // ১. API endpoint সবার আগে হ্যান্ডেল হবে (কখনোই ক্যাটাগরি/সাবডোমেইন HTML-এ ঢুকবে না)
    if (url.pathname === '/api/domain' || url.pathname.startsWith('/api/domain/')) {
      return handleDomainApi(request, env, url, host);
    }

    // ২. CORS / Preflight নিরাপদ হ্যান্ডলিং
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const parts = host.split('.');
    // ৩. Root domain বা workers.dev প্রিভিউ হলে সরাসরি স্ট্যাটিক অ্যাসেট/অরিজিন
    if (parts.length <= 2 || host === 'rorraxy.com' || host.endsWith('.workers.dev')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : fetch(request);
    }

    const slug = parts[0];
    // ৪. Reserved সাবডোমেইনগুলো কখনোই ক্যাটাগরি ইঞ্জিনে ঢুকবে না
    if (RESERVED_SUBDOMAINS.has(slug)) {
      return env.ASSETS ? env.ASSETS.fetch(request) : fetch(request);
    }

    // ৫. D1 থেকে রেকর্ড (থাকলে) না থাকলে slug থেকে ক্যাটাগরি অনুমান
    const record = await getDomainRecord(env, slug);
    const category = CATEGORIES.has(record?.category_type)
      ? record.category_type
      : inferCategoryFromSlug(slug);

    const adminPath = normalizePath(record?.admin_path || '/office');
    const isOffice =
      url.pathname === adminPath ||
      url.pathname.startsWith(adminPath + '/') ||
      url.pathname === '/office' ||
      url.pathname.startsWith('/office/');

    const targetFile = isOffice
      ? `/${category}/office.html`
      : `/${category}/index.html`;

    // ৬. ASSETS বাইন্ডিং না থাকলে বা ফাইল না পেলে নিরাপদ ফলব্যাক
    if (!env.ASSETS) {
      return jsonResponse({ ok: false, error: 'ASSETS binding missing', targetFile }, 503);
    }

    const assetUrl = new URL(request.url);
    assetUrl.pathname = targetFile;

    const assetRes = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    if (!assetRes.ok) {
      return assetRes;
    }

    const contentType = assetRes.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      return assetRes;
    }

    const html = await assetRes.text();

    // Inject subdomain metadata into the category HTML page
    const payload = {
      slug,
      host,
      category_type: category,
      title: record?.title || `${slug}.rorraxy.com`,
      admin_path: adminPath,
      owner_ref: record?.owner_ref || '',
      phone: record?.phone || '',
      note: record?.note || '',
      mode: isOffice ? 'office' : 'public',
    };

    const injected = html.replace(
      '</body>',
      `<script>window.__RORRAXY_DOMAIN__ = ${JSON.stringify(payload).replace(/</g, '\\u003c')};</script></body>`
    );

    return new Response(injected, {
      status: assetRes.status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  },
};

async function handleDomainApi(request, env, url, host) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (request.method === 'GET') {
    const queryHost = (url.searchParams.get('host') || host || '').split(':')[0].toLowerCase();
    const slugParam = (url.searchParams.get('slug') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
    const slug = slugParam || queryHost.split('.')[0];
    const record = await getDomainRecord(env, slug);
    return jsonResponse({ ok: true, slug, host: queryHost, dbConnected: Boolean(env?.DB), record: record || null });
  }

  if (request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const slug = String(body.slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!slug) {
      return jsonResponse({ ok: false, error: 'Invalid slug' }, 400);
    }

    const category = CATEGORIES.has(body.category_type) ? body.category_type : 'shop';
    const adminPath = normalizePath(body.admin_path || '/office');
    const title = String(body.title || slug);
    const ownerRef = String(body.owner_ref || '');
    const phone = String(body.meta?.phone || body.phone || '');
    const note = String(body.meta?.note || body.note || '');

    let savedInDb = false;
    let dbError = null;

    if (env?.DB) {
      try {
        await env.DB.prepare(
          `INSERT INTO domains (slug, category_type, title, admin_path, owner_ref, phone, note)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(slug) DO UPDATE SET
             category_type = excluded.category_type,
             title = excluded.title,
             admin_path = excluded.admin_path,
             owner_ref = excluded.owner_ref,
             phone = excluded.phone,
             note = excluded.note`
        )
          .bind(slug, category, title, adminPath, ownerRef, phone, note)
          .run();
        savedInDb = true;
      } catch (err) {
        dbError = err?.message || 'D1 write failed';
      }
    }

    return jsonResponse({
      ok: true,
      savedInDb,
      dbError,
      slug,
      category_type: category,
      url: `https://${slug}.rorraxy.com`,
      office_url: `https://${slug}.rorraxy.com${adminPath}`,
    });
  }

  return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
}

async function getDomainRecord(env, slug) {
  if (!env?.DB || !slug) return null;
  try {
    const row = await env.DB.prepare('SELECT * FROM domains WHERE slug = ?1 LIMIT 1')
      .bind(slug)
      .first();
    return row || null;
  } catch (_) {
    return null;
  }
}

function inferCategoryFromSlug(slug) {
  if (slug.includes('school') || slug.includes('edu')) return 'school';
  if (slug.includes('doc')) return 'doctor';
  if (slug.includes('clinic') || slug.includes('hosp')) return 'clinic';
  if (slug.includes('garment')) return 'garments';
  if (slug.includes('factory') || slug.includes('mfg')) return 'factory';
  if (slug.includes('agency')) return 'agency';
  if (slug.includes('courier') || slug.includes('parcel')) return 'courier';
  return 'shop';
}

function normalizePath(p) {
  const clean = String(p || '/office').trim();
  return clean.startsWith('/') ? clean : `/${clean}`;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...corsHeaders(),
    },
  });
}
