import 'dotenv/config';
import bcrypt from 'bcryptjs';
import compression from 'compression';
import cors from 'cors';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { fileURLToPath } from 'node:url';
import { auditActions, clientSource, writeAudit } from './audit.js';
import { publicUser, requireAuth, requireOwner, signUser } from './auth.js';
import { initDb, pool } from './db.js';
import { officialPartyName } from './partyName.js';
import { parseEtRr, toIsoDate } from './parseReceipt.js';
import { buildSets, sharedWagonsOf, wagonSets } from './sets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const storageRoot = path.resolve(__dirname, '../storage/pdfs');
const pendingRoot = path.resolve(__dirname, '../storage/pending');
fs.mkdirSync(storageRoot, { recursive: true });
fs.mkdirSync(pendingRoot, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    const type = (file.mimetype || '').toLowerCase();
    const namedPdf = name.endsWith('.pdf');
    const typedPdf = type === 'application/pdf' || type === 'application/x-pdf';
    const unnamed = !type || type === 'application/octet-stream' || type === 'binary/octet-stream';
    if (namedPdf || typedPdf || unnamed) return cb(null, true);
    const error = new Error('Upload a PDF file.');
    error.status = 400;
    return cb(error);
  },
});

const receiptSelect = `
  SELECT
    r.id,
    r.rr_no,
    to_char(r.rr_date, 'DD-MM-YYYY') AS rr_date,
    r.fnr,
    r.station_from,
    r.station_to,
    r.commodity_description,
    r.consignor_code,
    r.consignee_code,
    r.party_name,
    r.shed_no,
    r.file_name,
    r.file_path,
    r.file_hash,
    r.status,
    r.closed_at,
    r.started_at,
    r.uploaded_at,
    r.submitted_at,
    r.uploaded_by,
    u.name AS uploader_name,
    u.username AS uploader_username,
    u.role AS uploader_role,
    (SELECT COUNT(*)::int FROM wagons w WHERE w.receipt_id = r.id) AS wagon_count
  FROM receipts r
  JOIN users u ON u.id = r.uploaded_by
`;

async function savedPartyName(typed) {
  const result = await pool.query(`SELECT name FROM parties WHERE status = 'ACTIVE' ORDER BY name`);
  return officialPartyName(typed, result.rows.map((row) => row.name));
}

function mapReceipt(row, wagons, sets) {
  const receipt = {
    id: row.id,
    rrNo: row.rr_no,
    rrDate: row.rr_date,
    fnr: row.fnr,
    stationFrom: row.station_from,
    stationTo: row.station_to,
    commodityDescription: row.commodity_description,
    consignorCode: row.consignor_code,
    consigneeCode: row.consignee_code,
    partyName: row.party_name || '',
    shedNo: row.shed_no || '',
    fileName: row.file_name,
    status: row.status,
    closed: Boolean(row.closed_at),
    started: Boolean(row.started_at),
    active: Boolean(row.started_at) && !row.closed_at,
    uploadedAt: row.uploaded_at,
    submittedAt: row.submitted_at,
    uploadedBy: {
      id: row.uploaded_by,
      name: row.uploader_name,
      username: row.uploader_username,
      role: row.uploader_role,
    },
    wagonCount: row.wagon_count,
    rrLine: `RR No: ${row.rr_no} RR Date: ${row.rr_date || ''} FNR: ${row.fnr || ''} Station From: ${row.station_from || ''} Station To: ${row.station_to || ''}`.replace(/\s+/g, ' ').trim(),
    commodityLine: `Commodity Description: ${row.commodity_description || ''}`,
  };
  if (wagons) receipt.wagons = wagons;
  if (sets) receipt.sets = sets;
  return receipt;
}

function mapWagon(row) {
  return {
    id: row.id,
    sno: row.sno,
    owningRly: row.owning_rly,
    wagonType: row.wagon_type,
    wagonNo: row.wagon_no,
    articleCount: row.article_count,
    balanceBags: row.balance_bags !== undefined ? row.balance_bags : row.article_count,
    shedNo: row.shed_no || '',
  };
}

/**
 * A wagon's set no can hold one set ("3") or several sets sharing the wagon ("1,2").
 * Stored normalised: numbers 1-18, no repeats, sorted, comma separated.
 * Shared wagons are one pool of bags: trucks take from it under any of its sets.
 */
function normalizeSets(value) {
  const numbers = String(value ?? '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  if (!numbers.length || numbers.some((n) => !Number.isInteger(n) || n < 1 || n > 18)) return '';
  return [...new Set(numbers)].sort((a, b) => a - b).join(',');
}


function wagonInSet(shedNo, setNo) {
  if (setNo == null) return !wagonSets(shedNo).length;
  return wagonSets(shedNo).includes(String(setNo));
}

/** RR-level bags from its sets, counting each wagon once (a shared wagon is listed under several sets). */
function rrBagTotals(sets) {
  const wagons = new Map();
  for (const set of sets || []) {
    for (const wagon of set.wagons || []) wagons.set(wagon.id, wagon);
  }
  let totalBags = 0;
  let balanceBags = 0;
  for (const wagon of wagons.values()) {
    totalBags += Number(wagon.articleCount || 0);
    balanceBags += Number(wagon.balanceBags || 0);
  }
  return { totalBags, balanceBags, bagsTaken: totalBags - balanceBags };
}

async function setsByReceipt(receiptIds) {
  const ids = [...new Set(receiptIds.map(Number).filter(Boolean))];
  const grouped = new Map();
  if (!ids.length) return grouped;
  const [wagonResult, takenResult] = await Promise.all([
    pool.query(
      `SELECT w.id, w.receipt_id, w.shed_no, w.wagon_no, w.sno, w.article_count
       FROM wagons w
       WHERE w.receipt_id = ANY($1::int[])
       ORDER BY w.receipt_id, w.sno`,
      [ids]
    ),
    pool.query(
      `SELECT l.wagon_id, l.set_no, SUM(l.bags)::int AS bags
       FROM loads l
       JOIN wagons w ON w.id = l.wagon_id
       WHERE w.receipt_id = ANY($1::int[])
       GROUP BY l.wagon_id, l.set_no`,
      [ids]
    ),
  ]);
  for (const id of ids) {
    const wagonRows = wagonResult.rows.filter((row) => row.receipt_id === id);
    if (!wagonRows.length) continue;
    const wagonIds = new Set(wagonRows.map((row) => row.id));
    grouped.set(id, buildSets(wagonRows, takenResult.rows.filter((row) => wagonIds.has(row.wagon_id))));
  }
  return grouped;
}

async function setsFor(receiptId) {
  const grouped = await setsByReceipt([receiptId]);
  return grouped.get(Number(receiptId)) || [];
}

async function wagonsFor(receiptId) {
  const result = await pool.query(
    `SELECT w.id, w.sno, w.owning_rly, w.wagon_type, w.wagon_no,
            w.article_count,
            (w.article_count - COALESCE(SUM(l.bags), 0))::int AS balance_bags, -- negative when over-taken
            w.shed_no
     FROM wagons w
     LEFT JOIN loads l ON l.wagon_id = w.id
     WHERE w.receipt_id = $1
     GROUP BY w.id
     ORDER BY w.sno`,
    [receiptId]
  );
  return result.rows.map(mapWagon);
}

function rrLineKey(fields) {
  return `RR No: ${fields.rrNo || ''} RR Date: ${fields.rrDate || ''} FNR: ${fields.fnr || ''} Station From: ${fields.stationFrom || ''} Station To: ${fields.stationTo || ''}`
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

/** An RR is a duplicate when its full RR line (RR No, RR Date, FNR, Station From, Station To) matches a saved RR. */
async function findDuplicateLine(parsed) {
  const result = await pool.query(`${receiptSelect} WHERE UPPER(TRIM(r.rr_no)) = UPPER(TRIM($1))`, [parsed.rrNo]);
  const wanted = rrLineKey({ ...parsed, rrDate: String(parsed.rrDate || '').replace(/[/.]/g, '-') });
  const row = result.rows.find((item) => rrLineKey({
    rrNo: item.rr_no,
    rrDate: item.rr_date,
    fnr: item.fnr,
    stationFrom: item.station_from,
    stationTo: item.station_to,
  }) === wanted);
  return row || null;
}

function duplicateRrMessage(row) {
  const when = new Date(row.uploaded_at).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return `Duplicate RR. RR No ${row.rr_no} with the same RR line is already uploaded (${when} by ${row.uploader_name}). The same RR cannot be uploaded again.`;
}

async function findDuplicate(fileHash, rrNo) {
  const result = await pool.query(
    `${receiptSelect} WHERE r.file_hash = $1 OR r.rr_no = $2 LIMIT 1`,
    [fileHash, rrNo]
  );
  if (result.rowCount) {
    const row = result.rows[0];
    return {
      receiptId: row.id,
      reason: row.file_hash === fileHash ? 'file' : 'rr',
      rrNo: row.rr_no,
      uploadedAt: row.uploaded_at,
      uploadedBy: row.uploader_name,
      status: row.status,
    };
  }
  const master = await pool.query(
    `SELECT m.file_hash, m.rr_no, m.uploaded_at, u.name AS uploader_name
     FROM rr_masters m
     JOIN users u ON u.id = m.uploaded_by
     WHERE m.file_hash = $1 OR ($2 <> '' AND m.rr_no = $2)
     LIMIT 1`,
    [fileHash, rrNo || '']
  );
  if (master.rowCount) {
    const row = master.rows[0];
    return {
      reason: row.file_hash === fileHash ? 'file' : 'rr',
      rrNo: row.rr_no,
      uploadedAt: row.uploaded_at,
      uploadedBy: row.uploader_name,
    };
  }
  const stored = await pool.query(
    `SELECT p.file_hash, p.rr_no, p.uploaded_at, u.name AS uploader_name
     FROM uploaded_pdfs p
     JOIN users u ON u.id = p.uploaded_by
     WHERE p.receipt_id IS NOT NULL
       AND (p.file_hash = $1 OR ($2 <> '' AND p.rr_no = $2))
     LIMIT 1`,
    [fileHash, rrNo || '']
  );
  if (!stored.rowCount) return null;
  const row = stored.rows[0];
  return {
    reason: row.file_hash === fileHash ? 'file' : 'rr',
    rrNo: row.rr_no,
    uploadedAt: row.uploaded_at,
    uploadedBy: row.uploader_name,
  };
}

async function findPreviousUpload(fileHash, rrNo) {
  const stored = await pool.query(
    `SELECT p.file_hash, p.rr_no, p.uploaded_at, u.name AS uploader_name
     FROM uploaded_pdfs p
     JOIN users u ON u.id = p.uploaded_by
     WHERE p.file_hash = $1 OR ($2 <> '' AND p.rr_no = $2)
     ORDER BY p.uploaded_at
     LIMIT 1`,
    [fileHash, rrNo || '']
  );
  if (!stored.rowCount) return null;
  const row = stored.rows[0];
  return {
    reason: row.file_hash === fileHash ? 'file' : 'rr',
    rrNo: row.rr_no,
    uploadedAt: row.uploaded_at,
    uploadedBy: row.uploader_name,
  };
}

function duplicateMessage(duplicate) {
  const when = new Date(duplicate.uploadedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const reason = duplicate.reason === 'file'
    ? 'This PDF is already uploaded.'
    : `RR No ${duplicate.rrNo} is already uploaded.`;
  return `${reason} ${duplicate.uploadedBy} uploaded it on ${when}.`;
}

function readPending(pendingId, userId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(pendingId || ''))) return null;
  const metaPath = path.join(pendingRoot, `${pendingId}.json`);
  const pdfPath = path.join(pendingRoot, `${pendingId}.pdf`);
  if (!fs.existsSync(metaPath) || !fs.existsSync(pdfPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (meta.userId !== userId) return null;
  return { meta, pdfPath, metaPath };
}

function removePending(pendingId) {
  fs.rmSync(path.join(pendingRoot, `${pendingId}.pdf`), { force: true });
  fs.rmSync(path.join(pendingRoot, `${pendingId}.json`), { force: true });
}

function safeResolve(relativePath) {
  const root = path.resolve(storageRoot);
  const full = path.resolve(storageRoot, relativePath);
  if (!full.startsWith(root)) return null;
  return full;
}

const app = express();
app.use(cors());
// Gzip JSON responses: lists repeat a lot of set/wagon data, so they shrink several times over.
app.use(compression());
app.use((req, _res, next) => {
  console.log(`${req.method} ${req.url} from ${req.socket.remoteAddress}`);
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(auditActions);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'Goods Shed' });
});

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });
    const result = await pool.query(
      'SELECT id, name, username, password_hash, role FROM users WHERE username = $1',
      [username]
    );
    const user = result.rows[0];
    const source = clientSource(req);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      await writeAudit({
        userName: username || 'Unknown',
        userRole: 'unknown',
        source,
        action: 'Failed sign-in',
        detail: username ? `Username ${username}` : '',
      });
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    await writeAudit({
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      source,
      action: 'Signed in',
      detail: `Username ${user.username}`,
    });
    res.json({ token: signUser(user), user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/logout', requireAuth, (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/auth/password', requireAuth, async (req, res, next) => {
  try {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'The new password needs at least 6 characters.' });
    }
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!result.rowCount) return res.status(401).json({ error: 'Login required.' });
    if (!(await bcrypt.compare(currentPassword, result.rows[0].password_hash))) {
      return res.status(400).json({ error: 'The current password is wrong.' });
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, req.user.id]);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/audit-logs', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, user_name, user_role, source, action, detail, created_at
       FROM audit_logs
       ORDER BY created_at DESC
       LIMIT 400`
    );
    res.json({
      logs: result.rows.map((row) => ({
        id: row.id,
        name: row.user_name,
        role: row.user_role,
        source: row.source,
        action: row.action,
        detail: row.detail || '',
        at: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/me', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id, name, username, role FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!result.rowCount) return res.status(401).json({ error: 'Login required.' });
    res.json({ user: publicUser(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/dashboard', requireAuth, async (req, res, next) => {
  try {
    const stats = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted_count,
         COUNT(*) FILTER (WHERE status = 'draft')::int AS draft_count,
         COUNT(*) FILTER (
           WHERE (uploaded_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
         )::int AS today_count,
         COUNT(*) FILTER (WHERE uploaded_by = $1)::int AS mine_count,
         COALESCE(SUM((SELECT COUNT(*) FROM wagons w WHERE w.receipt_id = receipts.id)) FILTER (WHERE status = 'submitted'), 0)::int AS wagon_count
       FROM receipts`,
      [req.user.id]
    );
    const recent = await pool.query(`${receiptSelect} ORDER BY r.uploaded_at DESC LIMIT 8`);
    const managers = req.user.role === 'owner'
      ? await pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE role = 'manager'`)
      : { rows: [{ count: 0 }] };
    res.json({
      role: req.user.role,
      stats: {
        ...stats.rows[0],
        managerCount: managers.rows[0].count,
      },
      recent: recent.rows.map((row) => mapReceipt(row)),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/users', requireAuth, requireOwner, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.name, u.username, u.role, u.created_at,
              COUNT(r.id)::int AS receipt_count
       FROM users u
       LEFT JOIN receipts r ON r.uploaded_by = u.id
       GROUP BY u.id
       ORDER BY u.created_at`
    );
    res.json({ users: result.rows });
  } catch (error) {
    next(error);
  }
});

