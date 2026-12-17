/**
 * api/ads-detail-tab.js
 * GET /api/ads-detail-tab?brand=skinuva&tab=sb
 *
 * Ported from Medaltus/evolis (f99d119) on 2026-12-17 per Jaclyn —
 * read-only. Returns one brand's rows from a tab of the "Newderm - Amazon
 * Ads Detail Cache" sheet by tab NAME, so the dashboard can use the
 * Sponsored Brands tabs (sb, sbvideo) as soon as the ads detail cron (in
 * the evolis repo) creates them, without anyone looking up gids.
 *
 * Skinuva differences from the évolis copy:
 *   • The sheet ID is set here (this repo has no ads-detail cron module).
 *   • If this project's service account can't read the sheet, it falls
 *     back to the sheet's public CSV export by tab name (the dashboard
 *     already reads the other Ads Detail tabs that way).
 *
 * Only whitelisted tab types can be read. A tab that doesn't exist yet
 * returns an empty list (exists: false), never another tab's data.
 */
const https = require('https');
const { readRows } = require('./config/_sheets_client');

const SHEET_ADS_DETAIL = '1IqWkD-bmRktYLmOTBZyW3MWF0Ujo9754eRbHMLpb23c'; // Newderm - Amazon Ads Detail Cache
const ALLOWED_TABS = new Set(['sb', 'sbvideo', 'sb ads', 'sd creatives', 'targeting']); // + creative results & targeting (2026-12-17)
const MAX_DAYS = 400;

function getText(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(getText(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).filter(r => r.some(v => v !== ''))
    .map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? null])));
}

// Public CSV by tab name. Returns null when the tab doesn't exist.
async function readPublicTab(tabName) {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ADS_DETAIL}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(tabName)}`;
  const { status, body } = await getText(url);
  if (status !== 200 || !body.trim() || /^\s*</.test(body)) return null;
  return parseCsv(body);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=3600');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const brand = String(req.query.brand || '').trim().toLowerCase();
  const tab = String(req.query.tab || '').trim().toLowerCase();
  if (!/^[a-z0-9 _-]{1,60}$/.test(brand)) return res.status(400).json({ error: 'Missing or unexpected brand' });
  if (!ALLOWED_TABS.has(tab)) return res.status(400).json({ error: 'tab must be one of: ' + [...ALLOWED_TABS].join(', ') });

  const cutoff = new Date(Date.now() - MAX_DAYS * 864e5).toISOString().slice(0, 10);
  const tabName = `${brand} ${tab}`;
  try {
    let rows, via = 'api';
    try {
      rows = await readRows(SHEET_ADS_DETAIL, tabName);
    } catch (err) {
      // Tab not created yet, or this service account can't read the sheet:
      // try the public CSV export before calling it missing.
      via = 'csv';
      rows = await readPublicTab(tabName).catch(() => null);
      if (!rows) return res.status(200).json({ ok: true, brand, tab, exists: false, rows: [], note: err.message });
    }
    rows = (rows || []).filter(r => String(r.date || '') >= cutoff);
    return res.status(200).json({ ok: true, brand, tab, exists: true, via, rows });
  } catch (err) {
    console.error('[ads-detail-tab]', err);
    return res.status(500).json({ error: err.message });
  }
};
