import Head from "next/head";
import Link from "next/link";
import { useEffect, useState } from "react";
import { storeNetwork, storeTime, type NetworkReview, type NetworkSettings } from "../../lib/storeNetworkClient";
import styles from "../../styles/StoreNetwork.module.css";

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Could not check the network. Refresh and try again.";
}

export default function StoreNetwork() {
  const [settings, setSettings] = useState<NetworkSettings | null>(null);
  const [code, setCode] = useState("");
  const [review, setReview] = useState<NetworkReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    storeNetwork().then(data => {
      if (current) setSettings(data);
    }).catch(e => {
      if (current) setError(errorMessage(e));
    });
    return () => { current = false; };
  }, [reload]);

  function clearReview() {
    setCode("");
    setConfirmed(false);
    setReview(null);
    setError("");
    setSuccess(false);
  }

  async function preview(onsite: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setSuccess(false);
    setConfirmed(false);
    try {
      const key = onsite ? (await storeNetwork({ action: "request" })).code : code;
      const result = await storeNetwork({ action: "review", code: key });
      if (result.previousIp !== settings?.history[0].ip) {
        throw new Error("The store network has changed. Refresh before reviewing this code.");
      }
      setCode(key);
      setReview(result);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!settings || !review || !confirmed || busy) return;
    setBusy(true);
    setError("");
    try {
      const change = await storeNetwork({ action: "approve", code, requestId: review.requestId });
      setSettings({ ...settings, history: [change, ...settings.history].slice(0, 10) });
      clearReview();
      setSuccess(true);
    } catch (e) {
      clearReview();
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const active = settings?.history[0];
  const atStore = settings && settings.currentIp === active?.ip;
  return (
    <main className={styles.page}>
      <Head><title>Store Network · WAK</title></Head>
      <div className={styles.wrap}>
        <header className={styles.row}>
          <h1>Store Network</h1>
          <Link href="/staff/home">← Back Home</Link>
        </header>
        {!settings && !error && <p role="status">Checking owner access…</p>}
        {settings && active && (
          <section className={styles.card}>
            <div className={styles.row}>
              <div>
                <h2>Approved network</h2>
                <p>Mooroolbark · One public IP</p>
              </div>
              <strong className={styles.ip}>{active.ip}</strong>
            </div>
            <p>{atStore ? "This device is on the approved network."
              : "You have remote owner access. Your connection is not the approved store network."}</p>
            {success && <div role="status" className={styles.success}>
              Store network updated. Ask staff to select Check again on Home. The previous address no longer gives store access.
            </div>}
          </section>
        )}
        {settings && !review && (
          <section className={styles.card}>
            <h2>Review a new network</h2>
            <p>Ask someone at the store to sign in on the store computer and select <b>Get store code</b> on Home.
              The code lasts 15 minutes. Do not use a hotspot, home connection or VPN.</p>
            <form onSubmit={e => { e.preventDefault(); void preview(false); }}>
              <label htmlFor="code">Store code</label>
              <div className={styles.row}>
                <input id="code" autoComplete="off" spellCheck={false} placeholder="8 characters"
                  value={code} disabled={busy} maxLength={12}
                  onChange={e => { setCode(e.target.value.trim().replace(/\s/g,"").toUpperCase()); setError(""); }} />
                <button className={styles.primary} disabled={busy || !/^[A-F0-9]{8}$/.test(code)}>
                  {busy ? "Checking…" : "Review network"}
                </button>
              </div>
            </form>
            {!atStore && settings.currentIp && (
              <details>
                <summary>Are you at the store yourself?</summary>
                <p>Only use this option on the store connection. This device is using <b>{settings.currentIp}</b>.</p>
                <button onClick={() => preview(true)} disabled={busy}>Review this device’s network</button>
              </details>
            )}
          </section>
        )}
        {review && (
          <section className={styles.card}>
            <h2>Replace the store network?</h2>
            <p>Requested by <b>{review.requestedBy}</b> · {storeTime(review.requestedAt)} Melbourne</p>
            <div className={styles.compare}>
              <div>Remove<strong>{review.previousIp}</strong></div>
              <div>Approve<strong>{review.ip}</strong></div>
            </div>
            <p>Staff and managers will need the new network for Time Clock and Daily Entry. Owner access stays the same.</p>
            <label className={styles.confirm}>
              <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
              I checked with the store that this is the store connection, not a personal network.
            </label>
            <div className={styles.actions}>
              <button className={styles.primary} onClick={approve} disabled={!confirmed || busy}>
                {busy ? "Updating…" : "Approve & replace"}
              </button>
              <button onClick={clearReview} disabled={busy}>Cancel</button>
            </div>
            <p>Code expires {storeTime(review.expiresAt)} Melbourne.</p>
          </section>
        )}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        {settings && <details className={styles.card}>
          <summary>Recent changes</summary>
          {settings.history.map(row => (
            <div key={row.id} className={styles.history}>
              <strong>{row.ip}</strong>
              <span>{row.approved_name || "Original configuration"} · {storeTime(row.changed_at)} Melbourne</span>
            </div>
          ))}
        </details>}
        {!review && (settings || error) && <button disabled={busy} onClick={() => {
          clearReview();
          setSettings(null);
          setReload(n => n + 1);
        }}>Refresh</button>}
      </div>
    </main>
  );
}
