import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker } from 'tesseract.js';
import { matchHeaderLine } from './parseReceipt.js';
import { checkWagons, declaredFigures } from './rrCheck.js';

const require = createRequire(import.meta.url);
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
  require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')
).href;

const SCALE = 4;
const PHRASE = /electronically\s+transmitted\s+railway\s+receipt|\(e\s*t\s*-\s*rr\)/i;

class NodeCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  }

  reset(entry, width, height) {
    entry.canvas.width = width;
    entry.canvas.height = height;
  }

  destroy(entry) {
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    entry.canvas = null;
    entry.context = null;
  }
}

let workerPromise;

function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('eng').then(async (worker) => {
      await worker.setParameters({ tessedit_pageseg_mode: '6' });
      return worker;
    }).catch((error) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

function fail(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function pixelsOf(canvas) {
  const { width, height } = canvas;
  return { width, height, data: canvas.getContext('2d').getImageData(0, 0, width, height).data };
}

function inkInRow(pixels, y, x0, x1) {
  const start = Math.max(0, x0);
  const end = Math.min(pixels.width, x1);
  let count = 0;
  let seen = 0;
  const row = y * pixels.width;
  for (let x = start; x < end; x += 2) {
    seen += 1;
    if (pixels.data[(row + x) * 4] < 128) count += 1;
  }
  return seen ? count / seen : 0;
}

function bandsFrom(flags, gap, minHeight = 1) {
  const bands = [];
  flags.forEach((on, y) => {
    if (!on) return;
    const last = bands.at(-1);
    if (last && y - last.end <= gap) last.end = y;
    else bands.push({ start: y, end: y });
  });
  return bands.filter((band) => band.end - band.start + 1 >= minHeight);
}

/** Y of every full-width horizontal rule on the page (table borders). */
function rulesOn(pixels) {
  const flags = new Array(pixels.height).fill(false);
  for (let y = 0; y < pixels.height; y += 1) {
    if (inkInRow(pixels, y, 30, pixels.width - 30) > 0.55) flags[y] = true;
  }
  return bandsFrom(flags, 2).map((band) => band.start);
}

/** Spaces between two rules, biggest first: one of them is the wagon table (small RRs have short tables). */
function tablesOn(pixels) {
  const edges = rulesOn(pixels);
  const spans = [];
  for (let index = 0; index < edges.length - 1; index += 1) {
    const top = edges[index];
    const bottom = edges[index + 1];
    if (bottom - top > SCALE * 12) spans.push({ top, bottom, span: bottom - top });
  }
  return spans.sort((a, b) => b.span - a.span);
}

/**
 * A continuation page (wagon rows carried over, no column headings): the rows sit between
 * the bottom of the grey eT-RR box at the top and the next rule (above "Total:").
 */
function continuationTableOn(pixels) {
  const edges = rulesOn(pixels);
  if (edges.length < 3) return null;
  const top = edges[1];
  const bottom = edges[2];
  if (top > pixels.height * 0.2 || bottom - top < SCALE * 8) return null;
  return { top, bottom, span: bottom - top };
}

function cropPng(canvas, x, y, width, height, scaleUp = 1) {
  const left = Math.max(0, Math.round(x));
  const top = Math.max(0, Math.round(y));
  const wide = Math.max(1, Math.min(canvas.width - left, Math.round(width)));
  const high = Math.max(1, Math.min(canvas.height - top, Math.round(height)));
  const out = createCanvas(wide * scaleUp, high * scaleUp);
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, wide * scaleUp, high * scaleUp);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(canvas, left, top, wide, high, 0, 0, wide * scaleUp, high * scaleUp);
  return out.toBuffer('image/png');
}

function linesOf(text) {
  return String(text || '')
    .split(/\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function headerFrom(text) {
  const lines = linesOf(text);
  const candidates = [...lines];
  for (let index = 0; index < lines.length - 1; index += 1) {
    candidates.push(`${lines[index]} ${lines[index + 1]}`);
  }
  const header = candidates.map(matchHeaderLine).find(Boolean) || null;
  const commodityLine = candidates.find((line) => /commodity description\s*:/i.test(line)) || '';
  const commodityMatch = commodityLine.match(/Commodity Description\s*:\s*(.+)/i);
  const codesLine = candidates.find((line) => /consignor code:/i.test(line)) || text;
  const codes = String(codesLine).match(/Consignor Code:\s*(\S+)\s+Consignee Code:\s*(\S+)/i);
  return {
    header,
    commodityDescription: commodityMatch ? commodityMatch[1].trim() : '',
    consignorCode: codes ? codes[1] : null,
    consigneeCode: codes ? codes[2] : null,
  };
}

function wordsFromTsv(tsv, originX, originY) {
  return String(tsv || '').split('\n').slice(1).map((line) => {
    const parts = line.split('\t');
    if (parts[0] !== '5') return null;
    const text = parts.slice(11).join('\t').trim();
    if (!text) return null;
    const x0 = Number(parts[6]) + originX;
    return { text, x0, x1: x0 + Number(parts[8]), y0: Number(parts[7]) + originY };
  }).filter((word) => word && Number.isFinite(word.x0));
}

function wordText(word) {
  return word.text.replace(/[^A-Za-z]/g, '').toLowerCase();
}

function wordNamed(words, name) {
  const exact = words.find((word) => wordText(word) === name);
  if (exact || name.length < 4) return exact;
  return words.find((word) => {
    const text = wordText(word);
    if (text.length < name.length - 1 || text.length > name.length + 1) return false;
    let misses = 0;
    const length = Math.max(text.length, name.length);
    for (let index = 0; index < length; index += 1) {
      if (text[index] !== name[index]) misses += 1;
    }
    return misses <= 1;
  });
}

function serialBands(pixels, x0, x1, top, bottom) {
  const flags = [];
  for (let y = top; y < bottom; y += 1) flags[y] = inkInRow(pixels, y, x0, x1) > 0.02;
  const raw = bandsFrom(flags, 3, 3).filter((band) => band.end > top && band.start < bottom);
  const merged = [];
  for (const band of raw) {
    const last = merged.at(-1);
    if (last && band.start - last.end <= SCALE * 6) last.end = band.end;
    else merged.push({ start: band.start, end: band.end });
  }
  return merged;
}

function pairWagonNumbers(lines) {
  const parts = lines.map((line) => line.replace(/\D/g, '')).filter(Boolean);
  const numbers = [];
  for (let index = 0; index < parts.length;) {
    const current = parts[index];
    const next = parts[index + 1] || '';
    if (current.length >= 10) {
      numbers.push(current);
      index += 1;
    } else if (current.length >= 6 && next.length >= 2 && next.length <= 4 && current.length + next.length >= 10) {
      numbers.push(current + next);
      index += 2;
    } else {
      return null;
    }
  }
  return numbers;
}

async function readFields(buffer, whitelist) {
  const field = await getWorker();
  await field.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: whitelist });
  const result = await field.recognize(buffer);
  return linesOf(result.data.text);
}

async function refineTypes(types, bands, canvas, x, width) {
  if (types.length !== bands.length) return types;
  const counts = new Map();
  types.forEach((type) => counts.set(type, (counts.get(type) || 0) + 1));
  const trusted = new Set([...counts.entries()].filter(([, count]) => count >= 2).map(([type]) => type));
  if (![...counts.values()].some((count) => count === 1)) return types;
  const field = await getWorker();
  const refined = [...types];
  for (let index = 0; index < types.length; index += 1) {
    if (trusted.has(types[index])) continue;
    const band = bands[index];
    await field.setParameters({
      tessedit_pageseg_mode: '7',
      tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    });
    const read = await field.recognize(cropPng(canvas, x, band.start - 1, width, band.end - band.start + 4, 3));
    const line = linesOf(read.data.text).find((item) => trusted.has(item));
    if (line) refined[index] = line;
  }
  await field.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  return refined;
}

/** Column positions (x) of the wagon table, read from its headings. */
async function wagonLayout(canvas, pixels, table) {
  const headerLeft = 20;
  const headerTop = table.top - SCALE * 28;
  const headerPng = cropPng(canvas, headerLeft, headerTop, pixels.width - 40, SCALE * 26);
  const text = await getWorker();
  await text.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  const headerRead = await text.recognize(headerPng, {}, { text: true, tsv: true });
  if (!/number/i.test(headerRead.data.text) || !/article/i.test(headerRead.data.text)) return null;
  const words = wordsFromTsv(headerRead.data.tsv, headerLeft, headerTop).sort((a, b) => a.x0 - b.x0);
  const serial = wordNamed(words, 'no');
  const owning = wordNamed(words, 'rly');
  const type = wordNamed(words, 'type');
  const number = wordNamed(words, 'number');
  const article = wordNamed(words, 'article');
  if (!serial || !owning || !type || !number || !article) return null;
  const nextAfter = (word) => words.find((item) => item.x0 > word.x1 + 4);
  return {
    serialLeft: serial.x0 - 4,
    serialRight: Math.min(owning.x0 - 4, serial.x0 + 42),
    owningLeft: owning.x0 - 6,
    owningWidth: Math.max(12, type.x0 - owning.x0 - 4),
    typeLeft: type.x0 - 8,
    typeWidth: Math.max(20, number.x0 - type.x0 - 2),
    articleLeft: article.x0 - 8,
    articleWidth: Math.max(24, (nextAfter(article)?.x0 || article.x1 + 48) - article.x0 - 4),
    numberLeft: number.x0 - 8,
    numberRight: Math.min((nextAfter(number)?.x0 || number.x1 + 80) - 12, number.x0 + SCALE * 34),
  };
}

const VALID = {
  serial: (value) => /^\d{1,3}$/.test(value),
  railway: (value) => /^[A-Z]{2,4}$/.test(value),
  type: (value) => /^[A-Z][A-Z0-9]{2,}$/.test(value),
  article: (value) => /^\d{1,6}$/.test(value),
  wagonNo: (value) => /^\d{10,11}$/.test(value),
};

/** Read one cell (one wagon row of one column) on its own, enlarged: used when the column read misses it. */
async function readCell(canvas, x, width, band, pitch, whitelist, twoLines = false) {
  const top = band.start - 4;
  const height = twoLines ? Math.round(pitch * 0.85) : band.end - band.start + 8;
  const field = await getWorker();
  await field.setParameters({ tessedit_pageseg_mode: twoLines ? '6' : '7', tessedit_char_whitelist: whitelist });
  const read = await field.recognize(cropPng(canvas, x, top, width, height, 3));
  return linesOf(read.data.text);
}

/**
 * One value per wagon row for a column: the whole-column read when it lines up with the rows,
 * and every missing or unclear cell read again on its own.
 */
async function columnValues(fromColumn, rowCount, valid, readOne) {
  const values = fromColumn.length === rowCount ? [...fromColumn] : new Array(rowCount).fill('');
  for (let index = 0; index < rowCount; index += 1) {
    if (valid(values[index])) continue;
    const again = await readOne(index);
    if (again && (valid(again) || !values[index])) values[index] = again;
  }
  return values;
}

/** Serial numbers run 1, 2, 3… down the table: take the start most rows agree on, so one misread (11 → "1") cannot break it. */
function serialsFor(read, rowCount) {
  const votes = new Map();
  read.forEach((value, index) => {
    if (!VALID.serial(value)) return;
    const start = Number(value) - index;
    votes.set(start, (votes.get(start) || 0) + 1);
  });
  const [start] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0] || [1];
  return Array.from({ length: rowCount }, (_, index) => start + index);
}