app.post('/api/users', requireAuth, requireOwner, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!name || !username || password.length < 6) {
      return res.status(400).json({ error: 'Name, username, and a password of at least 6 characters are required.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (name, username, password_hash, role)
       VALUES ($1, $2, $3, 'manager')
       RETURNING id, name, username, role, created_at`,
      [name, username, passwordHash]
    );
    res.status(201).json({ user: { ...result.rows[0], receipt_count: 0 } });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That username is already used.' });
    }
    next(error);
  }
});

app.delete('/api/users/:id', requireAuth, requireOwner, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own login.' });
    const user = await pool.query('SELECT id, role FROM users WHERE id = $1', [id]);
    if (!user.rowCount) return res.status(404).json({ error: 'User not found.' });
    if (user.rows[0].role === 'owner') return res.status(400).json({ error: 'The admin login cannot be removed.' });
    const receipts = await pool.query('SELECT id FROM receipts WHERE uploaded_by = $1 LIMIT 1', [id]);
    if (receipts.rowCount) {
      return res.status(400).json({ error: 'This manager has uploaded receipts and cannot be removed.' });
    }
    await pool.query('DELETE FROM users WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/** RR register entries: totals, bags taken, balance, set-wise bags and the vehicles that took bags. */
async function registerEntries(rows) {
  const ids = rows.map((row) => row.id);
  const [sets, vehicles] = ids.length
    ? await Promise.all([
      setsByReceipt(ids),
      pool.query(
        `SELECT t.id AS truck_id, t.receipt_id, t.sno, t.trip, t.truck_no, l.bags, l.set_no,
                w.wagon_no, COALESCE(u.name, '') AS delivery_to
         FROM trucks t
         JOIN loads l ON l.truck_id = t.id
         LEFT JOIN wagons w ON w.id = l.wagon_id
         LEFT JOIN party_units u ON u.id = t.unit_id
         WHERE t.receipt_id = ANY($1)
         ORDER BY t.receipt_id, t.sno, l.id`,
        [ids]
      ),
    ])
    : [new Map(), { rows: [] }];
  const vehiclesById = new Map();
  for (const row of vehicles.rows) {
    if (!vehiclesById.has(row.receipt_id)) vehiclesById.set(row.receipt_id, []);
    vehiclesById.get(row.receipt_id).push({
      truckId: row.truck_id,
      sno: row.sno,
      trip: Number(row.trip) || 1,
      truckNo: row.truck_no,
      bags: Number(row.bags) || 0,
      setNo: row.set_no,
      wagonNo: row.wagon_no || '',
      deliveryTo: row.delivery_to,
    });
  }
  return rows.map((row) => {
    const taken = vehiclesById.get(row.id) || [];
    const setList = (sets.get(row.id) || []).map((set) => {
      const underSet = taken.filter((item) => String(item.setNo) === String(set.setNo));
      return {
        setNo: set.setNo,
        // The set's own wagons only (shared wagons are separate, in sharedWagons).
        totalBags: Number(set.totalBags) || 0,
        bagsTaken: Number(set.bagsTaken) || 0,
        balanceBags: Number(set.balanceBags) || 0,
        // Taken under this set from a shared wagon: reduces the shared wagon, not this set.
        sharedTaken: Number(set.sharedTaken) || 0,
        vehicleCount: new Set(underSet.map((item) => item.truckId)).size,
        shared: (set.wagons || []).some((wagon) => wagon.shared),
        sharedWith: [...new Set((set.wagons || []).filter((wagon) => wagon.shared).flatMap((wagon) => wagon.setNos))]
          .filter((no) => no !== String(set.setNo)),
      };
    });
    // Each wagon once, even when shared by two sets.
    const { totalBags } = rrBagTotals(sets.get(row.id) || []);
    const bagsTaken = taken.reduce((sum, item) => sum + item.bags, 0);
    return {
      ...mapReceipt(row),
      totalBags,
      bagsTaken,
      balanceBags: totalBags - bagsTaken,
      vehicleCount: new Set(taken.map((item) => item.truckId)).size,
      sets: setList,
      // Shared wagons kept separately: their own total, taken (by set) and balance.
      sharedWagons: sharedWagonsOf(sets.get(row.id) || []),
      vehicles: taken,
    };
  });
}

app.get('/api/receipts', requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const params = [];
    let where = '';
    if (q) {
      params.push(`%${q}%`);
      where = `WHERE r.rr_no ILIKE $1 OR r.fnr ILIKE $1 OR r.party_name ILIKE $1
        OR r.commodity_description ILIKE $1 OR r.station_from ILIKE $1 OR r.station_to ILIKE $1
        OR u.name ILIKE $1`;
    }
    const result = await pool.query(`${receiptSelect} ${where} ORDER BY r.uploaded_at DESC LIMIT 300`, params);
    res.json({ receipts: await registerEntries(result.rows) });
  } catch (error) {
    next(error);
  }
});

async function closeReport(id, mark) {
  const receipt = await pool.query(`${receiptSelect} WHERE r.id = $1`, [id]);
  if (!receipt.rowCount) return null;
  const row = receipt.rows[0];
  if (mark) {
    if (row.status !== 'submitted') {
      const error = new Error('Submit the receipt before closing it.');
      error.status = 400;
      throw error;
    }
    await pool.query('UPDATE receipts SET closed_at = COALESCE(closed_at, NOW()) WHERE id = $1', [id]);
  }
  const trucks = await pool.query(
    `SELECT t.id AS truck_id, t.sno, t.trip, t.truck_no, l.bags, l.set_no, w.wagon_no, COALESCE(u.name, '') AS delivery_to
     FROM trucks t
     JOIN loads l ON l.truck_id = t.id
     LEFT JOIN wagons w ON w.id = l.wagon_id
     LEFT JOIN party_units u ON u.id = t.unit_id
     WHERE t.receipt_id = $1
     ORDER BY t.sno, l.id`,
    [id]
  );
  const bagsTaken = trucks.rows.reduce((sum, item) => sum + Number(item.bags || 0), 0);
  // Tally: RR bags (each wagon once, shared wagons too) = bags taken + balance left.
  const { totalBags, balanceBags } = rrBagTotals(await setsFor(id));
  const missing = await pool.query(
    `SELECT t.sno, t.trip, t.truck_no
     FROM trucks t
     LEFT JOIN loads l ON l.truck_id = t.id
     WHERE t.receipt_id = $1 AND l.id IS NULL
     ORDER BY t.sno`,
    [id]
  );
  return {
    id: row.id,
    rrNo: row.rr_no,
    rrDate: row.rr_date || '',
    fnr: row.fnr || '',
    stationFrom: row.station_from || '',
    stationTo: row.station_to || '',
    rrLine: `RR No: ${row.rr_no} RR Date: ${row.rr_date || ''} FNR: ${row.fnr || ''} Station From: ${row.station_from || ''} Station To: ${row.station_to || ''}`.replace(/\s+/g, ' ').trim(),
    commodity: row.commodity_description || '',
    partyName: row.party_name || '',
    closed: mark || Boolean(row.closed_at),
    totalBagsTaken: bagsTaken,
    trucksTaken: new Set(trucks.rows.map((item) => item.truck_id)).size,
    totalBags,
    balanceBags,
    tallyOk: totalBags === bagsTaken + balanceBags,
    missingLoads: missing.rows.map((item) => ({ sno: item.sno, trip: Number(item.trip) || 1, truckNo: item.truck_no })),
    trucks: trucks.rows.map((item) => ({
      sno: item.sno,
      trip: Number(item.trip) || 1,
      truckNo: item.truck_no,
      bags: item.bags,
      setNo: item.set_no,
      wagonNo: item.wagon_no || '',
      deliveryTo: item.delivery_to,
    })),
  };
}

app.get('/api/receipts/:id/close', requireAuth, async (req, res, next) => {
  try {
    const close = await closeReport(req.params.id, false);
    if (!close) return res.status(404).json({ error: 'Receipt not found.' });
    res.json({ close });
  } catch (error) {
    next(error);
  }
});

app.post('/api/receipts/:id/close', requireAuth, async (req, res, next) => {
  try {
    const close = await closeReport(req.params.id, true);
    if (!close) return res.status(404).json({ error: 'Receipt not found.' });
    res.json({ close });
  } catch (error) {
    next(error);
  }
});

app.post('/api/receipts/:id/start', requireAuth, async (req, res, next) => {
  try {
    const existing = await pool.query('SELECT id, status, started_at, closed_at FROM receipts WHERE id = $1', [req.params.id]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const row = existing.rows[0];
    if (row.status !== 'submitted') return res.status(400).json({ error: 'Save the RR before starting it.' });
    if (row.closed_at) return res.status(400).json({ error: 'This RR is closed.' });
    if (!row.started_at) {
      const active = await pool.query(`SELECT COUNT(*)::int AS count FROM receipts WHERE status = 'submitted' AND started_at IS NOT NULL AND closed_at IS NULL`);
      if (active.rows[0].count >= 2) return res.status(400).json({ error: 'Two RRs are already active. Close one before starting another.' });
      await pool.query('UPDATE receipts SET started_at = NOW() WHERE id = $1', [req.params.id]);
    }
    const result = await pool.query(`${receiptSelect} WHERE r.id = $1`, [req.params.id]);
    res.json({ receipt: mapReceipt(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/receipts/:id/open', requireAuth, async (req, res, next) => {
  try {
    const existing = await pool.query('SELECT id, status FROM receipts WHERE id = $1', [req.params.id]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    if (existing.rows[0].status !== 'submitted') return res.status(400).json({ error: 'Submit the receipt before opening it.' });
    await pool.query('UPDATE receipts SET closed_at = NULL WHERE id = $1', [req.params.id]);
    const result = await pool.query(`${receiptSelect} WHERE r.id = $1`, [req.params.id]);
    res.json({ receipt: mapReceipt(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/receipts/:id', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(`${receiptSelect} WHERE r.id = $1`, [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const wagons = await wagonsFor(result.rows[0].id);
    const sets = await setsFor(result.rows[0].id);
    res.json({ receipt: mapReceipt(result.rows[0], wagons, sets) });
  } catch (error) {
    next(error);
  }
});

/** One RR's summary: trucks that took bags, total bags, bags taken, balance, set-wise and vehicles. */
app.get('/api/receipts/:id/summary', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(`${receiptSelect} WHERE r.id = $1`, [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const [summary] = await registerEntries(result.rows);
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

app.get('/api/receipts/:id/file', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT file_name, file_path FROM receipts WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const full = safeResolve(result.rows[0].file_path);
    if (!full || !fs.existsSync(full)) return res.status(404).json({ error: 'Stored PDF was not found.' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${result.rows[0].file_name.replace(/"/g, '')}"`);
    fs.createReadStream(full).pipe(res);
  } catch (error) {
    next(error);
  }
});

