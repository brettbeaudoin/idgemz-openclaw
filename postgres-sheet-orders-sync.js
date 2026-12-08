// Postgres → Google Sheet sync for Orders (all channels we have in Postgres).
//
// Rebuilds the NerdWidgets Google Sheet Orders tab for:
// - the last 7 PT days by default
// - one channel only when CHANNEL_PLATFORM is set (for example, "etsy")
//
// Source of truth: Postgres (orders + order_items).
//
// Sheet rules (apply across channels):
// - Each row = one order.
// - Sales Channel column differentiates channels (e.g. "Amazon", "Shopify").
// - Order ID column should be populated (uses orders.channel_order_id).
// - Units = sum across SKU quantity columns (we write a formula).
// - Total = PRE-tax, PRE-shipping: SUM(quantity * unit_price) across order_items.
// - SKU columns are literal header names.
// - SKU→sheet-header mappings come from public.product_identifiers only.

require('dotenv').config();
require('./gog-env');

const { SellingPartner } = require('amazon-sp-api');
const { Pool } = require('pg');
const { DateTime } = require('luxon');
const fs = require('fs');
const { google } = require('googleapis');

const SHEET_ID = process.env.SHEET_ID || '1HoedZLqY6iq3hIKJLq2-qIAEiKuyoQdWflu7bozWpKg';
const SHEET_NAME = 'Orders';
const GOOGLE_SERVICE_ACCOUNT_KEY = process.env.GOOGLE_SERVICE_ACCOUNT_KEY || '/Users/bbeaudoin/dangerboat-10a6ea1ca753.json';

const AMAZON_CHANNEL_ID = process.env.AMAZON_CHANNEL_ID || '248fdd46-cdff-4296-9598-51777a060859';
const SHOPIFY_CHANNEL_ID = process.env.SHOPIFY_CHANNEL_ID || null; // optional override
const CHANNEL_PLATFORM = String(process.env.CHANNEL_PLATFORM || '').trim().toLowerCase();

let sheetsClientPromise = null;

async function getSheetsClient() {
  if (!sheetsClientPromise) {
    sheetsClientPromise = (async () => {
      if (!fs.existsSync(GOOGLE_SERVICE_ACCOUNT_KEY)) {
        throw new Error(`Google service account key not found: ${GOOGLE_SERVICE_ACCOUNT_KEY}`);
      }
      const auth = new google.auth.GoogleAuth({
        keyFile: GOOGLE_SERVICE_ACCOUNT_KEY,
        scopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive'
        ]
      });
      const client = await auth.getClient();
      return google.sheets({ version: 'v4', auth: client });
    })();
  }
  return sheetsClientPromise;
}

async function gogSheetsGet(rangeA1) {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: rangeA1
  });
  return res.data.values || [];
}

async function gogSheetsUpdate(rangeA1, values2d) {
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: rangeA1,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: values2d }
  });
}

async function gogInsertRows(sheetTitle, startRow1Based, rowCount) {
  if (!rowCount || rowCount < 1) return;
  const sheets = await getSheetsClient();
  const md = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const sheet = (md.data.sheets || []).find((s) => s?.properties?.title === sheetTitle);
  const sheetId = sheet?.properties?.sheetId;
  if (sheetId == null) throw new Error(`Could not determine sheetId for tab: ${sheetTitle}`);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      requests: [{
        insertDimension: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: startRow1Based - 1,
            endIndex: startRow1Based - 1 + rowCount
          },
          inheritFromBefore: true
        }
      }]
    }
  });
}

async function gogSheetsMetadata() {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.get({
    spreadsheetId: SHEET_ID
  });
  return res.data;
}

