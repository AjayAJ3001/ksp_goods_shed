/**
 * Self-check of a read eT-RR: the wagon list read from the PDF must match the RR's own figures
 * ("Wagons: N" and "No of Articles: M" on page 1, and the "Total:" row under the wagon table).
 * When it does not, the upload is flagged and cannot be saved without the user confirming it,
 * so a short or wrong wagon list is never saved silently.
 */

function toNumber(value) {
  const number = Number(String(value ?? '').replace(/[^\d]/g, ''));
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** "Wagons: 42" / "No of Articles: 41822" from the RR's text (any reader). */
export function declaredFigures(text) {
  const source = String(text || '');
  const wagons = source.match(/\bWagons\s*[:;.]?\s*(\d{1,3})\b/i);
  const articles = source.match(/No\.?\s*of\s*Articles\s*[:;.]?\s*(\d[\d,]{0,8})/i);
  return {
    wagons: wagons ? toNumber(wagons[1]) : null,
    articles: articles ? toNumber(articles[1]) : null,
  };
}

/**
 * Compare the wagons read with the RR's figures.
 * declared: { wagons, articles } from page 1; tableTotal: the "Total:" row's articles (or null).
 */
export function checkWagons(wagons, declared = {}, tableTotal = null, unreadRows = []) {
  const list = wagons || [];
  const readWagons = list.length;
  const readArticles = list.reduce((sum, wagon) => sum + (Number(wagon.articleCount) || 0), 0);
  const expectedWagons = toNumber(declared.wagons);
  // Two sources for the bag total: when they disagree, the one matching the read total wins (one misread cannot block).
  const totals = [toNumber(declared.articles), toNumber(tableTotal)].filter(Boolean);
  const expectedArticles = totals.includes(readArticles) ? readArticles : (totals[0] ?? null);

  const serials = new Set(list.map((wagon) => Number(wagon.sno)));
  const highest = Math.max(expectedWagons || 0, ...serials, 0);
  const missing = [];
  for (let sno = 1; sno <= highest; sno += 1) if (!serials.has(sno)) missing.push(sno);

  const problems = [];
  if (expectedWagons != null && readWagons !== expectedWagons) {
    problems.push(`The RR says ${expectedWagons} wagons but ${readWagons} were read.`);
  }
  if (missing.length) problems.push(`Wagon S.no not read: ${missing.join(', ')}.`);
  if (expectedArticles != null && readArticles !== expectedArticles) {
    problems.push(`The RR says ${expectedArticles} bags in total but the wagons read add up to ${readArticles}.`);
  }
  if ((unreadRows || []).length) problems.push(`Rows that could not be read clearly: ${unreadRows.join(', ')}.`);
  if (expectedWagons == null && expectedArticles == null) {
    problems.push('Could not read the wagon count / total bags printed on the RR to check against. Check the wagon list with the PDF.');
  }

  return {
    ok: problems.length === 0,
    expectedWagons,
    expectedArticles,
    readWagons,
    readArticles,
    missing,
    problems,
  };
}
