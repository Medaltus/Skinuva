/**
 * api/cron/sync-google-ads.js
 * Runs daily — pulls the last 30 days of Google Ads campaign performance
 * (re-pulled every day so late-credited sales land — CHANGED 2026-12-18) and
 * writes one row per campaign per day to the ads tab on the Shopify sheet.
 * revenue/acos come directly from Google Ads' own metrics.conversions_value
 * per campaign (fixed 2026-08-19 — see the comment at row-build below; this
 * used to be a Shopify-wide daily total copy-pasted onto every campaign row,
 * not real per-campaign attribution).
 * Upserts on date + campaign_name — safe to re-run for any date, including
 * past ones already in the sheet; re-running a date replaces its rows with
 * a fresh API pull rather than skipping them (fixed 2026-08-19 — see the
 * comment at the write step below for why this matters).
 *
 * ADAPTED FOR SKINUVA (2026-08-10) from évolis's identical file. No code
 * changes were needed — this cron has zero hardcoded brand strings
 * anywhere in it, and writes to SHOPIFY_ORDERS_SHEET, which already points
 * at Skinuva's own dedicated Shopify sheet (set up earlier for the
 * sync-shopify-orders/revenue/returns crons). Only the environment
 * variable VALUES differ between the two brands' Vercel projects — see
 * the env var breakdown given alongside this file for which ones need a
 * genuinely new Skinuva-specific value vs. which may already be shared.
 * Removed évolis's own hardcoded fallback account numbers below — those
 * were specific to évolis's Google Ads account and would silently point
 * Skinuva's cron at the wrong account/customer if the env var were ever
 * left unset, rather than failing loudly the way the other guard clauses
 * in this file already do.
 *
 * Sheet: SHOPIFY_ORDERS_SHEET
 *   - Source: Google Ads API only for the ads tab (revenue = conversions_value);
 *     orders tab is read only by the shopping sync, for item_id -> sku
 *   - Destination: ads tab
 *
 * Headers: date | campaign_name | impressions | clicks | spend |
 *          conversions | revenue | acos | last_updated
 *
 * Schedule: daily at 15 7 * * * (after orders + revenue sync)
 */

const { ensureTab, replaceRows, readRows, updateRange } = require('../config/_sheets_client');
const { sendCronFailureAlert }            = require('../_alerts');

const CUSTOMER_ID   = process.env.GOOGLE_ADS_CUSTOMER_ID;
const DEV_TOKEN     = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
const CLIENT_ID     = process.env.GOOGLE_ADS_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_ADS_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GOOGLE_ADS_REFRESH_TOKEN;
const SHEET_ID          = process.env.SHOPIFY_ORDERS_SHEET;
const LOGIN_CUSTOMER_ID = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
const API_VERSION   = 'v24';

const ORDERS_TAB   = 'orders';
const ADS_TAB      = 'ads';
const SHOPPING_TAB = 'shopping'; // new — per-product data, separate tab so the
                                  // existing campaign-level ads tab (and every
                                  // dashboard KPI already reading it) is untouched

const ADS_HEADERS = [
  'date', 'campaign_name', 'impressions', 'clicks',
  'spend', 'conversions', 'revenue', 'acos', 'last_updated',
  // ADDED 2026-12-18 per Jaclyn — Google's own totals before counting each
  // sale once (see "counted once" below); appended at the end only.
  'google_conversions_all', 'google_revenue_all',
];