async function ensurePivotSourceCoversOrders({ vals }) {
  const lastNonEmpty = findLastNonEmptyRow(vals, 4);
  if (!lastNonEmpty) return;

  const sheets = await getSheetsClient();
  const md = await sheets.spreadsheets.get({
    spreadsheetId: SHEET_ID
  });
  const ordersSheet = (md.data.sheets || []).find((s) => s?.properties?.title === SHEET_NAME);
  if (!ordersSheet) return;

  const targetEndRowIndex = Math.max(
    ordersSheet.properties?.gridProperties?.rowCount || 0,
    lastNonEmpty
  );

  const pivotTargets = [
    { title: 'Pivot - Orders', anchorColumnIndex: 1 },
    { title: 'Rankings', anchorColumnIndex: 1 }
  ];

  for (const { title, anchorColumnIndex } of pivotTargets) {
    const pivotSheet = (md.data.sheets || []).find((s) => s?.properties?.title === title);
    if (!pivotSheet) continue;

    const pivotData = await sheets.spreadsheets.get({
      spreadsheetId: SHEET_ID,
      ranges: [`${title}!${numToCol(anchorColumnIndex + 1)}1`],
      includeGridData: true
    });
    const pivotDataSheet = (pivotData.data.sheets || []).find((s) => s?.properties?.title === title);
    const pivotCell = pivotDataSheet?.data?.[0]?.rowData?.[0]?.values?.[0];
    const pivotTable = pivotCell?.pivotTable;
    if (!pivotTable?.source || (pivotTable.source.endRowIndex || 0) >= targetEndRowIndex) continue;

    pivotTable.source = {
      ...pivotTable.source,
      sheetId: ordersSheet.properties.sheetId,
      startRowIndex: 15,
      endRowIndex: targetEndRowIndex,
      startColumnIndex: 0,
      endColumnIndex: 3
    };

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        requests: [{
          updateCells: {
            range: {
              sheetId: pivotSheet.properties.sheetId,
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: anchorColumnIndex,
              endColumnIndex: anchorColumnIndex + 1
            },
            rows: [{ values: [{ pivotTable }] }],
            fields: 'pivotTable'
          }
        }]
      }
    });

    console.log(`Expanded ${title} source through Orders row ${targetEndRowIndex}.`);
  }
}

