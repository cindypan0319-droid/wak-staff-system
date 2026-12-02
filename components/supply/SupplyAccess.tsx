import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { supabase } from "../../lib/supabaseClient";
import styles from "../../styles/Supply.module.css";

const messageByStatus: Record<number, string> = {
  401: "Sign in to WAK to open Supplier Ordering.",
  403: "This account or network does not have access to Supplier Ordering.",
  404: "Supplier Ordering is not enabled.",
  503: "Supplier Ordering is awaiting database verification. No shared records are loaded or changed.",
};

export function SupplyAccess({ children }: { children: (userId: string) => ReactNode }) {
  const [status, setStatus] = useState(0);
  const [identity, setIdentity] = useState<string>();
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        if (!current) return;
        if (!data.session) setStatus(401);
        else setIdentity(data.session.user.id);
      } catch { if (current) setStatus(503); }
    })();
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT") { current = false; setIdentity(undefined); setStatus(401); }
      if (event === "SIGNED_IN" && session) { setIdentity(session.user.id); setStatus(0); }
    });
    return () => { current = false; data.subscription.unsubscribe(); };
  }, []);
  if (identity) return children(identity);
  return <SupplyAccessMessage status={status} />;
}

// The full workspace read already checks role, signed-in identity and store access.
export function SupplyAccessMessage({ status }: { status: number }) {
  if (!status) return <main className={styles.page}>
    <header className={`${styles.header} ${styles.workspaceHeader}`}><h1>供应商采购</h1></header>
    <p className={styles.accessPending} role="status">正在打开采购清单…</p>
    <div className={`${styles.card} ${styles.accessPlaceholder}`} aria-hidden="true">
      <span /><span /><span />
    </div>
  </main>;
  return <main className={styles.page}>
    <header className={styles.header}><span>WAK STAFF</span><h1>Supplier Ordering</h1></header>
    <p role="status">{messageByStatus[status] ?? "Supplier Ordering could not verify access."}</p>
    <Link href="/">{status === 401 ? "WAK sign-in" : "Back to WAK"}</Link>
  </main>;
}
