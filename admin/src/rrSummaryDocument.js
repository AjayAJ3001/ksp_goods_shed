import { brandHeader } from './printBrand';

/** RR SUMMARY REPORT: same content as the mobile app's report (trucks used, bags, balance, set-wise, trucks). */

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function show(value) {
  return escapeHtml(value === 0 || value ? value : '—');
}

export function summaryFields(rr) {
  return [
    ['RR No', rr.rrNo],
    ['RR Date', rr.rrDate],
    ['FNR', rr.fnr],
    ['Party name', rr.partyName],
    ['Station From', rr.stationFrom],
    ['Station To', rr.stationTo],
    ['Commodity', rr.commodityDescription],
    ['Wagons', rr.wagonCount],
    ['Total RR bags', rr.totalBags ?? 0],
    ['Bags taken', rr.bagsTaken ?? 0],
    ['Balance bags', rr.balanceBags ?? 0],
    ['Trucks used', rr.vehicleCount ?? 0],
  ];
}

function fieldRows(fields) {
  const rows = [];
  for (let index = 0; index < fields.length; index += 2) {
    const pair = fields.slice(index, index + 2);
    rows.push(`<tr>${pair.map(([label, value]) => `<td><span class="k">${escapeHtml(label)}</span><span class="v">${show(value)}</span></td>`).join('')}${pair.length === 1 ? '<td></td>' : ''}</tr>`);
  }
  return rows.join('');
}