app.post('/api/receipts/upload', requireAuth, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose a PDF to upload.' });
    if (!req.file.buffer.subarray(0, 5).toString().includes('%PDF')) {
      return res.status(400).json({ error: 'That file is not a valid PDF.' });
    }

    const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const parsed = await parseEtRr(req.file.buffer);
    const duplicate = await findDuplicateLine(parsed);
    if (duplicate) return res.status(409).json({ error: duplicateRrMessage(duplicate) });
    const pendingId = crypto.randomUUID();
    const originalName = req.file.originalname || `${parsed.rrNo}.pdf`;
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const dir = path.join(storageRoot, day);
    fs.mkdirSync(dir, { recursive: true });
    const relative = `${day}/upload-${pendingId}.pdf`;
    fs.writeFileSync(path.join(dir, `upload-${pendingId}.pdf`), req.file.buffer);
    const stored = await pool.query(
      `INSERT INTO uploaded_pdfs (file_name, file_path, file_hash, rr_no, uploaded_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [originalName, relative, fileHash, parsed.rrNo, req.user.id]
    );
    fs.writeFileSync(path.join(pendingRoot, `${pendingId}.pdf`), req.file.buffer);
    fs.writeFileSync(path.join(pendingRoot, `${pendingId}.json`), JSON.stringify({
      userId: req.user.id,
      hash: fileHash,
      originalName,
      parsed,
      uploadedPdfId: stored.rows[0].id,
    }));
    res.status(201).json({
      receipt: {
        pendingId,
        rrNo: parsed.rrNo,
        rrDate: parsed.rrDate,
        fnr: parsed.fnr,
        stationFrom: parsed.stationFrom,
        stationTo: parsed.stationTo,
        commodityDescription: parsed.commodityDescription,
        rrLine: parsed.rrLine,
        commodityLine: parsed.commodityLine,
        partyName: '',
        status: 'preview',
        wagonCount: parsed.check?.expectedWagons ?? parsed.wagons.length,
        // Wagons read vs the RR's own wagon count and total bags (see rrCheck.js).
        check: parsed.check || null,
        wagons: parsed.wagons.map((wagon) => ({ ...wagon, id: wagon.sno })),
      },
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/receipts/submit', requireAuth, async (req, res, next) => {
  let movedTo = null;
  try {
    const pending = readPending(req.body.pendingId, req.user.id);
    if (!pending) return res.status(400).json({ error: 'Upload the PDF again, then enter the set no.' });

    // A wagon list that does not match the RR's own figures is never saved without the user confirming it.
    const check = pending.meta.parsed.check;
    if (check && !check.ok && !req.body.confirmMismatch) {
      return res.status(409).json({
        error: `The wagon list read from the PDF does not match the RR. ${check.problems.join(' ')} Check it against the PDF and confirm to save anyway.`,
        check,
      });
    }

    const draft = Boolean(req.body.draft);
    const partyName = String(req.body.partyName || '').trim() ? await savedPartyName(req.body.partyName) : '';
    const sheds = Array.isArray(req.body.sheds) ? req.body.sheds : [];
    const shedBySno = new Map(sheds.map((item) => [Number(item.sno ?? item.id), String(item.shedNo || '').trim()]));
    if (!draft) {
      if (!partyName) return res.status(400).json({ error: 'Enter the party name.' });
      if (pending.meta.parsed.wagons.some((wagon) => !shedBySno.get(wagon.sno))) {
        return res.status(400).json({ error: 'Enter the set no for each wagon.' });
      }
    }

    const duplicate = await findDuplicateLine(pending.meta.parsed);
    if (duplicate) {
      removePending(req.body.pendingId);
      return res.status(409).json({ error: duplicateRrMessage(duplicate) });
    }

    const parsed = pending.meta.parsed;
    // Material name read from the PDF can be corrected before saving.
    const editedCommodity = String(req.body.commodityDescription ?? '').trim();
    const commodityDescription = editedCommodity || parsed.commodityDescription;
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const dir = path.join(storageRoot, day);
    fs.mkdirSync(dir, { recursive: true });
    const storedName = `${parsed.rrNo}-${req.body.pendingId}.pdf`;
    const relative = `${day}/${storedName}`;
    movedTo = path.join(dir, storedName);
    fs.renameSync(pending.pdfPath, movedTo);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO receipts (
           rr_no, rr_date, fnr, station_from, station_to, commodity_description,
           consignor_code, consignee_code, party_name, file_name, file_path, file_hash,
           status, submitted_at, uploaded_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$14,
                   CASE WHEN $14 = 'submitted' THEN NOW() END, $13)
         RETURNING id`,
        [
          parsed.rrNo,
          toIsoDate(parsed.rrDate),
          parsed.fnr,
          parsed.stationFrom,
          parsed.stationTo,
          commodityDescription,
          parsed.consignorCode,
          parsed.consigneeCode,
          partyName || null,
          pending.meta.originalName,
          relative,
          pending.meta.hash,
          req.user.id,
          draft ? 'draft' : 'submitted',
        ]
      );
      const receiptId = inserted.rows[0].id;
      for (const wagon of parsed.wagons) {
        await client.query(
          `INSERT INTO wagons (receipt_id, sno, owning_rly, wagon_type, wagon_no, article_count, shed_no)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [receiptId, wagon.sno, wagon.owningRly, wagon.wagonType, wagon.wagonNo, wagon.articleCount, shedBySno.get(wagon.sno) || null]
        );
      }
      await client.query(
        `INSERT INTO rr_masters (file_name, file_path, file_hash, rr_no, uploaded_by, receipt_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (file_hash) DO UPDATE SET receipt_id = COALESCE(rr_masters.receipt_id, EXCLUDED.receipt_id)`,
        [pending.meta.originalName, relative, pending.meta.hash, parsed.rrNo, req.user.id, receiptId]
      );
      if (pending.meta.uploadedPdfId) {
        await client.query('UPDATE uploaded_pdfs SET receipt_id = $1 WHERE id = $2', [receiptId, pending.meta.uploadedPdfId]);
      }
      await client.query('COMMIT');
      fs.rmSync(pending.metaPath, { force: true });
      const saved = await pool.query(`${receiptSelect} WHERE r.id = $1`, [receiptId]);
      res.status(201).json({ receipt: mapReceipt(saved.rows[0], await wagonsFor(receiptId), await setsFor(receiptId)) });
    } catch (error) {
      await client.query('ROLLBACK');
      if (movedTo) fs.rmSync(movedTo, { force: true });
      if (error.code === '23505') {
        removePending(req.body.pendingId);
        return res.status(409).json({ error: 'This PDF is already uploaded.' });
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

/** Edit the material (commodity) name of a saved RR. */
app.post('/api/receipts/:id/commodity', requireAuth, async (req, res, next) => {
  try {
    const commodity = String(req.body.commodityDescription ?? '').trim();
    if (!commodity) return res.status(400).json({ error: 'Enter the material name.' });
    const updated = await pool.query(
      'UPDATE receipts SET commodity_description = $1 WHERE id = $2 RETURNING id',
      [commodity, req.params.id]
    );
    if (!updated.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const saved = await pool.query(`${receiptSelect} WHERE r.id = $1`, [req.params.id]);
    res.json({ receipt: mapReceipt(saved.rows[0], await wagonsFor(req.params.id), await setsFor(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

/**
 * Delete an RR with its wagons, trucks and loads.
 * Uploaded PDF history and RR Master keep their rows (receipt link set to empty), so the same PDF can be uploaded again.
 */
app.delete('/api/receipts/:id', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const found = await client.query(
      `SELECT r.id, r.rr_no, r.party_name, r.closed_at,
              (SELECT COUNT(*)::int FROM trucks t WHERE t.receipt_id = r.id) AS truck_count,
              (SELECT COALESCE(SUM(l.bags), 0)::int FROM loads l JOIN trucks t ON t.id = l.truck_id WHERE t.receipt_id = r.id) AS bags
       FROM receipts r WHERE r.id = $1`,
      [id]
    );
    if (!found.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const rr = found.rows[0];
    if (rr.closed_at) return res.status(400).json({ error: 'This RR is closed. Reopen the RR before deleting it.' });

    await client.query('BEGIN');
    await client.query(
      `DELETE FROM loads
       WHERE truck_id IN (SELECT id FROM trucks WHERE receipt_id = $1)
          OR wagon_id IN (SELECT id FROM wagons WHERE receipt_id = $1)`,
      [id]
    );
    await client.query('DELETE FROM trucks WHERE receipt_id = $1', [id]);
    await client.query('DELETE FROM receipts WHERE id = $1', [id]); // wagons go with it (ON DELETE CASCADE)
    await client.query('COMMIT');

    await writeAudit({
      userId: req.user.id,
      userName: req.user.name,
      userRole: req.user.role,
      source: clientSource(req),
      action: 'Deleted an RR',
      detail: `RR ${rr.rr_no}${rr.party_name ? `, party ${rr.party_name}` : ''}${rr.truck_count ? `, with ${rr.truck_count} truck(s) and ${rr.bags} bags loaded` : ''}`,
    });
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.post('/api/receipts/:id/submit', requireAuth, async (req, res, next) => {
  try {
    const existing = await pool.query('SELECT id, uploaded_by, status FROM receipts WHERE id = $1', [req.params.id]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const receipt = existing.rows[0];
    const partyName = await savedPartyName(req.body.partyName);
    const sheds = Array.isArray(req.body.sheds) ? req.body.sheds : [];
    if (!partyName) return res.status(400).json({ error: 'Enter the party name.' });

    const wagons = await pool.query('SELECT id FROM wagons WHERE receipt_id = $1 ORDER BY sno', [receipt.id]);
    // "3" = one set; "1,2" = wagon shared by set 1 and set 2. Saved as sorted numbers 1-18.
    const shedById = new Map(sheds.map((item) => [Number(item.id), normalizeSets(item.shedNo)]));
    if (wagons.rows.some((wagon) => !shedById.get(wagon.id))) {
      return res.status(400).json({ error: 'Enter the set no for each wagon: a number from 1 to 18, or two sets like 1,2.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const wagon of wagons.rows) {
        await client.query('UPDATE wagons SET shed_no = $1 WHERE id = $2', [shedById.get(wagon.id), wagon.id]);
      }
      // Loads already taken from a wagon follow it to its new set number.
      await client.query(
        `UPDATE loads l SET set_no = split_part(w.shed_no, ',', 1)::int
         FROM wagons w
         WHERE w.id = l.wagon_id AND w.receipt_id = $1
           AND w.shed_no ~ '^[0-9]+(,[0-9]+)*$'
           AND NOT (l.set_no::text = ANY (string_to_array(w.shed_no, ',')))`,
        [receipt.id]
      );
      await client.query(
        `UPDATE receipts
         SET party_name = $1,
             shed_no = NULL,
             status = 'submitted',
             submitted_at = COALESCE(submitted_at, NOW())
         WHERE id = $2`,
        [partyName, receipt.id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const saved = await pool.query(`${receiptSelect} WHERE r.id = $1`, [receipt.id]);
    res.json({ receipt: mapReceipt(saved.rows[0], await wagonsFor(receipt.id), await setsFor(receipt.id)) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/uploaded-pdfs', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT p.id, p.file_name, p.rr_no, p.uploaded_at, p.receipt_id, u.name AS uploader_name
       FROM uploaded_pdfs p
       JOIN users u ON u.id = p.uploaded_by
       ORDER BY p.uploaded_at DESC`
    );
    res.json({
      pdfs: result.rows.map((row) => ({
        id: row.id,
        fileName: row.file_name,
        rrNo: row.rr_no || '',
        uploadedAt: row.uploaded_at,
        receiptId: row.receipt_id,
        uploadedBy: row.uploader_name,
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/uploaded-pdfs/:id/file', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT file_name, file_path FROM uploaded_pdfs WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Uploaded PDF was not found.' });
    const full = safeResolve(result.rows[0].file_path);
    if (!full || !fs.existsSync(full)) return res.status(404).json({ error: 'Stored PDF was not found.' });
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${result.rows[0].file_name.replace(/"/g, '')}"`);
    fs.createReadStream(full).pipe(res);
  } catch (error) {
    next(error);
  }
});

app.get('/api/rr-masters', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT m.id, m.file_name, m.rr_no, m.uploaded_at, m.receipt_id, u.name AS uploader_name
       FROM rr_masters m
       JOIN users u ON u.id = m.uploaded_by
       ORDER BY m.uploaded_at DESC`
    );
    res.json({
      masters: result.rows.map((row) => ({
        id: row.id,
        fileName: row.file_name,
        rrNo: row.rr_no || '',
        uploadedAt: row.uploaded_at,
        receiptId: row.receipt_id,
        uploadedBy: row.uploader_name,
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/rr-masters/:id/file', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT file_name, file_path FROM rr_masters WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Original PDF was not found.' });
    const full = safeResolve(result.rows[0].file_path);
    if (!full || !fs.existsSync(full)) return res.status(404).json({ error: 'Stored PDF was not found.' });
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${result.rows[0].file_name.replace(/"/g, '')}"`);
    fs.createReadStream(full).pipe(res);
  } catch (error) {
    next(error);
  }
});

app.post('/api/rr-masters', requireAuth, upload.single('file'), async (req, res, next) => {
  let storedPath = null;
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose the original PDF.' });
    if (!req.file.buffer.subarray(0, 5).toString().includes('%PDF')) {
      return res.status(400).json({ error: 'That file is not a valid PDF.' });
    }
    const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    let rrNo = '';
    try {
      rrNo = (await parseEtRr(req.file.buffer)).rrNo || '';
    } catch {
      rrNo = '';
    }
    const duplicate = await findDuplicate(fileHash, rrNo);
    if (duplicate) return res.status(409).json({ error: duplicateMessage(duplicate) });

    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const dir = path.join(storageRoot, day);
    fs.mkdirSync(dir, { recursive: true });
    const originalName = req.file.originalname || 'rr-master.pdf';
    const storedName = `master-${crypto.randomUUID()}.pdf`;
    const relative = `${day}/${storedName}`;
    storedPath = path.join(dir, storedName);
    fs.writeFileSync(storedPath, req.file.buffer);

    const inserted = await pool.query(
      `INSERT INTO rr_masters (file_name, file_path, file_hash, rr_no, uploaded_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, file_name, rr_no, uploaded_at`,
      [originalName, relative, fileHash, rrNo || null, req.user.id]
    );
    const row = inserted.rows[0];
    res.status(201).json({
      master: {
        id: row.id,
        fileName: row.file_name,
        rrNo: row.rr_no || '',
        uploadedAt: row.uploaded_at,
        receiptId: null,
        uploadedBy: req.user.name,
      },
    });
  } catch (error) {
    if (storedPath) fs.rmSync(storedPath, { force: true });
    if (error.code === '23505') return res.status(409).json({ error: 'This PDF is already uploaded.' });
    next(error);
  }
});

function todayInIndia() {
  const iso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const [year, month, day] = iso.split('-');
  return { iso, display: `${day}-${month}-${year}` };
}

function mapSource(row) {
  return {
    id: row.id,
    rrNo: row.rr_no,
    rrDate: row.rr_date || '',
    fnr: row.fnr || '',
    stationFrom: row.station_from || '',
    stationTo: row.station_to || '',
    rrLine: `RR No: ${row.rr_no} RR Date: ${row.rr_date || ''} FNR: ${row.fnr || ''} Station From: ${row.station_from || ''} Station To: ${row.station_to || ''}`.replace(/\s+/g, ' ').trim(),
    commodity: row.commodity_description || '',
    partyName: row.party_name || '',
    deliveryTo: row.station_to || '',
    closed: Boolean(row.closed_at),
  };
}

const truckSelect = `
  SELECT t.id, t.sno, t.trip, t.truck_date::text AS truck_date, t.truck_no,
         r.rr_no, to_char(r.rr_date, 'DD-MM-YYYY') AS rr_date, r.fnr,
         r.station_from, r.station_to, r.commodity_description,
         COALESCE(p.name, '') AS party_name,
         COALESCE(u.name, '') AS delivery_to,
         t.receipt_id, t.party_id, t.unit_id
  FROM trucks t
  JOIN receipts r ON r.id = t.receipt_id
  LEFT JOIN parties p ON p.id = t.party_id
  LEFT JOIN party_units u ON u.id = t.unit_id
`;

function mapTruck(row) {
  const [year, month, day] = String(row.truck_date).slice(0, 10).split('-');
  return {
    id: row.id,
    sno: row.sno,
    trip: Number(row.trip) || 1,
    receiptId: row.receipt_id,
    partyId: row.party_id || null,
    unitId: row.unit_id || null,
    date: day && month && year ? `${day}-${month}-${year}` : row.truck_date,
    truckNo: row.truck_no,
    commodity: row.commodity_description || '',
    partyName: row.party_name || '',
    deliveryTo: row.delivery_to || '',
    rrNo: row.rr_no,
    rrDate: row.rr_date || '',
    fnr: row.fnr || '',
    stationFrom: row.station_from || '',
    stationTo: row.station_to || '',
    rrLine: `RR No: ${row.rr_no} RR Date: ${row.rr_date || ''} FNR: ${row.fnr || ''} Station From: ${row.station_from || ''} Station To: ${row.station_to || ''}`.replace(/\s+/g, ' ').trim(),
  };
}

async function getPartiesWithUnits() {
  const partyRows = await pool.query(
    `SELECT p.id AS party_id, p.name AS party_name, u.id AS unit_id, u.name AS unit_name
     FROM parties p
     LEFT JOIN party_units u ON u.party_id = p.id AND u.status = 'ACTIVE'
     WHERE p.status = 'ACTIVE'
     ORDER BY p.name, u.name`
  );
  const parties = [];
  for (const row of partyRows.rows) {
    let party = parties.find((item) => item.id === row.party_id);
    if (!party) {
      party = { id: row.party_id, name: row.party_name, units: [] };
      parties.push(party);
    }
    if (row.unit_id) party.units.push({ id: row.unit_id, name: row.unit_name });
  }
  return parties;
}

app.get('/api/trucks', requireAuth, async (_req, res, next) => {
  try {
    const sources = await pool.query(
      `SELECT id, rr_no, to_char(rr_date, 'DD-MM-YYYY') AS rr_date, fnr,
              station_from, station_to, commodity_description, party_name
       FROM receipts
       WHERE status = 'submitted' AND started_at IS NOT NULL AND closed_at IS NULL
       ORDER BY started_at DESC NULLS LAST, id DESC`
    );
    const trucks = await pool.query(`${truckSelect} ORDER BY t.sno DESC`);
    const parties = await getPartiesWithUnits();
    const next = await pool.query(
      `SELECT r.id, COALESCE(MAX(t.sno), 0) + 1 AS next_sno
       FROM receipts r
       LEFT JOIN trucks t ON t.receipt_id = r.id
       WHERE r.status = 'submitted' AND r.started_at IS NOT NULL AND r.closed_at IS NULL
       GROUP BY r.id`
    );
    res.json({
      nextByReceipt: Object.fromEntries(next.rows.map((row) => [row.id, row.next_sno])),
      date: todayInIndia().display,
      sources: sources.rows.map(mapSource),
      parties,
      trucks: trucks.rows.map(mapTruck),
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/trucks', requireAuth, async (req, res, next) => {
  try {
    const truckNo = String(req.body.truckNo || '').trim();
    const receiptId = Number(req.body.receiptId);
    const partyId = Number(req.body.partyId);
    const unitId = Number(req.body.unitId);
    if (!truckNo) return res.status(400).json({ error: 'Enter the truck number.' });
    const source = await pool.query(
      `SELECT id FROM receipts WHERE id = $1 AND status = 'submitted' AND started_at IS NOT NULL AND closed_at IS NULL`,
      [receiptId]
    );
    if (!source.rowCount) return res.status(400).json({ error: 'The admin has to start this RR before truck entry.' });
    const unit = await pool.query(
      `SELECT id FROM party_units WHERE id = $1 AND party_id = $2 AND status = 'ACTIVE'`,
      [unitId, partyId]
    );
    if (!unit.rowCount) return res.status(400).json({ error: 'Choose the party, then choose a delivery unit.' });

    const date = todayInIndia().iso;
    const clientTrip = Number(req.body.trip) || null;
    const inserted = await pool.query(
      `INSERT INTO trucks (sno, trip, truck_date, truck_no, receipt_id, party_id, unit_id, created_by)
       VALUES (
         (SELECT COALESCE(MAX(sno), 0) + 1 FROM trucks WHERE receipt_id = $3),
         COALESCE($7, (SELECT COALESCE(COUNT(*), 0) + 1 FROM trucks WHERE receipt_id = $3 AND UPPER(TRIM(truck_no)) = UPPER(TRIM($2)))),
         $1, $2, $3, $4, $5, $6
       )
       RETURNING id`,
      [date, truckNo, receiptId, partyId, unitId, req.user.id, clientTrip]
    );
    const saved = await pool.query(`${truckSelect} WHERE t.id = $1`, [inserted.rows[0].id]);
    res.status(201).json({ truck: mapTruck(saved.rows[0]) });
  } catch (error) {
    next(error);
  }
});

async function handleUpdateTruck(req, res, next) {
  const truckId = Number(req.params.id || req.body.truckId || req.body.id);
  const truckNo = req.body.truckNo !== undefined ? String(req.body.truckNo || '').trim().toUpperCase() : null;
  const unitId = req.body.unitId !== undefined && req.body.unitId !== null ? Number(req.body.unitId) : null;
  const deliveryTo = req.body.deliveryTo ? String(req.body.deliveryTo).trim() : null;

  if (!Number.isInteger(truckId) || truckId < 1) {
    return res.status(400).json({ error: 'Invalid truck ID.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT id, receipt_id, party_id, unit_id, truck_no FROM trucks WHERE id = $1', [truckId]);
    if (!existing.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Truck entry not found.' });
    }
    const receiptId = existing.rows[0].receipt_id;
    const closed = await client.query('SELECT closed_at FROM receipts WHERE id = $1', [receiptId]);
    if (closed.rows[0]?.closed_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This RR is closed.' });
    }

    if (unitId) {
      const unitCheck = await client.query('SELECT id, party_id, name FROM party_units WHERE id = $1', [unitId]);
      if (unitCheck.rowCount) {
        await client.query('UPDATE trucks SET unit_id = $1, party_id = COALESCE(trucks.party_id, $2) WHERE id = $3', [unitId, unitCheck.rows[0].party_id, truckId]);
      }
    } else if (deliveryTo) {
      const unitCheck = await client.query(
        'SELECT id, party_id FROM party_units WHERE UPPER(TRIM(name)) = UPPER(TRIM($1)) LIMIT 1',
        [deliveryTo]
      );
      if (unitCheck.rowCount) {
        await client.query('UPDATE trucks SET unit_id = $1, party_id = COALESCE(trucks.party_id, $2) WHERE id = $3', [unitCheck.rows[0].id, unitCheck.rows[0].party_id, truckId]);
      }
    }

    if (truckNo) {
      await client.query('UPDATE trucks SET truck_no = $1 WHERE id = $2', [truckNo, truckId]);
      await client.query(`
        WITH numbered AS (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY receipt_id, UPPER(TRIM(truck_no)) ORDER BY sno, id) AS calc_trip
          FROM trucks
          WHERE receipt_id = $1
        )
        UPDATE trucks t
        SET trip = n.calc_trip
        FROM numbered n
        WHERE t.id = n.id
      `, [receiptId]);
    }

    await client.query('COMMIT');
    const saved = await pool.query(`${truckSelect} WHERE t.id = $1`, [truckId]);
    res.json({ truck: mapTruck(saved.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
}

app.get('/api/trucks/:id', requireAuth, async (req, res, next) => {
  try {
    const truckId = Number(req.params.id);
    const truck = await pool.query(`${truckSelect} WHERE t.id = $1`, [truckId]);
    if (!truck.rowCount) return res.status(404).json({ error: 'Truck not found.' });
    res.json({ truck: mapTruck(truck.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.put('/api/trucks/:id', requireAuth, handleUpdateTruck);

/** Delete a truck entry and its load entry together, then renumber the RR's trucks. */
app.delete('/api/trucks/:id', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const found = await client.query(
      `SELECT t.id, t.receipt_id, t.truck_no, t.sno, t.trip, r.rr_no, r.closed_at,
              (SELECT SUM(l.bags) FROM loads l WHERE l.truck_id = t.id)::int AS bags
       FROM trucks t
       JOIN receipts r ON r.id = t.receipt_id
       WHERE t.id = $1`,
      [id]
    );
    if (!found.rowCount) return res.status(404).json({ error: 'Truck not found.' });
    const truck = found.rows[0];
    if (truck.closed_at) {
      return res.status(400).json({ error: 'This RR is closed. Reopen the RR before deleting a truck.' });
    }

    await client.query('BEGIN');
    await client.query('DELETE FROM loads WHERE truck_id = $1', [id]);
    await client.query('DELETE FROM trucks WHERE id = $1', [id]);
    // Keep S.no 1, 2, 3 … with no gaps, and recount each truck's trip number.
    await client.query(
      `WITH ranked AS (
         SELECT id, ROW_NUMBER() OVER (ORDER BY sno, id) AS new_sno
         FROM trucks WHERE receipt_id = $1
       )
       UPDATE trucks t SET sno = -ranked.new_sno
       FROM ranked WHERE t.id = ranked.id`,
      [truck.receipt_id]
    );
    await client.query('UPDATE trucks SET sno = -sno WHERE receipt_id = $1 AND sno < 0', [truck.receipt_id]);
    await client.query(
      `WITH numbered AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(truck_no)) ORDER BY sno, id) AS calc_trip
         FROM trucks WHERE receipt_id = $1
       )
       UPDATE trucks t SET trip = n.calc_trip
       FROM numbered n WHERE t.id = n.id AND t.trip <> n.calc_trip`,
      [truck.receipt_id]
    );
    await client.query('COMMIT');

    await writeAudit({
      userId: req.user.id,
      userName: req.user.name,
      userRole: req.user.role,
      source: clientSource(req),
      action: 'Deleted a truck',
      detail: `Truck ${truck.truck_no} (S.no ${truck.sno}, Trip ${truck.trip}) from RR ${truck.rr_no}${truck.bags ? `, with its load of ${truck.bags} bags` : ''}`,
    });
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});
app.post('/api/trucks/:id', requireAuth, handleUpdateTruck);
app.put('/api/trucks', requireAuth, handleUpdateTruck);

const loadSelect = `
  SELECT t.id, t.sno, t.trip, t.truck_date::text AS truck_date, t.truck_no,
         r.rr_no, to_char(r.rr_date, 'DD-MM-YYYY') AS rr_date, r.fnr,
         r.station_from, r.station_to, r.commodity_description,
         COALESCE(p.name, '') AS party_name,
         COALESCE(u.name, '') AS delivery_to,
         t.receipt_id, t.party_id, t.unit_id,
         r.closed_at,
         l.id AS load_id, l.bags, l.set_no, l.wagon_id, w.wagon_no, w.article_count AS wagon_bags,
         -- Bags taken from this wagon up to and including this truck (truck order = S.no).
         (SELECT SUM(l2.bags)
            FROM loads l2
            JOIN trucks t2 ON t2.id = l2.truck_id
           WHERE l2.wagon_id = l.wagon_id
             AND (t2.sno < t.sno OR (t2.sno = t.sno AND l2.id <= l.id)))::int AS wagon_used_so_far
  FROM trucks t
  JOIN receipts r ON r.id = t.receipt_id
  LEFT JOIN parties p ON p.id = t.party_id
  LEFT JOIN party_units u ON u.id = t.unit_id
  LEFT JOIN loads l ON l.truck_id = t.id
  LEFT JOIN wagons w ON w.id = l.wagon_id
`;

/** Group loadSelect rows (one per load line) into one list per truck, keeping order. */
function rowsByTruck(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.id)) grouped.set(row.id, []);
    grouped.get(row.id).push(row);
  }
  return [...grouped.values()];
}

/** One truck with its load. `load.lines` holds each set/wagon/bags; `load.bags` is the truck's total. */
function mapLoad(rows, sets = [], partyUnits = []) {
  const list = Array.isArray(rows) ? rows : [rows];
  const row = list[0];
  const truck = mapTruck(row);
  const lines = list.filter((item) => item.load_id).map((item) => ({
    id: item.load_id,
    bags: item.bags,
    setNo: item.set_no,
    wagonId: item.wagon_id,
    wagonNo: item.wagon_no || '',
    // Wagon balance right after this truck was loaded.
    balanceAfter: item.wagon_id && item.wagon_bags != null
      ? Number(item.wagon_bags) - Number(item.wagon_used_so_far || 0)
      : null,
  }));
  const unique = (values) => [...new Set(values.filter((value) => value !== '' && value != null))];
  return {
    ...truck,
    receiptId: row.receipt_id,
    closed: Boolean(row.closed_at),
    sets,
    partyUnits,
    load: lines.length ? {
      id: lines[0].id,
      bags: lines.reduce((sum, line) => sum + Number(line.bags || 0), 0),
      lines,
      // Summary text for lists, e.g. "1, 2" and "31142610871, 30018866503".
      setNo: unique(lines.map((line) => line.setNo)).join(', '),
      wagonNo: unique(lines.map((line) => line.wagonNo)).join(', '),
      wagonId: lines[0].wagonId,
      balanceAfter: lines.length === 1 ? lines[0].balanceAfter : null,
    } : null,
  };
}

app.get('/api/reports', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT t.id AS truck_id, t.sno, t.trip, t.truck_no, t.truck_date::text AS truck_date,
              r.id AS receipt_id, r.rr_no, to_char(r.rr_date, 'DD-MM-YYYY') AS rr_date, r.fnr,
              r.station_from, r.station_to, r.commodity_description,
              COALESCE(p.name, '') AS party_name,
              COALESCE(u.name, '') AS delivery_to,
              l.bags, l.set_no, l.wagon_id, w.wagon_no,
              -- Bags taken from this wagon up to and including this truck (truck order = S.no).
              SUM(l.bags) OVER (
                PARTITION BY l.wagon_id
                ORDER BY t.sno, l.id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              )::int AS wagon_used_so_far,
              SUM(l.bags) OVER (
                PARTITION BY t.receipt_id, l.set_no
                ORDER BY t.sno, l.id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              )::int AS set_used_so_far
       FROM loads l
       JOIN trucks t ON t.id = l.truck_id
       JOIN receipts r ON r.id = t.receipt_id
       LEFT JOIN parties p ON p.id = t.party_id
       LEFT JOIN party_units u ON u.id = t.unit_id
       LEFT JOIN wagons w ON w.id = l.wagon_id
       ORDER BY t.truck_date DESC, t.sno`
    );
    const sets = await setsByReceipt(result.rows.map((row) => row.receipt_id));
    const rrTotals = {};
    // Each RR's wagons once (a shared wagon is listed under each of its sets), for set-wise totals.
    const rrWagons = {};
    for (const row of result.rows) {
      if (rrTotals[row.receipt_id]) continue;
      rrTotals[row.receipt_id] = { rrNo: row.rr_no, ...rrBagTotals(sets.get(row.receipt_id) || []) };
      const wagons = new Map();
      for (const set of sets.get(row.receipt_id) || []) {
        for (const wagon of set.wagons || []) {
          wagons.set(wagon.id, {
            id: wagon.id,
            articleCount: Number(wagon.articleCount) || 0,
            balanceBags: Number(wagon.balanceBags) || 0,
            setNos: wagon.setNos || [],
          });
        }
      }
      rrWagons[row.receipt_id] = [...wagons.values()];
    }
    res.json({
      rrTotals,
      rrWagons,
      rows: result.rows.map((row) => {
        const [year, month, day] = String(row.truck_date).slice(0, 10).split('-');
        const selected = (sets.get(row.receipt_id) || []).find((set) => String(set.setNo) === String(row.set_no));
        const wagon = (selected?.wagons || []).find((item) => item.id === row.wagon_id) || null;
        return {
          receiptId: row.receipt_id,
          truckId: row.truck_id,
          sno: row.sno,
          trip: Number(row.trip) || 1,
          truckNo: row.truck_no,
          date: day && month && year ? `${day}-${month}-${year}` : row.truck_date,
          rrNo: row.rr_no,
          rrDate: row.rr_date || '',
          fnr: row.fnr || '',
          stationFrom: row.station_from || '',
          stationTo: row.station_to || '',
          commodity: row.commodity_description || '',
          partyName: row.party_name || '',
          deliveryTo: row.delivery_to || '',
          bags: row.bags,
          setNo: row.set_no,
          wagonId: row.wagon_id,
          wagonNo: row.wagon_no || wagon?.wagonNo || '',
          // Taken from a shared wagon: counts as this set's consumption, reduces only the shared wagon.
          fromShared: Boolean(wagon?.shared),
          totalBags: wagon?.articleCount ?? selected?.totalBags ?? '',
          // Balance left after this truck, not the wagon's balance today.
          balanceBags: wagon
            ? Number(wagon.articleCount) - Number(row.wagon_used_so_far || 0)
            : selected
              ? Number(selected.totalBags) - Number(row.set_used_so_far || 0)
              : '',
        };
      }),
    });
  } catch (error) {
    next(error);
  }
});

/** RRs for the report page's RR filter (saved RRs, newest first). */
app.get('/api/reports/rrs', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, rr_no, to_char(rr_date, 'DD-MM-YYYY') AS rr_date, party_name, closed_at
       FROM receipts
       WHERE status = 'submitted'
       ORDER BY uploaded_at DESC, id DESC`
    );
    res.json({
      rrs: result.rows.map((row) => ({
        id: row.id,
        rrNo: row.rr_no,
        rrDate: row.rr_date || '',
        partyName: row.party_name || '',
        closed: Boolean(row.closed_at),
      })),
    });
  } catch (error) {
    next(error);
  }
});

function dmy(isoDate) {
  const [year, month, day] = String(isoDate || '').slice(0, 10).split('-');
  return day && month && year ? `${day}-${month}-${year}` : String(isoDate || '');
}

/**
 * One RR's report: set wise, wagon wise and truck wise.
 * - Set: its own wagons' total, taken and balance; plus bags it took from shared wagons (consumption).
 * - Shared wagon: kept separately, with its total, taken (split by set) and balance.
 * - Wagon: total, taken (split by the set chosen on each load), balance.
 * - Truck: each load line with set, wagon, bags and the wagon balance after that truck.
 */
app.get('/api/reports/rr/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const found = await pool.query(`${receiptSelect} WHERE r.id = $1`, [id]);
    if (!found.rowCount) return res.status(404).json({ error: 'Receipt not found.' });
    const rr = found.rows[0];

    const [wagonRows, loadRows] = await Promise.all([
      pool.query(
        `SELECT id, sno, wagon_no, owning_rly, wagon_type, article_count, shed_no
         FROM wagons WHERE receipt_id = $1 ORDER BY sno`,
        [id]
      ),
      pool.query(
        `SELECT t.id AS truck_id, t.sno, t.trip, t.truck_no, t.truck_date::text AS truck_date,
                COALESCE(u.name, '') AS delivery_to,
                l.id AS load_id, l.bags, l.set_no, l.wagon_id, w.wagon_no, w.article_count,
                -- Bags taken from this wagon up to and including this truck (truck order = S.no).
                CASE WHEN l.wagon_id IS NOT NULL THEN SUM(l.bags) OVER (
                  PARTITION BY l.wagon_id ORDER BY t.sno, l.id
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) END::int AS wagon_used_so_far
         FROM trucks t
         LEFT JOIN loads l ON l.truck_id = t.id
         LEFT JOIN wagons w ON w.id = l.wagon_id
         LEFT JOIN party_units u ON u.id = t.unit_id
         WHERE t.receipt_id = $1
         ORDER BY t.sno, l.id`,
        [id]
      ),
    ]);

    const loads = loadRows.rows
      .filter((row) => row.load_id)
      .map((row) => ({
        truckId: row.truck_id,
        sno: row.sno,
        trip: Number(row.trip) || 1,
        truckNo: row.truck_no,
        date: dmy(row.truck_date),
        deliveryTo: row.delivery_to,
        bags: Number(row.bags) || 0,
        setNo: String(row.set_no),
        wagonId: row.wagon_id,
        wagonNo: row.wagon_no || '',
        balanceAfter: row.wagon_id ? Number(row.article_count) - Number(row.wagon_used_so_far || 0) : null,
      }));
    const sum = (list) => list.reduce((total, item) => total + item.bags, 0);

    const wagons = wagonRows.rows.map((row) => {
      const setNos = wagonSets(row.shed_no);
      const taken = loads.filter((load) => load.wagonId === row.id);
      const bySet = setNos.map((setNo) => ({ setNo, bags: sum(taken.filter((load) => load.setNo === setNo)) }));
      return {
        id: row.id,
        sno: row.sno,
        wagonNo: row.wagon_no,
        owningRly: row.owning_rly,
        wagonType: row.wagon_type,
        setNos,
        shared: setNos.length > 1,
        totalBags: Number(row.article_count) || 0,
        bagsTaken: sum(taken),
        balanceBags: (Number(row.article_count) || 0) - sum(taken),
        bySet,
        loads: taken,
      };
    });

    // Same set maths as everywhere else (sets.js): a set = its own wagons; shared wagons are separate.
    const built = buildSets(
      wagonRows.rows,
      loads.filter((load) => load.wagonId).map((load) => ({ wagon_id: load.wagonId, set_no: load.setNo, bags: load.bags }))
    ).filter((set) => set.setNo !== null);
    const sharedIds = new Set(wagons.filter((wagon) => wagon.shared).map((wagon) => wagon.id));
    for (const load of loads) load.fromShared = sharedIds.has(load.wagonId);

    const wagonRow = (wagon, taken) => ({
      id: wagon.id,
      wagonNo: wagon.wagonNo,
      setNos: wagon.setNos,
      shared: wagon.shared,
      totalBags: wagon.totalBags,
      takenHere: sum(taken.filter((load) => load.wagonId === wagon.id)),
      bagsTaken: wagon.bagsTaken,
      balanceBags: wagon.balanceBags,
    });
    const sets = built.map((set) => {
      const inSet = wagons.filter((wagon) => wagon.setNos.includes(set.setNo));
      const taken = loads.filter((load) => load.setNo === set.setNo);
      return {
        setNo: set.setNo,
        // Own wagons only: total - taken = balance.
        totalBags: set.totalBags,
        bagsTaken: set.bagsTaken,
        balanceBags: set.balanceBags,
        // Taken under this set from shared wagons (reduces the shared wagon, not this set).
        sharedTaken: set.sharedTaken,
        shared: inSet.some((wagon) => wagon.shared),
        truckCount: new Set(taken.map((load) => load.truckId)).size,
        wagons: inSet.filter((wagon) => !wagon.shared).map((wagon) => wagonRow(wagon, taken)),
        sharedFrom: inSet.filter((wagon) => wagon.shared).map((wagon) => wagonRow(wagon, taken)),
        loads: taken,
      };
    });
    const sharedWagons = sharedWagonsOf(built);
    // Sets / shared wagons where more bags were taken than they had (negative balance).
    const overTaken = [
      ...sets.filter((set) => set.balanceBags < 0).map((set) => ({ label: `Set ${set.setNo}`, bags: set.balanceBags })),
      ...sharedWagons.filter((wagon) => wagon.balanceBags < 0).map((wagon) => ({ label: `Shared wagon ${wagon.wagonNo}`, bags: wagon.balanceBags })),
    ];

    const truckMap = new Map();
    for (const row of loadRows.rows) {
      if (!truckMap.has(row.truck_id)) {
        truckMap.set(row.truck_id, {
          truckId: row.truck_id,
          sno: row.sno,
          trip: Number(row.trip) || 1,
          truckNo: row.truck_no,
          date: dmy(row.truck_date),
          deliveryTo: row.delivery_to,
          lines: [],
        });
      }
    }
    for (const load of loads) {
      const wagon = wagons.find((item) => item.id === load.wagonId);
      truckMap.get(load.truckId).lines.push({
        setNo: load.setNo,
        wagonNo: load.wagonNo,
        wagonSets: wagon?.setNos || [],
        shared: Boolean(wagon?.shared),
        wagonTotal: wagon?.totalBags ?? null,
        bags: load.bags,
        balanceAfter: load.balanceAfter,
      });
    }
    const trucks = [...truckMap.values()].map((truck) => ({
      ...truck,
      bags: truck.lines.reduce((total, line) => total + line.bags, 0),
      entered: truck.lines.length > 0,
    }));

    const totalBags = wagons.reduce((total, wagon) => total + wagon.totalBags, 0);
    const bagsTaken = sum(loads);
    res.json({
      report: {
        id: rr.id,
        rrNo: rr.rr_no,
        rrDate: rr.rr_date || '',
        fnr: rr.fnr || '',
        stationFrom: rr.station_from || '',
        stationTo: rr.station_to || '',
        commodity: rr.commodity_description || '',
        partyName: rr.party_name || '',
        closed: Boolean(rr.closed_at),
        totalBags,
        bagsTaken,
        balanceBags: totalBags - bagsTaken,
        // Negative bags (a number <= 0): already inside balanceBags; listed so it is easy to see.
        overBags: overTaken.reduce((total, item) => total + item.bags, 0),
        overTaken,
        truckCount: trucks.filter((truck) => truck.entered).length,
        sets,
        sharedWagons,
        wagons,
        trucks,
      },
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/loads', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `${loadSelect}
       WHERE r.status = 'submitted' AND r.started_at IS NOT NULL AND r.closed_at IS NULL
       ORDER BY t.sno, l.id`
    );
    const sources = await pool.query(
      `SELECT id, rr_no, to_char(rr_date, 'DD-MM-YYYY') AS rr_date, fnr,
              station_from, station_to, commodity_description, party_name
       FROM receipts
       WHERE status = 'submitted' AND started_at IS NOT NULL AND closed_at IS NULL
       ORDER BY started_at DESC NULLS LAST, id DESC`
    );
    const closed = await pool.query(
      `SELECT id, rr_no, to_char(rr_date, 'DD-MM-YYYY') AS rr_date,
              station_from, station_to, party_name
       FROM receipts
       WHERE status = 'submitted' AND closed_at IS NOT NULL
       ORDER BY closed_at DESC, id DESC`
    );
    const parties = await getPartiesWithUnits();
    const partyUnitsMap = new Map(parties.map((p) => [p.id, p.units]));
    const sets = await setsByReceipt(result.rows.map((row) => row.receipt_id));
    res.json({
      sources: sources.rows.map(mapSource),
      trucks: rowsByTruck(result.rows).map((rows) => mapLoad(rows, sets.get(rows[0].receipt_id) || [], partyUnitsMap.get(rows[0].party_id) || [])),
      parties,
      closed: closed.rows.map((row) => ({
        id: row.id,
        rrNo: row.rr_no,
        rrDate: row.rr_date || '',
        stationFrom: row.station_from || '',
        stationTo: row.station_to || '',
        partyName: row.party_name || '',
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/loads/closed/:id', requireAuth, async (req, res, next) => {
  try {
    const receipt = await pool.query(
      `SELECT id, rr_no, to_char(rr_date, 'DD-MM-YYYY') AS rr_date, fnr,
              station_from, station_to, commodity_description, party_name, closed_at
       FROM receipts
       WHERE id = $1 AND status = 'submitted'`,
      [req.params.id]
    );
    if (!receipt.rowCount || !receipt.rows[0].closed_at) return res.status(404).json({ error: 'Closed RR not found.' });
    const row = receipt.rows[0];
    const sets = await setsFor(row.id);
    const trucks = await pool.query(
      `SELECT t.id AS truck_id, t.sno, t.trip, t.truck_no, COALESCE(u.name, '') AS delivery_to,
              l.bags, l.set_no, w.wagon_no
       FROM trucks t
       LEFT JOIN loads l ON l.truck_id = t.id
       LEFT JOIN wagons w ON w.id = l.wagon_id
       LEFT JOIN party_units u ON u.id = t.unit_id
       WHERE t.receipt_id = $1
       ORDER BY t.sno, l.id`,
      [row.id]
    );
    const { totalBags, balanceBags } = rrBagTotals(sets);
    const gone = trucks.rows.filter((item) => item.bags != null);
    res.json({
      report: {
        id: row.id,
        rrNo: row.rr_no,
        rrDate: row.rr_date || '',
        fnr: row.fnr || '',
        stationFrom: row.station_from || '',
        stationTo: row.station_to || '',
        commodity: row.commodity_description || '',
        partyName: row.party_name || '',
        trucksGone: new Set(gone.map((item) => item.truck_id)).size,
        totalBags,
        bagsTaken: gone.reduce((sum, item) => sum + Number(item.bags || 0), 0),
        balanceBags,
        sets,
        sharedWagons: sharedWagonsOf(sets),
        trucks: trucks.rows.map((item) => ({
          sno: item.sno,
          trip: Number(item.trip) || 1,
          truckNo: item.truck_no,
          deliveryTo: item.delivery_to || '',
          bags: item.bags,
          setNo: item.set_no,
          wagonNo: item.wagon_no || '',
          entered: item.bags != null,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
});

/** Read the load lines from a request: `lines: [{ setNo, wagonId, bags }]`, or the older single setNo/wagonId/bags. */
function loadLinesFrom(body) {
  const raw = Array.isArray(body.lines) && body.lines.length
    ? body.lines
    : [{ setNo: body.setNo, wagonId: body.wagonId, bags: body.bags }];
  return raw.map((line) => ({
    setNo: Number(line.setNo),
    wagonId: Number(line.wagonId),
    bags: Number(line.bags),
  }));
}

/** Save all load lines of one truck (replaces its previous lines). Used for new entries and edits. */
async function saveLoads(req, res, next, truckId, status) {
  const lines = loadLinesFrom(req.body);
  const truckNo = req.body.truckNo !== undefined ? String(req.body.truckNo || '').trim().toUpperCase() : null;
  const unitId = req.body.unitId !== undefined && req.body.unitId !== null ? Number(req.body.unitId) : null;
  const deliveryTo = req.body.deliveryTo ? String(req.body.deliveryTo).trim() : null;

  if (!Number.isInteger(truckId) || truckId < 1) return res.status(400).json({ error: 'Choose a truck entry.' });
  for (const [index, line] of lines.entries()) {
    const label = lines.length > 1 ? `Line ${index + 1}: ` : '';
    if (!Number.isInteger(line.setNo) || line.setNo < 1 || line.setNo > 18) return res.status(400).json({ error: `${label}Choose a set number from 1 to 18.` });
    if (!Number.isInteger(line.wagonId) || line.wagonId < 1) return res.status(400).json({ error: `${label}Choose the wagon number.` });
    if (!Number.isInteger(line.bags) || line.bags < 1) return res.status(400).json({ error: `${label}Enter the number of bags.` });
  }
  if (new Set(lines.map((line) => line.wagonId)).size !== lines.length) {
    return res.status(400).json({ error: 'The same wagon is chosen twice (a shared wagon counts once, whichever set). Put all its bags on one line.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const truck = await client.query('SELECT id, receipt_id FROM trucks WHERE id = $1', [truckId]);
    if (!truck.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Truck entry not found.' });
    }
    const receiptId = truck.rows[0].receipt_id;
    const receipt = await client.query('SELECT closed_at, started_at FROM receipts WHERE id = $1', [receiptId]);
    if (receipt.rows[0]?.closed_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This RR is closed.' });
    }
    if (!receipt.rows[0]?.started_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'The admin has to start this RR before load entry.' });
    }

    for (const [index, line] of lines.entries()) {
      const label = lines.length > 1 ? `Line ${index + 1}: ` : '';
      const wagon = await client.query(
        `SELECT id, wagon_no, article_count, shed_no
         FROM wagons
         WHERE id = $1 AND receipt_id = $2
         FOR UPDATE`,
        [line.wagonId, receiptId]
      );
      if (!wagon.rowCount || !wagonInSet(wagon.rows[0].shed_no, line.setNo)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `${label}Choose a wagon from set ${line.setNo}.` });
      }
      // More bags than the wagon has left is allowed: the balance then shows as a negative number.
    }

    if (unitId) {
      const unitCheck = await client.query('SELECT id, party_id FROM party_units WHERE id = $1', [unitId]);
      if (!unitCheck.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Delivery unit not found.' });
      }
      await client.query('UPDATE trucks SET unit_id = $1, party_id = COALESCE(trucks.party_id, $2) WHERE id = $3', [unitId, unitCheck.rows[0].party_id, truckId]);
    } else if (deliveryTo) {
      const unitCheck = await client.query(
        'SELECT id, party_id FROM party_units WHERE UPPER(TRIM(name)) = UPPER(TRIM($1)) LIMIT 1',
        [deliveryTo]
      );
      if (unitCheck.rowCount) {
        await client.query('UPDATE trucks SET unit_id = $1, party_id = COALESCE(trucks.party_id, $2) WHERE id = $3', [unitCheck.rows[0].id, unitCheck.rows[0].party_id, truckId]);
      }
    }

    if (truckNo) {
      await client.query('UPDATE trucks SET truck_no = $1 WHERE id = $2', [truckNo, truckId]);
      await client.query(`
        WITH numbered AS (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY receipt_id, UPPER(TRIM(truck_no)) ORDER BY sno, id) AS calc_trip
          FROM trucks
          WHERE receipt_id = $1
        )
        UPDATE trucks t
        SET trip = n.calc_trip
        FROM numbered n
        WHERE t.id = n.id
      `, [receiptId]);
    }

    // Replace this truck's lines with the ones just entered.
    await client.query('DELETE FROM loads WHERE truck_id = $1', [truckId]);
    for (const line of lines) {
      await client.query(
        `INSERT INTO loads (truck_id, bags, set_no, wagon_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [truckId, line.bags, line.setNo, line.wagonId, req.user.id]
      );
    }
    await client.query('COMMIT');

    const parties = await getPartiesWithUnits();
    const partyUnitsMap = new Map(parties.map((p) => [p.id, p.units]));
    const saved = await pool.query(`${loadSelect} WHERE t.id = $1 ORDER BY l.id`, [truckId]);
    const sets = await setsFor(receiptId);
    res.status(status).json({
      truck: mapLoad(saved.rows, sets, partyUnitsMap.get(saved.rows[0].party_id) || []),
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
}

/** One truck with its load and its RR's live set/wagon balances (the Load screen needs only this). */
app.get('/api/loads/:truckId', requireAuth, async (req, res, next) => {
  try {
    const truckId = Number(req.params.truckId);
    if (!Number.isInteger(truckId) || truckId < 1) return res.status(400).json({ error: 'Choose a truck entry.' });
    const rows = await pool.query(`${loadSelect} WHERE t.id = $1 ORDER BY l.id`, [truckId]);
    if (!rows.rowCount) return res.status(404).json({ error: 'Truck entry not found.' });
    const first = rows.rows[0];
    const [sets, parties] = await Promise.all([setsFor(first.receipt_id), getPartiesWithUnits()]);
    const units = parties.find((party) => party.id === first.party_id)?.units || [];
    res.json({ truck: mapLoad(rows.rows, sets, units) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/loads', requireAuth, (req, res, next) => saveLoads(req, res, next, Number(req.body.truckId), 201));

/** Delete only the load entry of a truck. The truck stays, and its bags return to the set and wagon balance. */
app.delete('/api/loads/:truckId', requireAuth, async (req, res, next) => {
  try {
    const truckId = Number(req.params.truckId);
    const found = await pool.query(
      `SELECT l.id, l.bags, l.set_no, w.wagon_no, t.truck_no, t.sno, t.trip, r.rr_no, r.closed_at
       FROM loads l
       JOIN trucks t ON t.id = l.truck_id
       JOIN receipts r ON r.id = t.receipt_id
       LEFT JOIN wagons w ON w.id = l.wagon_id
       WHERE l.truck_id = $1
       ORDER BY l.id`,
      [truckId]
    );
    if (!found.rowCount) return res.status(404).json({ error: 'This truck has no load entry.' });
    const load = {
      ...found.rows[0],
      bags: found.rows.reduce((sum, item) => sum + Number(item.bags || 0), 0),
      set_no: [...new Set(found.rows.map((item) => item.set_no))].join(', '),
      wagon_no: found.rows.map((item) => item.wagon_no).filter(Boolean).join(', '),
    };
    if (load.closed_at) {
      return res.status(400).json({ error: 'This RR is closed. Reopen the RR before deleting a load entry.' });
    }
    await pool.query('DELETE FROM loads WHERE truck_id = $1', [truckId]);
    await writeAudit({
      userId: req.user.id,
      userName: req.user.name,
      userRole: req.user.role,
      source: clientSource(req),
      action: 'Deleted a load entry',
      detail: `Truck ${load.truck_no} (S.no ${load.sno}, Trip ${load.trip}), RR ${load.rr_no}: ${load.bags} bags from set ${load.set_no}${load.wagon_no ? `, wagon ${load.wagon_no}` : ''}`,
    });
    const saved = await pool.query(`${loadSelect} WHERE t.id = $1`, [truckId]);
    const row = saved.rows[0];
    res.json({ ok: true, truck: row ? mapLoad(saved.rows, await setsFor(row.receipt_id)) : null });
  } catch (error) {
    next(error);
  }
});

app.put('/api/loads/:truckId', requireAuth, (req, res, next) => saveLoads(req, res, next, Number(req.params.truckId || req.body.truckId), 200));

function mapParty(row) {
  return {
    id: row.id,
    name: row.name,
    contactPerson: row.contact_person || '',
    mobileNumber: row.mobile_number || '',
    address: row.address || '',
    status: row.status,
    unitCount: row.unit_count ?? 0,
  };
}

function mapUnit(row) {
  return {
    id: row.id,
    partyId: row.party_id,
    name: row.name,
    rate: Number(row.rate),
    status: row.status,
  };
}

app.get('/api/parties', requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT p.*, COUNT(u.id)::int AS unit_count
       FROM parties p
       LEFT JOIN party_units u ON u.party_id = p.id
       GROUP BY p.id
       ORDER BY p.name`
    );
    res.json({ parties: result.rows.map(mapParty) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/parties', requireAuth, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter the party name.' });
    const result = await pool.query(
      `INSERT INTO parties (name, contact_person, mobile_number, address)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, String(req.body.contactPerson || '').trim() || null, String(req.body.mobileNumber || '').trim() || null, String(req.body.address || '').trim() || null]
    );
    res.status(201).json({ party: mapParty({ ...result.rows[0], unit_count: 0 }) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That party is already saved.' });
    next(error);
  }
});

app.put('/api/parties/:id', requireAuth, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter the party name.' });
    const status = req.body.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const result = await pool.query(
      `UPDATE parties
       SET name = $1, contact_person = $2, mobile_number = $3, address = $4, status = $5
       WHERE id = $6
       RETURNING *`,
      [name, String(req.body.contactPerson || '').trim() || null, String(req.body.mobileNumber || '').trim() || null, String(req.body.address || '').trim() || null, status, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Party not found.' });
    const count = await pool.query('SELECT COUNT(*)::int AS unit_count FROM party_units WHERE party_id = $1', [req.params.id]);
    res.json({ party: mapParty({ ...result.rows[0], unit_count: count.rows[0].unit_count }) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That party is already saved.' });
    next(error);
  }
});

app.get('/api/parties/:id/units', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, party_id, name, rate, status FROM party_units WHERE party_id = $1 ORDER BY name`,
      [req.params.id]
    );
    res.json({ units: result.rows.map(mapUnit) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/parties/:id/units', requireAuth, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter the unit name.' });
    const party = await pool.query('SELECT id FROM parties WHERE id = $1', [req.params.id]);
    if (!party.rowCount) return res.status(404).json({ error: 'Party not found.' });
    const result = await pool.query(
      `INSERT INTO party_units (party_id, name) VALUES ($1, $2) RETURNING *`,
      [req.params.id, name]
    );
    res.status(201).json({ unit: mapUnit(result.rows[0]) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That unit is already saved for this party.' });
    next(error);
  }
});

/** Active parties with their active delivery units (for edit forms). */
app.get('/api/party-units', requireAuth, async (_req, res, next) => {
  try {
    res.json({ parties: await getPartiesWithUnits() });
  } catch (error) {
    next(error);
  }
});

app.put('/api/party-units/:id', requireAuth, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter the unit name.' });
    const status = req.body.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const result = await pool.query(
      `UPDATE party_units SET name = $1, status = $2 WHERE id = $3 RETURNING *`,
      [name, status, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Unit not found.' });
    res.json({ unit: mapUnit(result.rows[0]) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That unit is already saved for this party.' });
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'PDF must be 20 MB or smaller.' });
  }
  const status = error.status || 500;
  if (status >= 500) console.error(error);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server.' : error.message });
});

const port = Number(process.env.PORT || 4000);
await initDb();
app.listen(port, '0.0.0.0', () => {
  console.log(`KSP Goods Shed API listening on http://localhost:${port}`);
});
