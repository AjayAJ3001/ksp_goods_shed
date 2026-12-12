/**
 * Regression check for the eT-RR reader: reads every PDF in backend/test-rr/ and checks that the
 * wagon list matches the RR's own wagon count and total bags.
 *   npm run check-rr
 * Put any RR PDF that ever read wrongly into backend/test-rr/ so it is checked from then on.
 * (test-rr/ is not committed: the PDFs contain party / GST details.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEtRr } from '../src/parseReceipt.js';

const folder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../test-rr');
const files = fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.toLowerCase().endsWith('.pdf')).sort() : [];
if (!files.length) {
  console.log(`No PDFs in ${folder}. Put sample eT-RR PDFs there.`);
  process.exit(0);
}

let failed = 0;
for (const name of files) {
  const started = Date.now();
  try {
    const rr = await parseEtRr(fs.readFileSync(path.join(folder, name)));
    const check = rr.check;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const line = `RR ${rr.rrNo}: wagons ${check.readWagons}/${check.expectedWagons ?? '?'} · bags ${check.readArticles}/${check.expectedArticles ?? '?'} · ${secs}s`;
    if (check.ok) {
      console.log(`PASS  ${name}  ${line}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${name}  ${line}\n      ${check.problems.join('\n      ')}`);
    }
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}  ${error.message}`);
  }
}
console.log(failed ? `\n${failed} of ${files.length} RR PDFs failed.` : `\nAll ${files.length} RR PDFs read correctly.`);
process.exit(failed ? 1 : 0);
