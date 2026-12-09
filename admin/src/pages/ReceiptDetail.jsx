import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, formatWhen, openPdf } from '../api';
import { useAuth } from '../App';
import { downloadReceipt, printReceipt, shareReceipt } from '../receiptDocument';
import { downloadSummary, printSummary, shareSummary, viewSummary } from '../rrSummaryDocument';
import { groupWagonsBySet, isShared, setsLabel } from '../sharedSets';

function expandedPartyName(parties, typed, previous = '') {
  const query = String(typed || '').trim().toLowerCase();
  const matches = parties.filter((party) => party.name.toLowerCase().includes(query));
  const growing = String(typed).length >= String(previous).length;
  if (query.length >= 3 && matches.length === 1 && growing) return matches[0].name;
  return typed;
}

/** Saved RR: wagons by set; a shared wagon ("1,2") shows under each of its sets. */
const groupsFor = groupWagonsBySet;

export default function ReceiptDetail() {
  const { user } = useAuth();
  const { id } = useParams();
  const [receipt, setReceipt] = useState(null);
  const [partyName, setPartyName] = useState('');
  const [parties, setParties] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    api('/api/parties').then((data) => setParties(data.parties || [])).catch(() => {});
  }, []);

  useEffect(() => {
    api(`/api/receipts/${id}`)
      .then((data) => {
        setReceipt(data.receipt);
        setPartyName(data.receipt.partyName || '');
      })
      .catch((err) => setError(err.message));
    // Trucks used, bags taken and balance for this RR (no card if the server is older).
    api(`/api/receipts/${id}/summary`)
      .then((data) => setSummary(data.summary || null))
      .catch(() => setSummary(null));
  }, [id]);

  if (!receipt) {
    return error ? <div className="banner">{error}</div> : <p>Loading the RR…</p>;
  }

  const saved = receipt.status === 'submitted';
  const justUploaded = new URLSearchParams(window.location.search).get('new') === '1';

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const data = await api(`/api/receipts/${receipt.id}/submit`, {
        method: 'POST',
        body: {
          partyName: expandedPartyName(parties, partyName, partyName),
          sheds: receipt.wagons.map((wagon) => ({ id: wagon.id, shedNo: wagon.shedNo })),
        },
      });
      setReceipt(data.receipt);
      setPartyName(data.receipt.partyName || '');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function run(action) {
    setError('');
    Promise.resolve(action(receipt)).catch((err) => setError(err.message));
  }

  return (
    <form className="stack" onSubmit={save}>
      <div className="page-title">
        <div>
          <div className="mark">eT-RR</div>
          <h1>RR {receipt.rrNo}</h1>
          <p>Uploaded {formatWhen(receipt.uploadedAt)} by {receipt.uploadedBy.name}</p>
        </div>
        <div className="tools">
          {saved && (
            <>
              <button className="btn" type="button" onClick={() => run(printReceipt)}>Print</button>
              <button className="btn gold" type="button" onClick={() => run(shareReceipt)}>Share</button>
              <button className="btn ghost" type="button" onClick={() => run(downloadReceipt)}>Download</button>
              <button className="btn ghost" type="button" onClick={() => run(() => openPdf(receipt.id))}>Original PDF</button>
              {!receipt.closed ? <Link className="btn danger" to={`/receipts/${receipt.id}/close`}>RR closed</Link> : null}
              {receipt.closed ? (
                <button className="btn" type="button" onClick={() => {
                  setError('');
                  api(`/api/receipts/${receipt.id}/open`, { method: 'POST' })
                    .then((data) => setReceipt(data.receipt))
                    .catch((err) => setError(err.message));
                }}>Reopen RR</button>
              ) : null}
              <Link className="btn ghost" to="/">Go to dashboard</Link>
            </>
          )}
          <Link className="btn ghost" to="/receipts">Back</Link>
        </div>
      </div>
      {error && <div className="banner">{error}</div>}
      {!saved && (
        <div className="banner pending-banner">
          {justUploaded ? 'RR saved. ' : ''}Party name and set no are pending. Enter them now, or come back later from the RR register.
        </div>
      )}
      <section className="card section">
        <p className="rr-line">{receipt.rrLine}</p>
        <p className="rr-line">{receipt.commodityLine}</p>
        {saved && <p className="rr-line">Party name: {receipt.partyName}</p>}
      </section>
      {saved && summary ? (
        <section className="card section rr-summary">
          <div className="section-head">
            <h2>RR summary</h2>
            <div className="tools">
              <button className="btn" type="button" onClick={() => run(() => viewSummary(summary))}>View</button>
              <button className="btn" type="button" onClick={() => run(() => printSummary(summary))}>Print</button>
              <button className="btn gold" type="button" onClick={() => run(() => shareSummary(summary))}>Share</button>
              <button className="btn ghost" type="button" onClick={() => run(() => downloadSummary(summary))}>Download</button>
            </div>
          </div>
          <div className="stats">
            <article className="card stat"><span>Trucks used</span><strong>{summary.vehicleCount ?? 0}</strong></article>
            <article className="card stat"><span>Total bags</span><strong>{summary.totalBags ?? 0}</strong></article>
            <article className="card stat"><span>Bags taken</span><strong>{summary.bagsTaken ?? 0}</strong></article>
            <article className="card stat"><span>Balance bags</span><strong className={summary.balanceBags < 0 ? 'negative' : ''}>{summary.balanceBags ?? 0}</strong></article>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Set</th><th>Total bags</th><th>Bags taken</th><th>Balance</th><th>Trucks</th></tr></thead>
              <tbody>
                {(summary.sets || []).map((set) => (
                  <tr key={set.setNo}><td>Set {set.setNo}{set.sharedTaken ? <span className="shared-badge">+ {set.sharedTaken} from shared wagon</span> : null}</td><td>{set.totalBags}</td><td>{set.bagsTaken}</td><td>{set.balanceBags}</td><td>{set.vehicleCount}</td></tr>
                ))}
                {/* Shared wagons: separate rows with their own balance. */}
                {(summary.sharedWagons || []).map((wagon) => (
                  <tr key={`shared-${wagon.id}`} className="shared-row">
                    <td>Shared wagon {wagon.wagonNo} (Sets {wagon.setNos.join(',')})<span className="shared-badge">{wagon.bySet.map((part) => `Set ${part.setNo}: ${part.bags}`).join(' · ')}</span></td>
                    <td>{wagon.totalBags}</td><td>{wagon.bagsTaken}</td><td>{wagon.balanceBags}</td><td></td>
                  </tr>
                ))}
                {!summary.sets?.length ? <tr><td colSpan="5">No sets</td></tr> : null}
              </tbody>
            </table>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>S.no</th><th>Truck number</th><th>Trip</th><th>Set</th><th>Wagon no</th><th>Bags</th><th>Delivery to</th></tr></thead>
              <tbody>
                {(summary.vehicles || []).map((v, index) => (
                  <tr key={`${v.truckId}-${v.wagonNo}-${index}`}><td>{v.sno}</td><td><strong>{v.truckNo}</strong></td><td>Trip {v.trip}</td><td>Set {v.setNo}</td><td>{v.wagonNo || '—'}</td><td>{v.bags}</td><td>{v.deliveryTo || '—'}</td></tr>
                ))}
                {!summary.vehicles?.length ? <tr><td colSpan="7">No truck has taken bags yet</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      {saved ? groupsFor(receipt.wagons).map((group) => (
        <section key={group.setNo} className="card table-wrap">
          <h2 className="set-title">Set no: {group.setNo}</h2>
          <p className="set-stock">Total bags: {(receipt.sets || []).find((set) => String(set.setNo) === String(group.setNo))?.totalBags ?? group.wagons.reduce((sum, wagon) => sum + Number(wagon.articleCount || 0), 0)}</p>
          <p className="set-stock">Balance bags: {(receipt.sets || []).find((set) => String(set.setNo) === String(group.setNo))?.balanceBags ?? group.wagons.reduce((sum, wagon) => sum + Number(wagon.articleCount || 0), 0)}</p>
          <table>
            <thead>
              <tr>
                <th>S.no</th>
                <th>Owning Rly</th>
                <th>Type</th>
                <th>Wagon No</th>
                <th>No. of Article</th>
              </tr>
            </thead>
            <tbody>
              {group.wagons.map((wagon) => (
                <tr key={wagon.id} className={wagon.shared ? 'shared-row' : ''}>
                  <td>{wagon.sno}</td>
                  <td>{wagon.owningRly}</td>
                  <td>{wagon.wagonType}</td>
                  <td>{wagon.wagonNo}{wagon.shared ? <span className="shared-badge">Shared · {setsLabel(wagon.shedNo)}</span> : null}</td>
                  <td>{wagon.articleCount}{wagon.shared ? <div className="meta">shared wagon · separate balance (not in set totals)</div> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )) : (
        <section className="card table-wrap">
          <table>
            <thead>
              <tr>
                <th>S.no</th>
                <th>Owning Rly</th>
                <th>Type</th>
                <th>Wagon No</th>
                <th>No. of Article</th>
                <th>Set no</th>
              </tr>
            </thead>
            <tbody>
              {receipt.wagons.map((wagon) => (
                <tr key={wagon.id} className={isShared(wagon.shedNo) ? 'shared-row' : ''}>
                  <td>{wagon.sno}</td>
                  <td>{wagon.owningRly}</td>
                  <td>{wagon.wagonType}</td>
                  <td>{wagon.wagonNo}{isShared(wagon.shedNo) ? <span className="shared-badge">Shared · {setsLabel(wagon.shedNo)}</span> : null}</td>
                  <td>{wagon.articleCount}</td>
                  <td>
                    <input
                      placeholder="e.g. 3 or 1,2"
                      title="One set (3), or two sets sharing this wagon (1,2)"
                      value={wagon.shedNo || ''}
                      onChange={(e) => setReceipt((current) => ({
                        ...current,
                        wagons: current.wagons.map((item) => item.id === wagon.id ? { ...item, shedNo: e.target.value } : item),
                      }))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {!saved && (
        <section className="card section">
          <label htmlFor="party">Party name</label>
          <input
            id="party"
            value={partyName}
            list="party-names"
            onChange={(e) => setPartyName(expandedPartyName(parties, e.target.value, partyName))}
          />
          <datalist id="party-names">
            {parties.map((party) => <option key={party.id} value={party.name} />)}
          </datalist>
          <div className="tools" style={{ marginTop: 16 }}>
            <button className="btn" disabled={busy} type="submit">{busy ? 'Saving…' : 'Submit'}</button>
            <Link className="btn ghost" to="/receipts">Enter details later</Link>
          </div>
        </section>
      )}
    </form>
  );
}