/** Read the wagon rows inside `table` using the column positions in `layout`. */
async function wagonRows(canvas, pixels, table, layout, minRows) {
  const bands = serialBands(pixels, layout.serialLeft, layout.serialRight, table.top + 3, table.bottom - 2);
  if (bands.length < minRows) return [];
  const gaps = bands.slice(1).map((band, index) => band.start - bands[index].start).sort((a, b) => a - b);
  const pitch = gaps[Math.floor(gaps.length / 2)] || SCALE * 16;
  const dataTop = bands[0].start - 2;
  const dataBottom = Math.min(bands.at(-1).end + Math.round(pitch * 0.55), table.bottom - 1);
  const rowCount = bands.length;

  const column = (x, width, scaleUp = 1) => cropPng(canvas, x, dataTop, width, dataBottom - dataTop, scaleUp);
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const DIGITS = '0123456789';
  const cell = (x, width, whitelist, twoLines = false) => async (index) => {
    const lines = await readCell(canvas, x, width, bands[index], pitch, whitelist, twoLines);
    return twoLines ? lines.map((line) => line.replace(/\D/g, '')).join('') : (lines[0] || '').replace(/\s+/g, '');
  };

  const serialRead = await readFields(column(layout.serialLeft, layout.serialRight - layout.serialLeft), DIGITS);
  const serials = serialsFor(
    await columnValues(serialRead.filter((line) => /^\d+$/.test(line)), rowCount, VALID.serial,
      cell(layout.serialLeft, layout.serialRight - layout.serialLeft, DIGITS)),
    rowCount,
  );

  const railways = await columnValues(
    (await readFields(column(layout.owningLeft, layout.owningWidth), LETTERS)).filter((line) => /^[A-Z]+$/.test(line)),
    rowCount, VALID.railway, cell(layout.owningLeft, layout.owningWidth, LETTERS),
  );

  const typeRead = (await readFields(column(layout.typeLeft, layout.typeWidth), LETTERS + DIGITS))
    .filter((line) => /^[A-Z][A-Z0-9]+$/.test(line));
  const types = await refineTypes(
    await columnValues(typeRead, rowCount, VALID.type, cell(layout.typeLeft, layout.typeWidth, LETTERS + DIGITS)),
    bands, canvas, layout.typeLeft, layout.typeWidth,
  );

  const articles = await columnValues(
    (await readFields(column(layout.articleLeft, layout.articleWidth), DIGITS)).filter((line) => /^\d+$/.test(line)),
    rowCount, VALID.article, cell(layout.articleLeft, layout.articleWidth, DIGITS),
  );

  const numberWidth = layout.numberRight - layout.numberLeft;
  const wagonNos = await columnValues(
    pairWagonNumbers(await readFields(column(layout.numberLeft, numberWidth, 2), DIGITS)) || [],
    rowCount, VALID.wagonNo, cell(layout.numberLeft, numberWidth, DIGITS, true),
  );

  // A row is kept when its wagon number and bag count are clear; railway / type are kept as read.
  // Rows that are not clear are reported (never dropped silently), so the upload check can name them.
  const rows = serials.map((sno, index) => ({
    sno,
    owningRly: railways[index] || '',
    wagonType: types[index] || '',
    wagonNo: wagonNos[index],
    articleCount: Number(articles[index]),
    shedNo: '',
  }));
  const clear = (wagon) => VALID.wagonNo(wagon.wagonNo) && VALID.article(String(wagon.articleCount));
  return { wagons: rows.filter(clear), unread: rows.filter((wagon) => !clear(wagon)).map((wagon) => wagon.sno) };
}

