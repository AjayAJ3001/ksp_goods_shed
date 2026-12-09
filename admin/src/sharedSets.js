/**
 * Shared wagons: a wagon's set no can be one set ("3") or several sets sharing it ("1,2").
 * A shared wagon is kept SEPARATE from its sets: its own total and balance.
 * A truck can take its bags under any of its sets; that is the set's consumption,
 * but it reduces only the shared wagon's balance (not the set's own balance).
 * A set's totalBags / bagsTaken / balanceBags are its own wagons only; `sharedTaken` = taken from shared wagons.
 * The same file is copied to admin/src/sharedSets.js; keep them identical.
 */

/** Colour for shared wagons everywhere (not one of the 10 trip colours). */
export const SHARED_COLOR = { bg: '#FDF4FF', line: '#C026D3', badge: '#A21CAF', ink: '#701A75' };

/** "1,2" / "1.2" / "2 1" -> ['1', '2']  (numbers, no repeats, sorted). */
export function setsOf(value) {
  const numbers = String(value ?? '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(numbers)].sort((a, b) => a - b).map(String);
}

export function isShared(value) {
  return setsOf(value).length > 1;
}

/** "Set 1 + 2" */
export function setsLabel(value) {
  return `Set ${setsOf(value).join(' + ')}`;
}

/**
 * Wagons grouped by set. A shared wagon appears under each of its sets,
 * with `setNos` and `shared` added so screens can colour it.
 * Returns [{ setNo, wagons }], sets in number order, wagons without a set under '—'.
 */
export function groupWagonsBySet(wagons) {
  const grouped = new Map();
  for (const wagon of wagons || []) {
    const setNos = setsOf(wagon.shedNo);
    const item = { ...wagon, setNos, shared: setNos.length > 1 };
    for (const setNo of setNos.length ? setNos : ['—']) {
      if (!grouped.has(setNo)) grouped.set(setNo, []);
      grouped.get(setNo).push(item);
    }
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => (Number(a) || 999) - (Number(b) || 999))
    .map(([setNo, items]) => ({ setNo, wagons: items }));
}

/** RR-level totals from its sets, each wagon counted once (shared wagons are listed under several sets). */
export function bagTotals(sets) {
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

/**
 * The shared wagons in an RR's sets list, each once: total, taken, balance and bags taken under each set.
 * Uses `sharedWagons` from the server when given; else works it out from the sets' wagons.
 */
export function sharedWagonsOf(sets, fromServer) {
  if (Array.isArray(fromServer)) return fromServer;
  const wagons = new Map();
  for (const set of sets || []) {
    for (const wagon of set.wagons || []) {
      if (wagon.shared && !wagons.has(wagon.id)) wagons.set(wagon.id, wagon);
    }
  }
  return [...wagons.values()].map((wagon) => ({
    id: wagon.id,
    wagonNo: wagon.wagonNo,
    setNos: wagon.setNos || [],
    totalBags: Number(wagon.articleCount) || 0,
    bagsTaken: (Number(wagon.articleCount) || 0) - (Number(wagon.balanceBags) || 0),
    balanceBags: Number(wagon.balanceBags) || 0,
    bySet: (wagon.setNos || []).map((setNo) => ({ setNo, bags: Number(wagon.takenBySet?.[setNo]) || 0 })),
  }));
}

/** Is this wagon (by id) a shared wagon in these sets? */
export function isSharedWagon(sets, wagonId) {
  return (sets || []).some((set) => (set.wagons || []).some((wagon) => Number(wagon.id) === Number(wagonId) && wagon.shared));
}

/**
 * The sets a wagon belongs to, from an RR's sets list (a shared wagon is listed under each of its sets).
 * Returns e.g. ['1', '2'] for a shared wagon, ['3'] for a normal one.
 */
export function wagonSetNos(sets, wagonId) {
  const found = [];
  for (const set of sets || []) {
    const wagon = (set.wagons || []).find((item) => Number(item.id) === Number(wagonId));
    if (!wagon) continue;
    if (Array.isArray(wagon.setNos) && wagon.setNos.length) return setsOf(wagon.setNos.join(','));
    found.push(String(set.setNo));
  }
  return setsOf(found.join(','));
}

/**
 * How a load line shows its set.
 * `label`: the set chosen for this line ("1"), even when the wagon is shared by sets 1,2,3.
 * `all`: every set of the wagon ("1,2,3"); `shared`: the wagon belongs to more than one set.
 */
export function lineSets(sets, line) {
  const nos = wagonSetNos(sets, line?.wagonId);
  const chosen = line?.setNo != null && line.setNo !== '' ? String(line.setNo) : '';
  const label = chosen || nos.join(',');
  return { label, all: nos.length ? nos.join(',') : label, shared: nos.length > 1 };
}

/** Text for view and print: "1", or "1 (Shared wagon: Sets 1,2,3)". */
export function lineSetText(sets, line) {
  const info = lineSets(sets, line);
  return info.shared ? `${info.label} (Shared wagon: Sets ${info.all})` : info.label;
}

/** Set text for a whole load (all its lines): the chosen sets, e.g. "1, 3". */
export function loadSetsLabel(sets, lines) {
  return [...new Set((lines || []).map((line) => lineSets(sets, line).label).filter(Boolean))].join(', ');
}