function numToCol(n) {
  let s = '';
  let x = n;
  while (x > 0) {
    const rem = (x - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

async function getSheetColumnCount(sheetTitle) {
  const md = await gogSheetsMetadata();
  const sheet = (md.sheets || []).find((s) => s?.properties?.title === sheetTitle);
  const colCount = sheet?.properties?.gridProperties?.columnCount;
  if (!colCount) throw new Error(`Could not determine columnCount for sheet tab: ${sheetTitle}`);
  return colCount;
}

function parseNumber(x) {
  const s = String(x ?? '').trim();
  if (!s) return null;
  const cleaned = s.replace(/,/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

// Load channel SKU → google_sheet_sku mapping from the single identifier table.
async function loadChannelSkuMap(pool, channelIdType) {
  const res = await pool.query(
    `WITH ch AS (
       SELECT product_id, id_value AS channel_sku
       FROM public.product_identifiers
       WHERE id_type = $1 AND active = true
     ), sheet AS (
       SELECT product_id, id_value AS google_sheet_sku
       FROM public.product_identifiers
       WHERE id_type = 'google_sheet_sku' AND active = true
     )
     SELECT ch.channel_sku, sheet.google_sheet_sku
     FROM ch
     JOIN sheet ON sheet.product_id = ch.product_id`,
    [channelIdType]
  );
  const m = new Map();
  for (const r of res.rows) m.set(String(r.channel_sku), String(r.google_sheet_sku));
  return m;
}

let amazonSpClientPromise = null;

async function getAmazonSpClient(pool) {
  if (!amazonSpClientPromise) {
    amazonSpClientPromise = (async () => {
      const result = await pool.query(`
        SELECT api_credentials
        FROM channels
        WHERE platform = 'amazon' AND api_connected = true
        LIMIT 1
      `);
      if (!result.rows.length) throw new Error('Amazon channel not connected');
      const { refreshToken } = result.rows[0].api_credentials;
      return new SellingPartner({
        region: 'na',
        refresh_token: refreshToken,
        credentials: {
          SELLING_PARTNER_APP_CLIENT_ID: process.env.SELLING_PARTNER_APP_CLIENT_ID,
          SELLING_PARTNER_APP_CLIENT_SECRET: process.env.SELLING_PARTNER_APP_CLIENT_SECRET
        },
        options: {
          auto_request_throttled: true
        }
      });
    })();
  }
  return amazonSpClientPromise;
}

async function fetchAmazonListingPrices(pool, items) {
  const out = new Map();
  if (!items?.length) return out;

  const sp = await getAmazonSpClient(pool);
  for (const item of items) {
    const sku = String(item?.sku || '').trim();
    const asin = String(item?.asin || '').trim();
    if (!sku && !asin) continue;

    try {
      let res = null;
      if (sku) {
        res = await sp.callAPI({
          endpoint: 'productPricing',
          operation: 'getListingOffers',
          path: { SellerSKU: sku },
          query: {
            MarketplaceId: 'ATVPDKIKX0DER',
            ItemCondition: 'New'
          },
          options: { version: 'v0' }
        });
      } else if (asin) {
        res = await sp.callAPI({
          endpoint: 'productPricing',
          operation: 'getItemOffers',
          path: { Asin: asin },
          query: {
            MarketplaceId: 'ATVPDKIKX0DER',
            ItemCondition: 'New'
          },
          options: { version: 'v0' }
        });
      }

      const listingPrice =
        res?.Offers?.find((o) => o?.MyOffer)?.ListingPrice?.Amount ??
        res?.Summary?.BuyBoxPrices?.[0]?.ListingPrice?.Amount ??
        res?.Summary?.LowestPrices?.[0]?.ListingPrice?.Amount ??
        null;

      const n = Number(listingPrice);
      if (Number.isFinite(n) && n > 0) out.set(`${sku}|${asin}`, n);
    } catch (e) {
      console.warn(`Warning: failed to fetch live Amazon price for ${sku || asin}: ${e?.message || e}`);
    }
  }

  return out;
}

// Legacy alias — now delegates to loadChannelSkuMap
async function loadAmazonSkuToSheetHeader(pool) {
  return loadChannelSkuMap(pool, 'amazon_sku');
}

async function resolveChannelIds(pool) {
  const res = await pool.query(`SELECT id, platform, name FROM public.channels`);
  const byPlatform = new Map();
  for (const r of res.rows) byPlatform.set(String(r.platform), r);

  const amazon = byPlatform.get('amazon');
  const shopify = byPlatform.get('shopify');

  return {
    amazonChannelId: process.env.AMAZON_CHANNEL_ID || amazon?.id || AMAZON_CHANNEL_ID,
    shopifyChannelId: process.env.SHOPIFY_CHANNEL_ID || shopify?.id || SHOPIFY_CHANNEL_ID,
    channelNames: {
      amazon: amazon?.name || 'Amazon',
      shopify: shopify?.name || 'Shopify'
    }
  };
}

function signatureKey({ orderId, total, units }) {
  // For date-block rebuild we primarily key by orderId; this is fallback.
  return `${orderId}|${total}|${units}`;
}

async function buildRowsForPtDate({ pool, header, headerIndex, datePt, channel }) {
  const dateSheet = DateTime.fromISO(datePt, { zone: 'America/Los_Angeles' }).toFormat('yyyy/LL/dd');

  const channelLabel = channel.label;
  const channelId = channel.id;

  const skuMap = channel.skuMap || new Map();

  const required = ['Date', 'Total', 'Units', 'Sales Channel', 'NOTES'];
  for (const r of required) {
    if (headerIndex[r] == null) throw new Error(`Orders header missing column: ${r}`);
  }

  const orderIdColName = headerIndex['Order ID'] != null ? 'Order ID' : null;
  if (!orderIdColName) throw new Error('Orders header missing Order ID column (expected "Order ID")');

  // Pull order_items for this channel where order_date in PT date.
  //
  // Amazon: SellerSKU comes from order_items.raw->>'SellerSKU' and we use fallback pricing.
  // Shopify: sku comes from order_items.raw->>'sku' and we can usually use oi.unit_price (fallback to raw->>'price').
  const res = await pool.query(
    `SELECT o.id AS order_pk,
            o.channel_order_id AS order_id,
            COALESCE(so.name, o.channel_order_id) AS order_display_id,
            o.order_total AS order_total,
            o.order_date AS order_date,
            oi.quantity AS quantity,
            oi.total AS line_total,
            oi.raw AS item_raw,
            CASE
              WHEN $3 = 'amazon' THEN COALESCE(oi.unit_price, fb.unit_price)
              ELSE COALESCE(oi.unit_price, NULLIF((oi.raw->>'price')::numeric, 0))
            END AS effective_unit_price,
            CASE
              WHEN $3 = 'amazon' THEN (oi.raw->>'SellerSKU')
              ELSE COALESCE(cl.channel_sku, oi.raw->>'sku')
            END AS item_sku
     FROM public.orders o
     JOIN public.order_items oi ON oi.order_id=o.id
     LEFT JOIN public.channel_listings cl ON cl.id=oi.channel_listing_id
     LEFT JOIN public.shopify_orders so ON so.order_id=o.id
     -- Amazon fallback pricing: if this order_item has no unit_price yet,
     -- use the most recent known unit_price for the same SellerSKU from historical Amazon orders.
     LEFT JOIN LATERAL (
       SELECT oi2.unit_price
       FROM public.orders o2
       JOIN public.order_items oi2 ON oi2.order_id=o2.id
       WHERE o2.channel_id = $1
         AND (oi2.raw->>'SellerSKU') = (oi.raw->>'SellerSKU')
         AND oi2.unit_price IS NOT NULL
         AND oi2.unit_price > 0
       ORDER BY o2.order_date DESC
       LIMIT 1
     ) fb ON ($3 = 'amazon')
     WHERE o.channel_id=$1
       AND (o.order_date AT TIME ZONE 'America/Los_Angeles')::date = $2::date
     ORDER BY o.order_date ASC, o.channel_order_id ASC`,
    [channelId, datePt, channel.platform]
  );

  const liveAmazonPriceInputs = [];
  if (channel.platform === 'amazon') {
    const seen = new Set();
    for (const r of res.rows) {
      const currentPrice = r.effective_unit_price == null ? null : Number(r.effective_unit_price);
      const sku = String(r.item_sku || '').trim();
      const asin = String(r.item_raw?.ASIN || '').trim();
      if (!Number.isFinite(currentPrice) && (sku || asin)) {
        const key = `${sku}|${asin}`;
        if (!seen.has(key)) {
          seen.add(key);
          liveAmazonPriceInputs.push({ sku, asin });
        }
      }
    }
  }
  const liveAmazonPrices = channel.platform === 'amazon'
    ? await fetchAmazonListingPrices(pool, liveAmazonPriceInputs)
    : new Map();

  // Aggregate per order
  const byOrder = new Map();
  for (const r of res.rows) {
    const orderId = String(r.order_display_id || r.order_id);
    if (!byOrder.has(orderId)) {
      byOrder.set(orderId, {
        orderId,
        dateSheet,
        orderDate: r.order_date,
        units: 0,
        // Totals in the sheet are intended to be *revenue* (pre-tax, post-discount).
        // For Amazon we compute from line items.
        // For Shopify/Etsy/Walmart we compute from line items too (exclude tax/shipping).
        total: 0,
        qtyByHeader: new Map(),
        unmappedSkus: new Set()
      });
    }
    const o = byOrder.get(orderId);
    const qty = Number(r.quantity || 0);

    let unitPrice = r.effective_unit_price == null ? null : Number(r.effective_unit_price);
    const sku = String(r.item_sku || '').trim();
    const asin = String(r.item_raw?.ASIN || '').trim();

    if (channel.platform === 'amazon' && !Number.isFinite(unitPrice)) {
      const fallback = liveAmazonPrices.get(`${sku}|${asin}`);
      if (Number.isFinite(fallback) && fallback > 0) {
        unitPrice = fallback;
      }
    }

    if (channel.platform === 'shopify' && r.item_raw) {
      // Apply Shopify discount allocations at the line-item level.
      // We want net item revenue: (price - discounts) per unit.
      try {
        const raw = r.item_raw;
        // Shopify raw.price is PER-UNIT; discount_allocations.amount is TOTAL discount for the line.
        const pricePerUnit = raw?.price != null ? Number(raw.price) : unitPrice;
        const allocs = Array.isArray(raw?.discount_allocations) ? raw.discount_allocations : [];
        const totalDiscount = allocs.reduce((sum, a) => sum + Number(a?.amount || 0), 0);
        const discountPerUnit = qty ? totalDiscount / qty : totalDiscount;
        unitPrice = (Number.isFinite(pricePerUnit) ? pricePerUnit : 0) - (Number.isFinite(discountPerUnit) ? discountPerUnit : 0);
      } catch (_) {
        // ignore and fall back
      }
    }

    if (Number.isFinite(qty)) o.units += qty;

    const lineTotal = r.line_total == null ? null : Number(r.line_total);

    // Revenue (pre-tax). For Amazon, prefer the stored line total when known
    // because bulk discounts can produce fractional per-unit prices that do not
    // round cleanly into order-level totals.
    // For Shopify, unitPrice is adjusted for discount allocations above.
    if (channel.platform === 'amazon' && Number.isFinite(lineTotal)) {
      o.total += lineTotal;
    } else if (Number.isFinite(qty) && Number.isFinite(unitPrice)) {
      o.total += qty * unitPrice;
    }

    if (sku) {
      // Amazon: skuMap maps SellerSKU -> sheet header.
      // Shopify: we try direct header match by SKU.
      const directHeader = headerIndex[sku] != null ? sku : null;
      const headerName = skuMap.get(sku) || directHeader;
      if (headerName) {
        o.qtyByHeader.set(headerName, (o.qtyByHeader.get(headerName) || 0) + qty);
      } else {
        o.unmappedSkus.add(sku);
      }
    }
  }

  // Build sheet rows
  const rows = [];
  for (const o of byOrder.values()) {
    // Skip zero-unit orders
    if (!o.units || o.units <= 0) continue;

    const row = Array(header.length).fill('');
    row[headerIndex['Date']] = o.dateSheet;
    row[headerIndex['Sales Channel']] = channelLabel;
    row[headerIndex[orderIdColName]] = o.orderId;

    const totalRounded = round2(o.total);
    if (channel.platform === 'amazon' && !(totalRounded > 0)) {
      console.warn(`Warning: ${channelLabel} order ${o.orderId} still has no price after live pricing fallback.`);
    }
    const totalStr = Number.isFinite(totalRounded) ? totalRounded.toFixed(2) : '';
    row[headerIndex['Total']] = totalStr;

    // Units is formula; filled later when row number known.
    row[headerIndex['Units']] = '__UNITS_FORMULA__';

    // SKU quantities
    for (const [hdr, qty] of o.qtyByHeader.entries()) {
      const idx = headerIndex[hdr];
      if (idx == null) continue; // header might not have the column yet
      row[idx] = String(qty);
    }

    const unmapped = Array.from(o.unmappedSkus).filter(Boolean).sort();
    row[headerIndex['NOTES']] = unmapped.length ? `UNMAPPED SKU: ${unmapped.join(',')}` : '';

    rows.push({ orderDate: o.orderDate, orderId: o.orderId, row });
  }

  rows.sort((a, b) => {
    const ta = new Date(a.orderDate).getTime();
    const tb = new Date(b.orderDate).getTime();
    if (ta !== tb) return ta - tb;
    return a.orderId.localeCompare(b.orderId);
  });

  return { datePt, dateSheet, rows, orderIdColName, channelLabel };
}

function findLastNonEmptyRow(vals, cols = 4) {
  let lastNonEmpty = null;
  for (let i = 0; i < vals.length; i++) {
    const row = vals[i] || [];
    const slice = row.slice(0, cols);
    if (slice.some((x) => String(x ?? '').trim())) lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

async function rebuildDateBlock({ pool, header, headerIndex, datePt, channel, sheetState }) {
  const { colCount, lastCol, vals } = sheetState;

  const { dateSheet, rows, orderIdColName, channelLabel } = await buildRowsForPtDate({ pool, header, headerIndex, datePt, channel });

  // If no rows for that day, we still may want to clear existing block.
  // We'll locate existing rows and either overwrite with empty or skip if none.

  // Find last non-empty row from the in-memory snapshot.
  const lastNonEmpty = findLastNonEmptyRow(vals, 4);
  if (!lastNonEmpty) throw new Error('Could not find last non-empty row in Orders');

  // Scan tail window to find existing block for date+channel from the in-memory snapshot.
  const tailStart = Math.max(17, lastNonEmpty - 8000);
  const existingRows = vals.slice(tailStart - 1, lastNonEmpty);

  const dateIdx = headerIndex['Date'];
  const chanIdx = headerIndex['Sales Channel'];

  const matchingRowNums = [];
  const dateRowNums = [];
  const laterDateRowNums = [];
  for (let i = 0; i < existingRows.length; i++) {
    const r = existingRows[i] || [];
    const d = String(r[dateIdx] ?? '').trim();
    const c = String(r[chanIdx] ?? '').trim();
    if (d === dateSheet) dateRowNums.push(tailStart + i);
    if (d > dateSheet) laterDateRowNums.push(tailStart + i);
    if (d === dateSheet && c === channelLabel) matchingRowNums.push(tailStart + i);
  }

  let startRow;
  let existingCount = 0;

  if (matchingRowNums.length) {
    startRow = Math.min(...matchingRowNums);
    const endExisting = Math.max(...matchingRowNums);
    if (endExisting - startRow + 1 !== matchingRowNums.length) {
      throw new Error(`Refusing to rebuild interleaved ${channelLabel} rows for ${dateSheet}; resolve the non-contiguous block first.`);
    }
    existingCount = endExisting - startRow + 1;
  } else if (dateRowNums.length) {
    // Insert missing channel rows directly after existing rows for the same date.
    // This keeps multi-day catch-up runs chronological instead of appending older
    // Shopify/Etsy/Walmart rows after newer Amazon blocks.
    startRow = Math.max(...dateRowNums) + 1;
    existingCount = 0;
  } else if (laterDateRowNums.length) {
    // If the entire date is missing but newer dates are already present, insert
    // before the first newer date rather than appending at the bottom.
    startRow = Math.min(...laterDateRowNums);
    existingCount = 0;
  } else {
    // Append at end
    startRow = lastNonEmpty + 1;
    existingCount = 0;
  }

  const targetCount = rows.length;
  const growth = Math.max(0, targetCount - existingCount);

  if (growth > 0 && existingCount > 0) {
    const oldEndExisting = startRow + existingCount - 1;
    const overlapRows = vals.slice(oldEndExisting, oldEndExisting + growth);
    const wouldOverwriteLiveRows = overlapRows.some((r) => (r || []).slice(0, 4).some((x) => String(x ?? '').trim()));
    if (wouldOverwriteLiveRows) {
      await gogInsertRows(SHEET_NAME, oldEndExisting + 1, growth);
      vals.splice(oldEndExisting, 0, ...Array.from({ length: growth }, () => Array(header.length).fill('')));
    }
  }

  if (targetCount > 0 && existingCount === 0 && startRow <= lastNonEmpty) {
    const overlapRows = vals.slice(startRow - 1, startRow - 1 + targetCount);
    const wouldOverwriteLiveRows = overlapRows.some((r) => (r || []).slice(0, 4).some((x) => String(x ?? '').trim()));
    if (wouldOverwriteLiveRows) {
      await gogInsertRows(SHEET_NAME, startRow, targetCount);
      vals.splice(startRow - 1, 0, ...Array.from({ length: targetCount }, () => Array(header.length).fill('')));
    }
  }

  const writeCount = Math.max(existingCount, targetCount);
  if (writeCount === 0) {
    console.log(`No existing ${channelLabel} rows for ${dateSheet} and no Postgres rows; nothing to do.`);
    return;
  }

  const endRow = startRow + writeCount - 1;

  // Preserve NOTES if the user has typed something in the sheet.
  // We intentionally treat the sheet as user-editable for NOTES only.
  const notesIdx = headerIndex['NOTES'];
  const orderIdIdx = headerIndex[orderIdColName];
  const existingNotesByOrderId = new Map();
  if (existingCount > 0 && notesIdx != null && orderIdIdx != null) {
    const endExisting = startRow + existingCount - 1;
    const existingBlock = vals.slice(startRow - 1, startRow - 1 + existingCount);
    for (const r of existingBlock) {
      const oid = String(r?.[orderIdIdx] ?? '').trim();
      const note = String(r?.[notesIdx] ?? '').trim();
      if (oid && note) existingNotesByOrderId.set(oid, note);
    }
  }

  const values = [];
  for (let i = 0; i < writeCount; i++) {
    const sheetRowNum = startRow + i;
    if (i < targetCount) {
      const row = [...rows[i].row];

      // Units formula
      const unitsIdx = headerIndex['Units'];
      if (row[unitsIdx] === '__UNITS_FORMULA__') {
        // Units = sum across SKU quantity columns.
        // Assume SKU columns begin at E and end immediately before NOTES.
        const endSkuCol = (notesIdx != null && notesIdx > 4) ? numToCol(notesIdx) : 'CR';
        row[unitsIdx] = `=SUM(E${sheetRowNum}:${endSkuCol}${sheetRowNum})`;
      }

      // Preserve user notes if present
      const oid = String(row[orderIdIdx] ?? '').trim();
      const existingNote = existingNotesByOrderId.get(oid);
      // Preserve only real user notes; do not preserve the auto-generated unmapped marker.
      if (existingNote && !existingNote.startsWith('UNMAPPED SKU:')) row[notesIdx] = existingNote;

      values.push(row);
    } else {
      // Clear leftover rows
      values.push(Array(header.length).fill(''));
    }
  }

  const range = `${SHEET_NAME}!A${startRow}:${lastCol}${endRow}`;
  await gogSheetsUpdate(range, values);

  // Keep the in-memory snapshot fresh so later date blocks don't trigger extra reads.
  for (let i = 0; i < values.length; i++) {
    vals[startRow - 1 + i] = values[i];
  }

  console.log(`Rebuilt ${channelLabel} Orders block for ${dateSheet}: wrote ${targetCount} rows into ${range} (${existingCount ? `overwrote ${existingCount}` : 'appended'}).`);
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgresql://localhost/idgemz' });

  try {
    const colCount = await getSheetColumnCount(SHEET_NAME);
    const lastCol = numToCol(colCount);
    const vals = await gogSheetsGet(`${SHEET_NAME}!A1:${lastCol}20000`);

    // Header row at 16
    const header = vals[15];
    if (!header || header.length < 10) throw new Error('Could not read Orders header row');

    const headerIndex = {};
    header.forEach((h, i) => { headerIndex[h] = i; });

    const { amazonChannelId, shopifyChannelId } = await resolveChannelIds(pool);

    // Etsy + Walmart channel ids (optional)
    const etsyChannelId = (await pool.query(
      `SELECT id FROM public.channels WHERE platform='etsy' ORDER BY name LIMIT 1`
    )).rows?.[0]?.id;

    const walmartChannelId = (await pool.query(
      `SELECT id FROM public.channels WHERE platform='walmart' ORDER BY name LIMIT 1`
    )).rows?.[0]?.id;

    // Load per-channel SKU→sheet-header maps from Postgres product_identifiers.
    const [amazonSkuMap, shopifySkuMap, etsySkuMap, walmartSkuMap] = await Promise.all([
      loadChannelSkuMap(pool, 'amazon_sku'),
      loadChannelSkuMap(pool, 'shopify_sku'),
      loadChannelSkuMap(pool, 'etsy_sku'),
      loadChannelSkuMap(pool, 'walmart_sku'),
    ]);

    const availableChannels = [
      { platform: 'amazon', id: amazonChannelId, label: 'Amazon', skuMap: amazonSkuMap },
      { platform: 'shopify', id: shopifyChannelId, label: 'Shopify', skuMap: shopifySkuMap },
      { platform: 'etsy', id: etsyChannelId, label: 'Etsy', skuMap: etsySkuMap },
      { platform: 'walmart', id: walmartChannelId, label: 'Walmart', skuMap: walmartSkuMap }
    ].filter((c) => c.id);
    if (CHANNEL_PLATFORM && !availableChannels.some((c) => c.platform === CHANNEL_PLATFORM)) {
      throw new Error(`Unknown or unavailable CHANNEL_PLATFORM: ${CHANNEL_PLATFORM}`);
    }
    const channels = CHANNEL_PLATFORM
      ? availableChannels.filter((c) => c.platform === CHANNEL_PLATFORM)
      : availableChannels;

    // Sheet is tracked in PT day
    const nowPt = DateTime.now().setZone('America/Los_Angeles');

    const dates = [];
    if (process.env.DATE_PT) {
      dates.push(process.env.DATE_PT);
    } else {
      for (let daysAgo = 6; daysAgo >= 0; daysAgo--) {
        dates.push(nowPt.minus({ days: daysAgo }).toISODate());
      }
    }

    for (const d of dates) {
      for (const ch of channels) {
        await rebuildDateBlock({ pool, header, headerIndex, datePt: d, channel: ch, sheetState: { colCount, lastCol, vals } });
      }
    }

    await ensurePivotSourceCoversOrders({ vals });
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('postgres-sheet-orders-sync failed:', e?.stack || e);
    process.exit(1);
  });
}