/** The "Total:" row just under the wagon table: its No of Article figure, or null. */
async function totalUnder(canvas, pixels, table, layout) {
  const next = rulesOn(pixels).find((y) => y > table.bottom + 4);
  if (!next || next - table.bottom > SCALE * 30) return null;
  const text = await getWorker();
  await text.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  const row = await text.recognize(cropPng(canvas, 20, table.bottom + 2, pixels.width - 40, next - table.bottom - 2, 2));
  if (!/total/i.test(row.data.text)) return null;
  const digits = await readFields(cropPng(canvas, layout.articleLeft, table.bottom + 2, layout.articleWidth, next - table.bottom - 2, 2), '0123456789');
  const value = Number((digits[0] || '').replace(/\D/g, ''));
  return value > 0 ? value : null;
}

/** Wagons on a page that has the wagon table with its headings. */
async function wagonsFrom(canvas, pixels) {
  // Try the biggest spaces first; the wagon table is the one with the wagon headings above it.
  for (const table of tablesOn(pixels).slice(0, 4)) {
    const layout = await wagonLayout(canvas, pixels, table);
    if (!layout) continue;
    const rows = await wagonRows(canvas, pixels, table, layout, 1);
    return { ...rows, layout, total: await totalUnder(canvas, pixels, table, layout) };
  }
  return { wagons: [], unread: [], layout: null, total: null };
}

