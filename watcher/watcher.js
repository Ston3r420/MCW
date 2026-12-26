require('dotenv').config();
const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const axios = require('axios');
const crypto = require('crypto');
const { startMoSApiPoller } = require('./mos-api');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const API_URL = process.env.MCW_API_URL || 'http://localhost:6974';
const API_KEY = process.env.MCW_API_KEY;
const MOS_PATH = process.env.MOS_SESSIONS_PATH || path.join(
  process.env.LOCALAPPDATA || '',
  'MarblesOnStream', 'Saved', 'SaveGames'
);
const DEBUG = process.env.DEBUG === 'true';
const MOS_API_URL = process.env.MOS_API_URL;
const MOS_API_TOKEN = process.env.MOS_API_TOKEN;

if (!API_KEY) {
  console.error('[ERROR] MCW_API_KEY is not set in .env - watcher will not be able to authenticate.');
  process.exit(1);
}

if (!fs.existsSync(MOS_PATH)) {
  console.error(`[ERROR] Marbles on Stream sessions folder not found: ${MOS_PATH}`);
  console.error('   Update MOS_SESSIONS_PATH in your .env file.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Track which files/snapshots we have already processed to avoid double submission
const processedHashes = new Set();

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

const apiClient = axios.create({
  baseURL: API_URL,
  headers: { Authorization: `Bearer ${API_KEY}` },
  timeout: 10000,
});

async function createSession(streamDate, label, hash) {
  const res = await apiClient.post('/api/sessions', {
    streamDate,
    label,
    rawDataHash: hash,
  });
  return res.data.session;
}

async function submitRace(sessionId, raceNumber, results, finishedAt) {
  const res = await apiClient.post('/api/races', {
    sessionId,
    raceNumber,
    finishedAt,
    results,
  });
  return res.data;
}

async function getExistingRaceNumbers(sessionId) {
  try {
    const res = await apiClient.get(`/api/sessions/${sessionId}`);
    return new Set((res.data.session?.races || []).map((r) => r.raceNumber));
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

/**
 * Parse the original JSON race file format.
 */
function parseMoSFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);

    if (!data.RaceResults || !Array.isArray(data.RaceResults)) {
      debug(`Skipping ${path.basename(filePath)} - no RaceResults array`);
      return null;
    }

    const races = data.RaceResults.map((race) => ({
      raceNumber: (race.RaceIndex || 0) + 1,
      finishedAt: race.Timestamp || new Date().toISOString(),
      results: (race.Participants || []).map((p) => ({
        twitchLogin: (p.PlayerName || '').toLowerCase().trim(),
        placement: p.Placement || 0,
      })).filter((r) => r.twitchLogin && r.placement > 0),
    }));

    return {
      races,
      streamDate: races[0]?.finishedAt || new Date().toISOString(),
    };
  } catch (err) {
    console.error(`[ERROR] Failed to parse ${path.basename(filePath)}:`, err.message);
    return null;
  }
}

/**
 * Small CSV parser that handles quoted fields.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) return [];

  const [header, ...data] = nonEmpty;
  return data.map((cols) =>
    Object.fromEntries(header.map((h, i) => [h.trim(), (cols[i] || '').trim()]))
  );
}

const CSV_SOURCES = [
  { file: 'LastSeasonRace.csv', summary: 'LastSeasonRaceSummary.csv' },
  { file: 'LastSeasonRoyale.csv', summary: 'LastSeasonRoyaleSummary.csv' },
];

/**
 * Parse Marbles on Stream CSV snapshots into the same shape the backend expects.
 */
function parseCsvRaceFile(filePath) {
  const filename = path.basename(filePath);
  const source = CSV_SOURCES.find((s) => s.file === filename);
  if (!source) return [];

  let rows;
  try {
    rows = parseCsv(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    console.error(`[ERROR] Failed to read ${filename}:`, err.message);
    return [];
  }

  const resultsBySnapshot = new Map();
  for (const r of rows) {
    const login = (r.Username || '').toLowerCase().trim();
    const placement = parseInt(r.Position, 10);
    if (!r.SnapshotId || !login || !Number.isFinite(placement) || placement < 1) continue;

    if (!resultsBySnapshot.has(r.SnapshotId)) resultsBySnapshot.set(r.SnapshotId, []);
    resultsBySnapshot.get(r.SnapshotId).push({ twitchLogin: login, placement });
  }

  if (resultsBySnapshot.size === 0) return [];

  const summaryMap = {};
  const summaryPath = path.join(MOS_PATH, source.summary);
  if (fs.existsSync(summaryPath)) {
    try {
      for (const s of parseCsv(fs.readFileSync(summaryPath, 'utf-8'))) {
        if (s.SnapshotId) summaryMap[s.SnapshotId] = s;
      }
    } catch (err) {
      debug(`Could not read ${source.summary}: ${err.message}`);
    }
  }

  const fallbackDate = new Date(fs.statSync(filePath).mtimeMs).toISOString();

  return Array.from(resultsBySnapshot.entries()).map(([snapshotId, results]) => {
    const meta = summaryMap[snapshotId] || {};
    const finishedAt = meta.GeneratedAtUtc || fallbackDate;
    const mode = meta.GameMode || filename.replace(/\.csv$/i, '');

    return {
      dedupeKey: `mos-${snapshotId}`,
      streamDate: finishedAt,
      label: `${mode}${meta.MapName ? ' - ' + meta.MapName : ''}`,
      races: [{
        raceNumber: 1,
        finishedAt,
        results,
      }],
    };
  });
}

function hashFile(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

async function processFile(filePath) {
  const filename = path.basename(filePath);
  let entries = [];

  if (filename.endsWith('.json')) {
    const hash = hashFile(filePath);
    if (processedHashes.has(hash)) {
      debug(`Already processed: ${filename}`);
      return;
    }

    const parsed = parseMoSFile(filePath);
    if (!parsed || parsed.races.length === 0) {
      debug(`No valid races found in ${filename}`);
      processedHashes.add(hash);
      return;
    }

    entries = [{
      dedupeKey: hash,
      streamDate: parsed.streamDate,
      label: `Session from ${filename}`,
      races: parsed.races,
    }];
  } else if (filename.endsWith('.csv')) {
    entries = parseCsvRaceFile(filePath).filter((e) => !processedHashes.has(e.dedupeKey));
    if (entries.length === 0) {
      debug(`No new snapshots in ${filename}`);
      return;
    }
  } else {
    return;
  }

  console.log(`[INFO] Processing: ${filename}`);

  for (const entry of entries) {
    try {
      const session = await createSession(entry.streamDate, entry.label, entry.dedupeKey);

      if (session.duplicate) {
        debug(`Session already exists - checking its races`);
      } else {
        console.log(`   [OK] Session created: ${session.id}`);
      }

      // Avoid re-submitting races if we retry after a network hiccup
      const existingRaces = await getExistingRaceNumbers(session.id);

      let submitted = 0;
      for (const race of entry.races) {
        if (race.results.length === 0) continue;
        if (existingRaces.has(race.raceNumber)) {
          debug(`Race ${race.raceNumber} already submitted`);
          continue;
        }

        const result = await submitRace(
          session.id,
          race.raceNumber,
          race.results,
          race.finishedAt
        );

        console.log(
          `   [OK] Race ${race.raceNumber}: ${result.processedResults} marbles ` +
          `(${result.skipped} skipped)`
        );
        submitted++;
      }

      console.log(`   [OK] Done - ${submitted} races submitted from ${filename}`);
      processedHashes.add(entry.dedupeKey);
    } catch (err) {
      if (err.response) {
        console.error(`   [ERROR] API error (${err.response.status}):`, err.response.data);
      } else {
        console.error(`   [ERROR] Network error:`, err.message);
      }
      // Do not mark as processed - retry on next file change
    }
  }
}

// ---------------------------------------------------------------------------
// Watch
// ---------------------------------------------------------------------------

function startWatcher() {
  console.log(`[INFO] Watching: ${MOS_PATH}`);
  console.log(`[INFO] Backend: ${API_URL}`);
  console.log('='.repeat(50));

  const watcher = chokidar.watch(path.join(MOS_PATH, '*.{json,csv}'), {
    persistent: true,
    ignoreInitial: false,
    awaitWriteFinish: {
      stabilityThreshold: 2000,
      pollInterval: 500,
    },
  });

  watcher
    .on('add', (filePath) => processFile(filePath))
    .on('change', (filePath) => processFile(filePath))
    .on('error', (err) => console.error('Watcher error:', err));

  console.log('MCW Watcher is running. Press Ctrl+C to stop.');
}

function debug(msg) {
  if (DEBUG) console.log(`[DEBUG] ${msg}`);
}

// ---------------------------------------------------------------------------
// Keepalive ping - prevents Render free tier from sleeping
// ---------------------------------------------------------------------------

function startKeepalive() {
  const PING_INTERVAL = 10 * 60 * 1000;
  setInterval(async () => {
    try {
      await apiClient.get('/health');
      debug('Keepalive ping sent');
    } catch {
      debug('Keepalive ping failed - backend may be down');
    }
  }, PING_INTERVAL);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

startWatcher();
startKeepalive();

startMoSApiPoller({
  baseUrl: MOS_API_URL,
  token: MOS_API_TOKEN,
  pollMs: parseInt(process.env.MOS_API_POLL_MS, 10) || 2000,
  debug,
});
