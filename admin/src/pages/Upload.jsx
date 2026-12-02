import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';

export default function Upload() {
  const navigate = useNavigate();
  const [file, setFile] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function uploadPdf(event) {
    event.preventDefault();
    if (!file) return setError('Choose the eT-RR PDF.');
    setBusy(true);
    setError('');
    try {
      const body = new FormData();
      body.append('file', file);
      const data = await api('/api/receipts/upload', { method: 'POST', body });
      setReceipt(data.receipt);
    } catch (err) {
      setReceipt(null);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      const saved = await api('/api/receipts/submit', {
        method: 'POST',
        body: { pendingId: receipt.pendingId, draft: true },
      });
      navigate(`/receipts/${saved.receipt.id}?new=1`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page-title">
        <div>
          <div className="mark">RR Upload</div>
          <h1>Read an eT-RR</h1>
          <p>Upload the PDF, check the details read from it, and click Save RR. Enter the party name and set no later from the RR register.</p>
        </div>
      </div>
      {error && <div className="banner">{error}</div>}
      {!receipt && (
        <form className="card drop" onSubmit={uploadPdf}>
          <div>
            <strong>Electronically Transmitted Railway Receipt</strong>
            <p className="hint">Use the PDF that contains the eT-RR block and the wagon list.</p>
            <input type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </div>
          <button className="btn" disabled={busy} type="submit">{busy ? 'Reading PDF…' : 'Upload PDF'}</button>
        </form>
      )}
      {receipt && (
        <div className="stack">
          <section className="card section">
            <p className="rr-line">{receipt.rrLine}</p>
            <p className="rr-line">{receipt.commodityLine}</p>
            <p className="meta">
              {receipt.wagonCount} wagons · {receipt.wagons.reduce((sum, wagon) => sum + Number(wagon.articleCount || 0), 0)} bags
            </p>
            <div className="tools" style={{ marginTop: 12 }}>
              <button className="btn" type="button" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save RR'}</button>
              <button className="btn ghost" type="button" disabled={busy} onClick={() => { setReceipt(null); setError(''); }}>Cancel</button>
              <Link className="btn ghost" to="/receipts">RR register</Link>
            </div>
            <p className="hint">Party name and set no can be entered later.</p>
          </section>
          <section className="card table-wrap">
            <table>
              <thead>
                <tr><th>S.no</th><th>Owning Rly</th><th>Type</th><th>Wagon No</th><th>No. of Article</th></tr>
              </thead>
              <tbody>
                {receipt.wagons.map((wagon) => (
                  <tr key={wagon.sno}>
                    <td>{wagon.sno}</td>
                    <td>{wagon.owningRly}</td>
                    <td>{wagon.wagonType}</td>
                    <td>{wagon.wagonNo}</td>
                    <td>{wagon.articleCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}
    </div>
  );
}