/**
 * Wagons carried over to the next page without headings (e.g. 39-42 after 1-38):
 * read with the previous page's columns; kept only if the numbering continues.
 */
async function continuedWagonsFrom(canvas, pixels, layout, lastSno) {
  const table = continuationTableOn(pixels);
  if (!table) return { wagons: [], unread: [], total: null };
  const rows = await wagonRows(canvas, pixels, table, layout, 1);
  const first = rows.wagons[0]?.sno ?? rows.unread[0];
  if (first !== lastSno + 1) return { wagons: [], unread: [], total: null };
  return { ...rows, total: await totalUnder(canvas, pixels, table, layout) };
}

/** "Wagons: N" and "No of Articles: M" printed on page 1. */
async function declaredOn(canvas) {
  const text = await getWorker();
  await text.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  const read = await text.recognize(cropPng(canvas, 16, canvas.height * 0.22, canvas.width * 0.62, canvas.height * 0.56));
  return declaredFigures(read.data.text);
}

async function renderPages(buffer) {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    isEvalSupported: false,
    CanvasFactory: NodeCanvasFactory,
    isOffscreenCanvasSupported: false,
  }).promise;
  const pages = [];
  const factory = new NodeCanvasFactory();
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: SCALE });
    const entry = factory.create(viewport.width, viewport.height);
    entry.context.fillStyle = '#ffffff';
    entry.context.fillRect(0, 0, viewport.width, viewport.height);
    await page.render({ canvasContext: entry.context, viewport }).promise;
    const image = entry.context.getImageData(0, 0, viewport.width, viewport.height);
    const { data } = image;
    for (let index = 0; index < data.length; index += 4) {
      const value = data[index] < 150 && data[index + 1] < 150 && data[index + 2] < 150 ? 0 : 255;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
    entry.context.putImageData(image, 0, 0);
    pages.push(entry.canvas);
  }
  await doc.destroy();
  return pages;
}

