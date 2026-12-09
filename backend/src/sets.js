/**
 * Set and shared-wagon bag maths (no database access), used by index.js.
 */

/** "1,2" -> ['1', '2'] */
export function wagonSets(shedNo) {
  return String(shedNo ?? '').split(',').map((part) => part.trim()).filter(Boolean);
}

/**
 * Sets of each RR, with their wagons.
 *
 * A shared wagon ("1,2") is kept SEPARATE from its sets:
 * - A set's totalBags / bagsTaken / balanceBags count only its OWN wagons (wagons in that set alone).
 * - Bags a truck takes from a shared wagon reduce only that shared wagon's balance.
 *   They show under the chosen set as `sharedTaken` (consumption), not in the set's own balance.
 * - The shared wagon is still listed in each of its sets' `wagons`, so load entry can choose it,
 *   with `takenBySet` (bags taken from it under each set).
 * Per set: totalBags - bagsTaken = balanceBags. RR: own set totals + shared wagon totals.
 */
export function buildSets(wagonRows, takenRows) {
  // Bags taken from each wagon, split by the set chosen on the load.
  const takenBySet = new Map(); // wagonId -> Map(setNo -> bags)
  for (const row of takenRows) {
    if (!takenBySet.has(row.wagon_id)) takenBySet.set(row.wagon_id, new Map());
    const bySet = takenBySet.get(row.wagon_id);
    const key = String(row.set_no);
    bySet.set(key, (bySet.get(key) || 0) + Number(row.bags || 0));
  }
  const wagons = wagonRows.map((row) => {
    const setNos = wagonSets(row.shed_no);
    const bySet = takenBySet.get(row.id) || new Map();
    const used = [...bySet.values()].reduce((sum, bags) => sum + bags, 0);
    return {
      id: row.id,
      sno: row.sno,
      wagonNo: row.wagon_no,
      articleCount: Number(row.article_count) || 0,
      bagsTaken: used,
      balanceBags: (Number(row.article_count) || 0) - used,
      setNos,
      shared: setNos.length > 1,
      takenBySet: Object.fromEntries(bySet),
    };
  });
  // Every set no used by a wagon; a wagon without a set goes under null.
  const setNos = [...new Set(wagons.flatMap((wagon) => (wagon.setNos.length ? wagon.setNos : [null])))]
    .sort((a, b) => (a === null ? 999 : Number(a)) - (b === null ? 999 : Number(b)));
  return setNos.map((setNo) => {
    const inSet = wagons.filter((wagon) => (setNo === null ? !wagon.setNos.length : wagon.setNos.includes(setNo)));
    const own = inSet.filter((wagon) => !wagon.shared);
    const shared = inSet.filter((wagon) => wagon.shared);
    const totalBags = own.reduce((sum, wagon) => sum + wagon.articleCount, 0);
    const bagsTaken = own.reduce((sum, wagon) => sum + wagon.bagsTaken, 0);
    return {
      setNo,
      totalBags,
      bagsTaken,
      balanceBags: totalBags - bagsTaken,
      // Taken under this set from shared wagons: shown as consumption, reduces the shared wagon only.
      sharedTaken: shared.reduce((sum, wagon) => sum + (wagon.takenBySet[String(setNo)] || 0), 0),
      wagons: inSet,
    };
  });
}

/** The shared wagons of an RR (from its sets), each once, with bags taken under each of its sets. */
export function sharedWagonsOf(sets) {
  const wagons = new Map();
  for (const set of sets || []) {
    for (const wagon of set.wagons || []) {
      if (wagon.shared && !wagons.has(wagon.id)) wagons.set(wagon.id, wagon);
    }
  }
  return [...wagons.values()].map((wagon) => ({
    id: wagon.id,
    sno: wagon.sno,
    wagonNo: wagon.wagonNo,
    setNos: wagon.setNos,
    totalBags: wagon.articleCount,
    bagsTaken: wagon.bagsTaken,
    balanceBags: wagon.balanceBags,
    bySet: wagon.setNos.map((setNo) => ({ setNo, bags: wagon.takenBySet?.[setNo] || 0 })),
  }));
}