export function summaryDocument(rr) {
  const setRows = (rr.sets || []).map((set) => `
    <tr><td>Set ${show(set.setNo)}${set.sharedTaken ? `<br/><b style="color:#A21CAF">+ ${escapeHtml(set.sharedTaken)} from shared wagon</b>` : ''}</td><td>${show(set.totalBags)}</td><td>${show(set.bagsTaken)}</td><td>${show(set.balanceBags)}</td><td>${show(set.vehicleCount)}</td></tr>`).join('');
  // Shared wagons: separate rows with their own balance and which set took how many.
  const shared = rr.sharedWagons || [];
  const sharedRows = shared.map((wagon) => `
    <tr style="background:#FDF4FF"><td>Shared wagon ${escapeHtml(wagon.wagonNo)} (Sets ${escapeHtml(wagon.setNos.join(','))})<br/><b style="color:#A21CAF">${escapeHtml(wagon.bySet.map((part) => `Set ${part.setNo}: ${part.bags}`).join(' · '))}</b></td><td>${show(wagon.totalBags)}</td><td>${show(wagon.bagsTaken)}</td><td>${show(wagon.balanceBags)}</td><td></td></tr>`).join('');
  const sum = (list, key) => list.reduce((total, item) => total + (Number(item[key]) || 0), 0);
  const sets = rr.sets || [];
  const totalRow = sets.length
    ? `<tr style="font-weight:800;background:#FFF6DB"><td>TOTAL</td><td>${show(sum(sets, 'totalBags') + sum(shared, 'totalBags'))}</td><td>${show(sum(sets, 'bagsTaken') + sum(shared, 'bagsTaken'))}</td><td>${show(sum(sets, 'balanceBags') + sum(shared, 'balanceBags'))}</td><td>${show(rr.vehicleCount)}</td></tr>`
    : '';
  const truckRows = (rr.vehicles || []).map((v) => `
    <tr><td>${show(v.sno)}</td><td>${show(v.truckNo)}</td><td>${show(v.trip)}</td><td>Set ${show(v.setNo)}</td><td>${show(v.wagonNo)}</td><td>${show(v.bags)}</td><td>${show(v.deliveryTo)}</td></tr>`).join('');
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>RR ${escapeHtml(rr.rrNo)} summary</title>
  <style>
    @page { size: A4; margin: 14mm 14mm 16mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #122033; margin: 24px; }
    @media print { body { margin: 0; } }
    .rule { height: 4px; background: #0B1B33; border-bottom: 4px solid #E0A020; margin: 10px 0 14px; }
    .doc { text-align: center; font-size: 13px; letter-spacing: 0.22em; font-weight: 800; color: #0f6e8c; }
    .ref { text-align: center; font-size: 20px; font-weight: 800; margin: 4px 0 16px; }
    .meta { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
    .meta td { width: 50%; vertical-align: top; padding: 8px 10px; border: 1px solid #d5e1ec; }
    .k { display: block; font-size: 10px; color: #5d6d7e; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .v { display: block; font-size: 14px; font-weight: 700; margin-top: 3px; }
    h2 { margin: 16px 0 6px; font-size: 16px; color: #0B1B33; }
    table.data { width: 100%; border-collapse: collapse; margin-top: 8px; }
    table.data th, table.data td { border: 1px solid #d5e1ec; padding: 7px 8px; text-align: left; font-size: 12px; }
    table.data th { background: #0B1B33; color: #fff; }
    table.data tr { page-break-inside: avoid; }
    .auth { margin-top: 28px; display: flex; justify-content: flex-end; page-break-inside: avoid; }
    .auth-box { width: 62mm; text-align: center; }
    .sign { height: 22mm; border-bottom: 1px solid #122033; margin-bottom: 6px; }
    .who { font-size: 13px; font-weight: 800; letter-spacing: 0.06em; color: #0B1B33; }
  </style>
</head>
<body>
  ${brandHeader('page')}
  <div class="rule"></div>
  <div class="doc">RR SUMMARY REPORT</div>
  <div class="ref">RR ${escapeHtml(rr.rrNo)}</div>
  <table class="meta">${fieldRows(summaryFields(rr))}</table>
  <h2>Set-wise bags</h2>
  <table class="data">
    <thead><tr><th>Set</th><th>Total bags</th><th>Bags taken</th><th>Balance</th><th>Trucks</th></tr></thead>
    <tbody>${setRows ? setRows + sharedRows + totalRow : '<tr><td colspan="5">No sets</td></tr>'}</tbody>
  </table>
  ${shared.length ? `<p style="font-size:11px;color:#701A75">Set rows are each set's own wagons. A shared wagon is kept separately: bags a set takes from it ("+ … from shared wagon") reduce only the shared wagon's balance.</p>` : ''}
  <h2>Trucks</h2>
  <table class="data">
    <thead><tr><th>S.no</th><th>Truck number</th><th>Trip</th><th>Set</th><th>Wagon no</th><th>Bags</th><th>Delivery to</th></tr></thead>
    <tbody>${truckRows || '<tr><td colspan="7">No truck has taken bags yet</td></tr>'}</tbody>
  </table>
  <div class="auth"><div class="auth-box"><div class="sign"></div><div class="who">KSP Authorised</div></div></div>
</body>
</html>`;
}

function fileName(rr) {
  return `RR-${rr.rrNo}-summary.html`;
}

/** View: open the report in a new browser tab. */
export function viewSummary(rr) {
  const url = URL.createObjectURL(new Blob([summaryDocument(rr)], { type: 'text/html' }));
  const tab = window.open(url, '_blank');
  if (!tab) throw new Error('Allow pop-ups to view the RR summary.');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Print: hidden frame, so no pop-up is needed. "Save as PDF" in the print dialog gives a PDF. */
export function printSummary(rr) {
  const frame = document.createElement('iframe');
  frame.setAttribute('style', 'position:fixed;right:0;bottom:0;width:0;height:0;border:0');
  frame.srcdoc = summaryDocument(rr);
  frame.onload = () => {
    frame.contentWindow.focus();
    frame.contentWindow.print();
    frame.contentWindow.onafterprint = () => frame.remove();
  };
  document.body.appendChild(frame);
}

export function downloadSummary(rr) {
  const url = URL.createObjectURL(new Blob([summaryDocument(rr)], { type: 'text/html' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName(rr);
  link.click();
  URL.revokeObjectURL(url);
}

export async function shareSummary(rr) {
  const file = new File([summaryDocument(rr)], fileName(rr), { type: 'text/html' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: `RR ${rr.rrNo} summary` });
    return;
  }
  const text = [
    `RR ${rr.rrNo} summary`,
    `Trucks used: ${rr.vehicleCount ?? 0}`,
    `Total bags: ${rr.totalBags ?? 0}`,
    `Bags taken: ${rr.bagsTaken ?? 0}`,
    `Balance bags: ${rr.balanceBags ?? 0}`,
  ].join('\n');
  if (navigator.share) {
    await navigator.share({ title: `RR ${rr.rrNo} summary`, text });
    return;
  }
  downloadSummary(rr);
}