export async function parseOutlinedEtRr(buffer) {
  const pages = await renderPages(buffer);
  try {
    const text = await getWorker();
    await text.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
    let found = null;
    for (const canvas of pages) {
      const png = cropPng(canvas, 16, canvas.height * 0.012, canvas.width - 32, canvas.height * 0.1);
      const read = await text.recognize(png);
      if (!PHRASE.test(read.data.text)) continue;
      const parsed = headerFrom(read.data.text);
      if (parsed.header && parsed.commodityDescription) {
        found = parsed;
        break;
      }
    }
    if (!found) return null;

    const wagons = [];
    const unread = [];
    let layout = null;
    let tableTotal = null;
    for (const canvas of pages) {
      const pixels = pixelsOf(canvas);
      let page = await wagonsFrom(canvas, pixels);
      if (!page.wagons.length && !page.unread.length && layout) {
        // No headings on this page: the wagon list may continue here from the page before.
        const lastSno = Math.max(0, ...wagons.map((wagon) => wagon.sno), ...unread);
        page = await continuedWagonsFrom(canvas, pixels, layout, lastSno);
      }
      if (page.wagons.length || page.unread.length) {
        wagons.push(...page.wagons);
        unread.push(...page.unread);
        layout = page.layout || layout;
        tableTotal = page.total ?? tableTotal;
      }
    }
    if (!wagons.length) {
      throw fail('Could not read wagon rows (S.no, owning railway, type, wagon no, articles) from the eT-RR.');
    }

    return {
      rrNo: found.header.rrNo,
      rrDate: found.header.rrDate,
      fnr: found.header.fnr,
      stationFrom: found.header.stationFrom,
      stationTo: found.header.stationTo,
      commodityDescription: found.commodityDescription,
      consignorCode: found.consignorCode,
      consigneeCode: found.consigneeCode,
      rrLine: found.header.line,
      commodityLine: `Commodity Description: ${found.commodityDescription}`,
      wagons,
      // Wagons read vs the RR's own "Wagons:", "No of Articles:" and "Total:" figures.
      check: checkWagons(wagons, await declaredOn(pages[0]), tableTotal, unread),
    };
  } finally {
    for (const canvas of pages) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
