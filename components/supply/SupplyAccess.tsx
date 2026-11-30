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
    const controller = new AbortController();
    void (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        if (!data.session) { if (current) setStatus(401); return; }
        const response = await fetch("/api/supply/access?brief=1", { signal: controller.signal, cache: "no-store",
          headers: { Authorization: `Bearer ${data.session.access_token}` } });
        if (current) { setStatus(response.status); if (response.ok) setIdentity(data.session.user.id); }
      } catch { if (current) setStatus(503); }
    })();
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") { current = false; controller.abort(); setIdentity(undefined); setStatus(401); }
    });
    return () => { current = false; controller.abort(); data.subscription.unsubscribe(); };
  }, []);
  if (identity) return children(identity);

  return <main className={styles.page}>
    <header className={styles.header}><span>WAK STAFF</span><h1>Supplier Ordering</h1></header>
    <p role="status">{status ? messageByStatus[status] ?? "Supplier Ordering could not verify access." : "Checking WAK access…"}</p>
    <Link href="/">{status === 401 ? "WAK sign-in" : "Back to WAK"}</Link>
  </main>;
}