// item_id matches shopify_item_id written by sync-shopify-orders.js
// (shopify_us_<product_id>_<variant_id>, confirmed 2026-07-28 against a real
// product side by side with Google Ads' own Products page). conversions_value
// comes directly from Google Ads itself here, so acos is spend/conversions_value
// — no Shopify revenue join needed for this tab, unlike the campaign-level one.
// sku added at the END, not inserted logically next to item_id — this tab
// already has real rows written under the original 10-column layout from
// today's earlier test runs, and ensureTab() never rewrites an existing
// header row. Same lesson as the orders-sheet and insights-sheet bugs.
const SHOPPING_HEADERS = [
  'date', 'item_id', 'product_title', 'impressions', 'clicks',
  'spend', 'conversions', 'conversions_value', 'acos', 'last_updated', 'sku',
];

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!CUSTOMER_ID || !DEV_TOKEN || !CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN || !LOGIN_CUSTOMER_ID) {
    await sendCronFailureAlert('sync-google-ads', 'Google Ads env vars not set');
    return res.status(500).json({ error: 'Google Ads env vars not set' });
  }
  if (!SHEET_ID) {
    await sendCronFailureAlert('sync-google-ads', 'SHOPIFY_ORDERS_SHEET not set');
    return res.status(500).json({ error: 'SHOPIFY_ORDERS_SHEET not set' });
  }

  const mode = req.query.mode || 'yesterday';
  let startDate, endDate;
  try {
    ({ startDate, endDate } = getDateRange(mode, req));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const nowEst = toEstIso(new Date());

  console.log(`[sync-google-ads] mode=${mode} start=${startDate} end=${endDate}`);

  // ── 1. Get Google OAuth access token ─────────────────────────────────────
  let accessToken;
  try {
    accessToken = await getAccessToken();
    console.log('[sync-google-ads] access token obtained');
  } catch (err) {
    console.error('[sync-google-ads] token failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Google OAuth token exchange' });
    return res.status(500).json({ error: 'Token request failed', detail: err.message });
  }

  // ── 2. Query Google Ads — daily campaign performance ──────────────────────
  const gaqlDate = startDate === endDate
    ? `segments.date = '${startDate}'`
    : `segments.date >= '${startDate}' AND segments.date <= '${endDate}'`;

  const query = `
    SELECT
      segments.date,
      campaign.name,
      campaign.status,
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value
    FROM campaign
    WHERE ${gaqlDate}
      AND metrics.impressions > 0
    ORDER BY segments.date DESC, metrics.cost_micros DESC
  `;

  let adsRows = [];
  try {
    const resp = await googleAdsSearch(accessToken, query);
    adsRows = resp.results || [];
    console.log(`[sync-google-ads] ${adsRows.length} campaign-day rows from API`);
  } catch (err) {
    console.error('[sync-google-ads] API query failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Google Ads API query' });
    return res.status(500).json({ error: 'Google Ads query failed', detail: err.message });
  }

  if (adsRows.length === 0) {
    return res.status(200).json({ message: 'No ad data in range', mode, startDate, endDate });
  }

  // ── 2b. Count each sale once — ADDED 2026-12-18 per Jaclyn ─────────────
  // évolis had TWO purchase tags (Google Shopping App Purchase + GA4 purchase)
  // both counting as conversions, so every website sale was counted twice
  // (one $59.50 order showed as 2 conversions worth $119). Per campaign per
  // day, conversions/revenue now come from the single purchase action with
  // the highest value; non-purchase actions (e.g. lead forms) are not sales.
  // Google's raw totals stay in google_conversions_all / google_revenue_all.
  // With one purchase tag (Skinuva) the numbers are unchanged. If this
  // breakdown can't be read, the raw totals are used as before.
  const onceByKey = new Map();
  let onceOk = false;
  try {
    let pageToken;
    do {
      const body = { query: `
        SELECT segments.date, campaign.name, segments.conversion_action_name,
               segments.conversion_action_category, metrics.conversions, metrics.conversions_value
        FROM campaign
        WHERE ${gaqlDate} AND metrics.conversions > 0` };
      if (pageToken) body.pageToken = pageToken;
      const resp = await fetch(`https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${accessToken}`, 'developer-token': DEV_TOKEN, 'login-customer-id': LOGIN_CUSTOMER_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`Google Ads API error ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
      const j = await resp.json();
      for (const r of (j.results || [])) {
        if (String(r.segments?.conversionActionCategory || '') !== 'PURCHASE') continue;
        const key = `${r.segments?.date}||${r.campaign?.name}`;
        const v = Number(r.metrics?.conversionsValue || 0), c = Number(r.metrics?.conversions || 0);
        const cur = onceByKey.get(key);
        if (!cur || v > cur.v || (v === cur.v && c > cur.c)) onceByKey.set(key, { v, c });
      }
      pageToken = j.nextPageToken;
    } while (pageToken);
    onceOk = true;
  } catch (err) {
    console.warn('[sync-google-ads] purchase-action breakdown failed — using raw totals:', err.message);
  }

  // ── 3. Build sheet rows ────────────────────────────────────────────────────
  // FIXED 2026-08-19 — this used to read the Shopify orders tab and sum
  // item_price by calendar date, then stamp that ONE site-wide daily total
  // onto every campaign row for that date. That's not per-campaign
  // attribution: every campaign running on a given day showed the identical
  // revenue figure, because it was never computed per-campaign at all (a
  // Skinuva screenshot from 2026-08-19 caught this directly — 13 different
  // campaigns on 2026-07-21, all reading revenue=$119,423.44). Google Ads
  // already reports true per-campaign attributed value via
  // metrics.conversions_value (the same field the shopping/per-product
  // section below already uses correctly) — using that instead means each
  // row gets its own real number, no Shopify join needed for this at all.
  const newLineItems = adsRows.map(r => {
    const date         = r.segments?.date || '';
    const campaignName = r.campaign?.name || '';
    const impressions  = parseInt(r.metrics?.impressions || '0', 10);
    const clicks       = parseInt(r.metrics?.clicks || '0', 10);
    const spend        = round2(parseInt(r.metrics?.costMicros || '0', 10) / 1_000_000);
    const convAll      = round2(r.metrics?.conversions || 0);
    const revAll       = round2(r.metrics?.conversionsValue || 0);
    const once         = onceByKey.get(`${date}||${campaignName}`) || { v: 0, c: 0 };
    const conversions  = onceOk ? round2(once.c) : convAll;  // counted once (2026-12-18)
    const revenue      = onceOk ? round2(once.v) : revAll;
    const acos         = revenue > 0 ? round2(spend / revenue) : '';

    return {
      date,
      campaign_name: campaignName,
      impressions,
      clicks,
      spend,
      conversions,
      revenue,
      acos,
      last_updated: nowEst,
      google_conversions_all: convAll,
      google_revenue_all: revAll,
    };
  }).filter(r => r.date && r.campaign_name);

  // ── 5. Upsert on date + campaign_name ─────────────────────────────────────
  // FIXED 2026-08-19 — this used to be skip-if-exists (append only new
  // date+campaign keys, silently drop anything already in the sheet). That
  // meant "just re-run the cron for a bad day" did nothing: a corrupted
  // 2026-07-21 row (revenue read as $119,423.44 against $324.07 of actual
  // spend that day — see the shopping-tab upsert comment below, this is the
  // same class of problem) would be re-fetched correctly from the API, then
  // thrown away at this step because the date+campaign key already existed.
  // Now matches the shopping tab's existing upsert pattern: overwrite on
  // every run, so re-running a date always reflects the latest API read —
  // including Google Ads' own after-the-fact metric corrections, not just
  // one-off bad-data fixes.
  // Wrapped 2026-10-02: a Sheets failure here used to escape as an unhandled
  // 500 with NO failure alert, so the cron could stop writing silently.
  let updatedCount = 0, newCount = 0, rowsToWrite = [];
  try {
    const token         = await ensureTab(SHEET_ID, ADS_TAB, ADS_HEADERS);
    await updateRange(SHEET_ID, `${ADS_TAB}!A1`, [ADS_HEADERS], token); // ensureTab never rewrites an existing header (2026-12-18 columns)
    const existingRows  = await readRows(SHEET_ID, ADS_TAB);
    const existingByKey = new Map();
    // FIXED 2026-12-18 per Jaclyn — every day in this run's range is replaced
    // in full. Rows used to be matched on date + campaign NAME, so a renamed
    // campaign kept its old-name rows AND got new ones on re-pull (Skinuva's
    // "Smart Shopping ALL COUNTRIES" → "Smart Shopping" doubled Jun–Sep spend).
    const _d = v => { const s = String(v || '').trim(); const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s.slice(0, 10); };
    let replacedRows = 0;
    existingRows.forEach(r => {
      if (_d(r.date) >= startDate && _d(r.date) <= endDate) { replacedRows++; return; }
      const key = `${r.date}||${r.campaign_name}`;
      if (key !== '||') existingByKey.set(key, r);
    });

    newLineItems.forEach(item => {
      const key = `${item.date}||${item.campaign_name}`;
      if (existingByKey.has(key)) updatedCount++; else newCount++;
      existingByKey.set(key, item);
    });

    rowsToWrite = Array.from(existingByKey.values()).map(r => ADS_HEADERS.map(h => r[h] ?? ''));
    await replaceRows(SHEET_ID, ADS_TAB, ADS_HEADERS, rowsToWrite, token);
    console.log(`[sync-google-ads] ads: ${newCount} new, ${updatedCount} refreshed, ${rowsToWrite.length} total`);
  } catch (err) {
    console.error('[sync-google-ads] ads tab write failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'ads tab write (Google Sheets)' });
    return res.status(500).json({ error: 'ads tab write failed', detail: err.message, mode, startDate, endDate });
  }

  // ── 6. Shopping performance (per-product) — new, best-effort ─────────────
  // Deliberately isolated in its own try/catch: campaign-level ads sync above
  // already succeeded and every dashboard KPI depends on it — a bug in this
  // new per-product query should never take that down with it.
  let shoppingResult = { new: 0, updated: 0, totalRows: 0, error: null };
  try {
    shoppingResult = await syncShoppingPerformance(accessToken, startDate, endDate, nowEst);
  } catch (err) {
    console.error('[sync-google-ads] shopping performance sync failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Shopping performance view (non-fatal)' });
    shoppingResult = { new: 0, updated: 0, totalRows: 0, error: err.message };
  }

  return res.status(200).json({
    new:       newCount,
    updated:   updatedCount,
    totalRows: rowsToWrite.length,
    shopping:  shoppingResult,
    mode,
    startDate,
    endDate,
    timestamp: nowEst,
  });
};

// ── Shopping performance (per-product) sync ───────────────────────────────────
// item_id here matches shopify_item_id from sync-shopify-orders.js exactly —
// join on that string, no transformation needed on either side.
async function syncShoppingPerformance(accessToken, startDate, endDate, nowEst) {
  const gaqlDate = startDate === endDate
    ? `segments.date = '${startDate}'`
    : `segments.date >= '${startDate}' AND segments.date <= '${endDate}'`;

  const query = `
    SELECT
      segments.date,
      segments.product_item_id,
      segments.product_title,
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value
    FROM shopping_performance_view
    WHERE ${gaqlDate}
      AND metrics.impressions > 0
    ORDER BY segments.date DESC, metrics.cost_micros DESC
  `;

  const resp = await googleAdsSearch(accessToken, query);
  const rows = resp.results || [];
  console.log(`[sync-google-ads] ${rows.length} shopping product-day rows from API`);
  if (rows.length === 0) return { new: 0, updated: 0, totalRows: 0, error: null };

  // Resolve item_id -> sku here, once, at sync time — not something the
  // dashboard should be doing itself on every page load by cross-referencing
  // two sheets client-side. shopify_item_id lives on the orders tab (added
  // 2026-07-28); any item_id with at least one order carrying that field
  // resolves to a real SKU. Anything with zero orders so far (advertised,
  // never purchased) stays blank — genuinely unresolvable yet, not a bug.
  const orderRows = await readRows(SHEET_ID, ORDERS_TAB).catch(() => []);
  const skuByItemId = new Map();
  orderRows.forEach(r => {
    const itemId = r.shopify_item_id;
    if (itemId && r.sku && !skuByItemId.has(itemId)) skuByItemId.set(itemId, r.sku);
  });
  console.log(`[sync-google-ads] shopping: resolved ${skuByItemId.size} distinct item_id -> sku pairs from orders`);

  const newLineItems = rows.map(r => {
    const spend            = round2(parseInt(r.metrics?.costMicros || '0', 10) / 1_000_000);
    const conversionsValue = round2(r.metrics?.conversionsValue || 0);
    const itemId           = r.segments?.productItemId || '';
    return {
      date:              r.segments?.date || '',
      item_id:           itemId,
      product_title:     r.segments?.productTitle || '',
      impressions:       parseInt(r.metrics?.impressions || '0', 10),
      clicks:            parseInt(r.metrics?.clicks || '0', 10),
      spend,
      conversions:       round2(r.metrics?.conversions || 0),
      conversions_value: conversionsValue,
      acos:              conversionsValue > 0 ? round2(spend / conversionsValue) : '',
      last_updated:      nowEst,
      sku:               skuByItemId.get(itemId) || '',
    };
  }).filter(r => r.date && r.item_id);

  // Upsert, not skip-duplicate — same reasoning as the orders-sheet fix:
  // a row written before an order existed for that item_id would have a
  // permanently blank sku otherwise, even after a real order comes in and
  // resolves it. Overwriting on every run means sku (and any metric
  // corrections Google Ads makes after the fact) stay current.
  const token         = await ensureTab(SHEET_ID, SHOPPING_TAB, SHOPPING_HEADERS);
  const existingRows  = await readRows(SHEET_ID, SHOPPING_TAB);
  const existingByKey = new Map();
  existingRows.forEach(r => {
    const key = `${r.date}||${r.item_id}`;
    if (key !== '||') existingByKey.set(key, r);
  });

  let updatedCount = 0, newCount = 0;
  newLineItems.forEach(item => {
    const key = `${item.date}||${item.item_id}`;
    if (existingByKey.has(key)) updatedCount++; else newCount++;
    existingByKey.set(key, item);
  });

  const outputRows = Array.from(existingByKey.values()).map(r => SHOPPING_HEADERS.map(h => r[h] ?? ''));
  await replaceRows(SHEET_ID, SHOPPING_TAB, SHOPPING_HEADERS, outputRows, token);
  console.log(`[sync-google-ads] shopping: ${newCount} new, ${updatedCount} refreshed, ${outputRows.length} total`);

  return { new: newCount, updated: updatedCount, totalRows: outputRows.length, error: null };
}

// ── Google OAuth token exchange ───────────────────────────────────────────────

async function getAccessToken() {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    new URLSearchParams({
      client_id:     CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      grant_type:    'refresh_token',
    }),
  });
  if (!resp.ok) throw new Error(`Token request failed: ${resp.status}`);
  const { access_token, error } = await resp.json();
  if (error) throw new Error(`Token error: ${error}`);
  if (!access_token) throw new Error('No access_token in response');
  return access_token;
}

// ── Google Ads API search ─────────────────────────────────────────────────────

async function googleAdsSearch(accessToken, query) {
  const resp = await fetch(
    `https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`,
    {
      method:  'POST',
      headers: {
        'Authorization':      `Bearer ${accessToken}`,
        'developer-token':    DEV_TOKEN,
        'login-customer-id':  LOGIN_CUSTOMER_ID,
        'Content-Type':       'application/json',
      },
      body: JSON.stringify({ query }),
    }
  );
  if (!resp.ok) {
    const text = await resp.text();
    // Increased from 300 to 2000 chars (2026-08-10) — GoogleAdsFailure error
    // bodies are structured JSON that routinely runs past 300 chars before
    // reaching the actual errorCode/message fields, which cut off exactly
    // the part needed to diagnose a failure rather than just detecting one.
    throw new Error(`Google Ads API error ${resp.status}: ${text.slice(0, 2000)}`);
  }
  return resp.json();
}

// ── Date range ────────────────────────────────────────────────────────────────

function easternDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { year: parseInt(p.year, 10), month: parseInt(p.month, 10), day: parseInt(p.day, 10) };
}

function easternAnchor(date = new Date()) {
  const { year, month, day } = easternDateParts(date);
  return new Date(Date.UTC(year, month - 1, day));
}

function getDateRange(mode, req) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');

  // CHANGED 2026-12-18 per Jaclyn (same as évolis 2026-12-15) — the daily run
  // re-pulls the LAST 30 DAYS ending yesterday, not just yesterday. Google
  // credits a sale to the day of the click, often days later, so a day saved
  // once stayed short forever (November's ads tab had $18,966 while Google
  // showed $25,186). Rows upsert on date + campaign, so re-pulling is safe.
  if (mode === 'yesterday') {
    const d = easternAnchor();
    d.setUTCDate(d.getUTCDate() - 1);
    const fmt = x => `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
    const end = fmt(d);
    d.setUTCDate(d.getUTCDate() - 29);
    return { startDate: fmt(d), endDate: end };
  }

  if (mode === 'week') {
    const start = req?.query?.start;
    const end   = req?.query?.end;
    if (!start || !end) throw new Error('mode=week requires ?start=YYYY-MM-DD&end=YYYY-MM-DD');
    return { startDate: start, endDate: end };
  }

  if (mode === 'day') {
    const y = now.getUTCFullYear(), m = pad(now.getUTCMonth() + 1), d = pad(now.getUTCDate());
    return { startDate: `${y}-${m}-${d}`, endDate: `${y}-${m}-${d}` };
  }

  throw new Error(`Unknown mode: ${mode}`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toEstIso(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000Z`;
}

const round2 = n => Math.round(n * 100) / 100;
