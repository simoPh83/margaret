#!/usr/bin/env node
/**
 * Applies the unit-status corrections from 2026.12.03-status-corrections.csv.
 *
 * `unit_status` is temporal — history is preserved by inserting a new row
 * (unit_id, status_code, start_date = today) rather than overwriting, matching
 * the behaviour of the PUT /api/units/{id}/status endpoint.
 *
 * Status codes (see docs/unit-status-endpoint.md):
 *   0 Mothballed | 1 Vacant | 2 Let | 3 Under Offer | 4 Under Refurbishment
 *   5 Holding Over | 6 Future Lease
 *
 * Connects to Postgres directly via DATABASE_URL in .env.local (same pattern
 * as scripts/assign-units-floor.js). Writes run in a single transaction
 * (all-or-nothing).
 *
 * Usage:
 *   node scripts/apply-status-corrections.js           # dry run (default)
 *   node scripts/apply-status-corrections.js --apply   # write changes to the db
 */
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

// Units were re-imported on 2026-12-03, so the CSV's unit_ids are stale.
// The re-import preserved row order; new id = old id + ID_OFFSET. Every row is
// still verified against property_code + unit_name before anything is written.
const ID_OFFSET = 824;

const root = path.join(__dirname, '..');
const envPath = path.join(root, '.env.local');
const csvPath = path.join(root, '2026.12.03-status-corrections.csv');
const APPLY = process.argv.includes('--apply');

/** Minimal .env parser (KEY=VALUE, ignores comments/blank lines). */
function loadEnv(file) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

/** Minimal CSV parser handling quoted fields with embedded commas/quotes. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((f) => f !== '')) rows.push(row);
  }
  return rows;
}

const STATUS_CODES = {
  mothballed: 0,
  vacant: 1,
  let: 2,
  'under offer': 3,
  'under refurbishment': 4,
  'holding over': 5,
  'future lease': 6,
};

function codeFor(statusName, rowLabel) {
  const code = STATUS_CODES[statusName.trim().toLowerCase()];
  if (code === undefined) {
    throw new Error(`Unknown status '${statusName}' in CSV row: ${rowLabel}`);
  }
  return code;
}

async function main() {
  const env = loadEnv(envPath);
  const DATABASE_URL = env.DATABASE_URL || process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    throw new Error('Missing DATABASE_URL in .env.local.');
  }

  const [header, ...lines] = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const col = Object.fromEntries(header.map((h, i) => [h.trim(), i]));
  const corrections = lines.map((cells) => ({
    csvUnitId: parseInt(cells[col.unit_id], 10),
    propertyCode: cells[col.property_code].trim(),
    unitName: cells[col.unit_name].trim(),
    label: `${cells[col.property_name]} / ${cells[col.unit_name]} (unit ${cells[col.unit_id]})`,
    oldCode: codeFor(cells[col.old_status], cells[col.unit_id]),
    newCode: codeFor(cells[col.new_status], cells[col.unit_id]),
  }));
  console.log(`Parsed ${corrections.length} corrections from the CSV.\n`);

  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();

  // Resolve the live unit for each CSV row: offset id first (fast path from
  // the 2026-12-03 re-import), falling back to property_code + unit_name.
  const { rows: units } = await client.query(
    `SELECT u.id, u.unit_name, b.property_code
     FROM units u JOIN buildings b ON b.id = u.building_id
     WHERE u.is_current`
  );
  const byId = new Map(units.map((u) => [Number(u.id), u]));
  const byKey = new Map(units.map((u) => [`${u.property_code}|${u.unit_name}`, u]));

  for (const c of corrections) {
    const direct = byId.get(c.csvUnitId);
    if (direct && direct.property_code === c.propertyCode && direct.unit_name === c.unitName) {
      c.unitId = c.csvUnitId;
      continue;
    }
    const shifted = byId.get(c.csvUnitId + ID_OFFSET);
    if (shifted && shifted.property_code === c.propertyCode && shifted.unit_name === c.unitName) {
      c.unitId = c.csvUnitId + ID_OFFSET;
      continue;
    }
    const named = byKey.get(`${c.propertyCode}|${c.unitName}`);
    if (named) {
      c.unitId = Number(named.id);
      console.log(`  REMAP ${c.label} — matched by property/name, live id ${c.unitId}`);
      continue;
    }
    c.unitId = null;
  }

  const resolved = corrections.filter((c) => c.unitId !== null);
  const unresolved = corrections.filter((c) => c.unitId === null);
  for (const c of unresolved) {
    console.log(`  SKIP  ${c.label} — no matching current unit (property_code + unit_name)`);
  }

  // Current status per unit = row with the latest start_date (ties: latest id).
  const { rows: current } = await client.query(
    `SELECT DISTINCT ON (unit_id) unit_id, status_code
     FROM unit_status
     WHERE unit_id = ANY($1)
     ORDER BY unit_id, start_date DESC, id DESC`,
    [resolved.map((c) => c.unitId)]
  );
  const currentByUnit = new Map(current.map((r) => [Number(r.unit_id), r.status_code]));

  const toApply = [];
  let already = 0;
  let mismatches = 0;
  for (const c of resolved) {
    const actual = currentByUnit.get(c.unitId);
    if (actual === c.newCode) {
      already++;
      console.log(`  SKIP  ${c.label} — already at status ${c.newCode}`);
      continue;
    }
    if (actual !== c.oldCode) {
      mismatches++;
      console.log(
        `  WARN  ${c.label} — current status is ${actual ?? 'none'}, CSV expected ${c.oldCode}; still applying ${c.newCode}`
      );
    } else {
      console.log(`  SET   ${c.label} — ${c.oldCode} -> ${c.newCode}`);
    }
    toApply.push(c);
  }
  console.log(
    `\nTo apply: ${toApply.length} (${mismatches} with mismatched current status), ` +
      `${already} already correct, ${unresolved.length} unresolved.`
  );

  if (!APPLY) {
    console.log('\nDry run only — re-run with --apply to write these changes.');
    await client.end();
    return;
  }

  await client.query('BEGIN');
  try {
    for (const c of toApply) {
      await client.query(
        'INSERT INTO unit_status (unit_id, status_code, start_date) VALUES ($1, $2, CURRENT_DATE)',
        [c.unitId, c.newCode]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error(`Update failed — rolled back, nothing was written. Cause: ${err.message}`);
  }
  console.log(`\nDone — inserted ${toApply.length} new unit_status rows (start_date = today).`);
  await client.end();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
