import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { supabase } from "../../lib/supabaseClient";
import { readCurrentUser } from "../../lib/authGuard";
import { alerts, noticeId, pendingRosterNotice } from "../../lib/rosterAlerts";
import { melbourneDate, melbourneTime, rosterBounds, rosterWeekday, rosterWeekStart, shiftRosterDate } from "../../lib/rosterCalendar";

type ShiftStatus = "SCHEDULED" | "WORKED" | "ABSENT" | "SICK" | "COVERED" | "CANCELLED";

type ShiftRow = {
  id: number;
  store_id: string;
  staff_id: string;
  shift_start: string;
  shift_end: string;
  break_minutes: number;
  week_start: string | null;
  shift_status: ShiftStatus | null;
  covered_by_staff_id: string | null;
  parent_shift_id: number | null;
  cover_note: string | null;
};

type ProfileRow = {
  id: string;
  full_name: string | null;
  preferred_name: string | null;
};

const dayLabels = ["THU", "FRI", "SAT", "SUN", "MON", "TUE", "WED"] as const;

const WAK_BLUE = "#1E5A9E";
const WAK_BG = "#F5F6F8";
const CARD_BG = "#FFFFFF";
const BORDER = "#E5E7EB";
const TEXT = "#111827";
const MUTED = "#6B7280";

function toISODate(d: Date) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function addDaysISO(iso: string, days: number) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

function weekRangeText(weekStartISO: string) {
  const start = new Date(weekStartISO + "T00:00:00");
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  const fmt = (d: Date) =>
    d.toLocaleDateString([], { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
  return `${fmt(start)} → ${fmt(end)}`;
}

function fmtTime(iso: string) {
  return melbourneTime(Date.parse(iso));
}

function fmtHeaderDate(d: Date) {
  return d.toLocaleDateString([], { day: "2-digit", month: "short" });
}

function dayIndexFromISO(iso: string) {
  const dow = rosterWeekday(melbourneDate(Date.parse(iso)));
  const map: Record<number, number> = { 4: 0, 5: 1, 6: 2, 0: 3, 1: 4, 2: 5, 3: 6 };
  return map[dow];
}

function hoursBetween(startISO: string, endISO: string) {
  const ms = new Date(endISO).getTime() - new Date(startISO).getTime();
  const hrs = ms / 3600000;
  return Math.max(0, hrs);
}

function getThisWeekThuISO() {
  return rosterWeekStart(melbourneDate());
}

function isSameISODate(a: string, b: string) {
  return a === b;
}

function normalizeShiftStatus(v: string | null | undefined): ShiftStatus {
  const s = String(v ?? "SCHEDULED").toUpperCase();
  if (s === "WORKED") return "WORKED";
  if (s === "ABSENT") return "ABSENT";
  if (s === "SICK") return "SICK";
  if (s === "COVERED") return "COVERED";
  if (s === "CANCELLED") return "CANCELLED";
  return "SCHEDULED";
}

function shouldCountInTotals(r: ShiftRow) {
  const status = normalizeShiftStatus(r.shift_status);

  if (status === "CANCELLED") return false;
  if (status === "COVERED") return false;
  if (status === "ABSENT") return false;
  if (status === "SICK") return false;

  return true;
}

function getShiftCardVisual(r: ShiftRow) {
  const status = normalizeShiftStatus(r.shift_status);

  if (r.parent_shift_id) {
    return {
      bg: "#ECFDF5",
      border: "#A7F3D0",
      title: "#065F46",
      meta: "#047857",
      badgeBg: "#DCFCE7",
      badgeColor: "#166534",
      label: "COVER SHIFT",
    };
  }

  if (status === "COVERED") {
    return {
      bg: "#FFF7ED",
      border: "#FED7AA",
      title: "#9A3412",
      meta: "#C2410C",
      badgeBg: "#FFEDD5",
      badgeColor: "#9A3412",
      label: "COVERED",
    };
  }

  if (status === "CANCELLED") {
    return {
      bg: "#F3F4F6",
      border: "#D1D5DB",
      title: "#4B5563",
      meta: "#6B7280",
      badgeBg: "#E5E7EB",
      badgeColor: "#4B5563",
      label: "CANCELLED",
    };
  }

  if (status === "WORKED") {
    return {
      bg: "#EFF6FF",
      border: "#BFDBFE",
      title: "#1D4ED8",
      meta: "#2563EB",
      badgeBg: "#DBEAFE",
      badgeColor: "#1D4ED8",
      label: "WORKED",
    };
  }

  if (status === "ABSENT") {
    return {
      bg: "#FEF2F2",
      border: "#FECACA",
      title: "#991B1B",
      meta: "#B91C1C",
      badgeBg: "#FEE2E2",
      badgeColor: "#991B1B",
      label: "NOT WORKED",
    };
  }

  if (status === "SICK") {
    return {
      bg: "#F5F3FF",
      border: "#DDD6FE",
      title: "#6D28D9",
      meta: "#7C3AED",
      badgeBg: "#EDE9FE",
      badgeColor: "#6D28D9",
      label: "SICK",
    };
  }

  return {
    bg: "#FAFAFA",
    border: BORDER,
    title: TEXT,
    meta: MUTED,
    badgeBg: "#EAF3FF",
    badgeColor: WAK_BLUE,
    label: "SCHEDULED",
  };
}

export default function MyRosterNextWeek() {
  const [storeId] = useState("MOOROOLBARK");
  const [uid, setUid] = useState<string | null>(null);

  const [weekStart, setWeekStart] = useState(() => getThisWeekThuISO());

  const range = useMemo(() => {
    const start = new Date(weekStart + "T00:00:00");
    const end = new Date(start);
    end.setDate(start.getDate() + 7);
    return { start, end };
  }, [weekStart]);

  const dayDates = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(range.start);
      d.setDate(d.getDate() + i);
      d.setHours(0, 0, 0, 0);
      return d;
    });
  }, [range.start]);

  const [rows, setRows] = useState<ShiftRow[]>([]);
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [msg, setMsg] = useState("");
  const [authError, setAuthError] = useState("");
  const [isPublished, setIsPublished] = useState(false);
  const [loading, setLoading] = useState(false);
  const [receipt,setReceipt] = useState<{week:string;ids:string[]}>();
  const request = useRef(0);

  function staffName(staffId: string | null | undefined) {
    if (!staffId) return "";
    const p = profiles.find((x) => x.id === staffId);
    return p?.preferred_name || p?.full_name || staffId;
  }

  async function ensureLogin() {
    setAuthError("");
    const id = new URLSearchParams(window.location.search).get("notice");
    if (noticeId(id)) sessionStorage.setItem(pendingRosterNotice,id);
    const userResult = await readCurrentUser();
    if (userResult.status === "read_error") {
      setAuthError("Could not verify your session. Please retry.");
      return;
    }
    if (userResult.status === "unauthenticated") {
      window.location.href = "/";
      return;
    }
    if (noticeId(id)) {
      try {
        const result = await alerts<{week:string}>("action=open&id="+id);
        setWeekStart(result.week);
        sessionStorage.removeItem(pendingRosterNotice);
      } catch (e) {
        setAuthError(e instanceof Error ? e.message : "Could not open this notification.");
        return;
      }
    }
    setUid(userResult.user.id);
  }

  function switchWeek(date: string) {
    if (date === weekStart) return;
    window.history.replaceState(window.history.state,"","/staff/my-roster");
    setWeekStart(date);
  }

  async function loadProfiles() {
    const r = await supabase
      .from("profiles")
      .select("id, full_name, preferred_name");

    if (!r.error) {
      setProfiles((r.data ?? []) as ProfileRow[]);
    }
  }

  async function loadPublishedStatus(current: number) {
    const r = await supabase
      .from("roster_weeks")
      .select("published")
      .eq("store_id", storeId)
      .eq("week_start", weekStart)
      .maybeSingle();

    if (request.current !== current) return false;
    if (r.error) {
      console.log(r.error);
      setIsPublished(false);
      return false;
    }

    const pub = !!r.data?.published;
    setIsPublished(pub);
    return pub;
  }

  async function loadMyShifts() {
    if (!uid) return;
    const current = ++request.current;
    setReceipt(undefined);
    setRows([]);
    setLoading(true);
    setMsg("");

    try {
      const [pub, snapshot] = await Promise.all([
        loadPublishedStatus(current),
        alerts<{ids:string[]}>("action=week&week="+weekStart).catch(()=>null),
      ]);
      if (request.current !== current) return;

      if (!pub) {
        setRows([]);
        setMsg("Roster not published yet. Please check later.");
        return;
      }

      const bounds = rosterBounds(weekStart,shiftRosterDate(weekStart,6));
      const r = await supabase
        .from("shifts")
        .select(
          "id, store_id, staff_id, shift_start, shift_end, break_minutes, week_start, shift_status, covered_by_staff_id, parent_shift_id, cover_note"
        )
        .eq("store_id", storeId)
        .eq("staff_id", uid)
        .gte("shift_start", bounds.startISO)
        .lt("shift_start", bounds.endISO)
        .order("shift_start", { ascending: true });

      if (request.current !== current) return;
      if (r.error) {
        setMsg("❌ Cannot load your roster: " + r.error.message);
        setRows([]);
        return;
      }

      setRows((r.data ?? []) as ShiftRow[]);
      if (snapshot?.ids.length) setReceipt({week:weekStart,ids:snapshot.ids});
    } finally {
      if (request.current === current) setLoading(false);
    }
  }

  useEffect(()=>{
    if (!receipt || loading || !isPublished || receipt.week!==weekStart) return;
    let sent=false;
    function acknowledge() {
      if (sent || document.visibilityState!=="visible" || !receipt) return;
      sent=true;
      void alerts({action:"read",...receipt}).catch(()=>{
        if (receipt.week===weekStart) setMsg("Could not save your read receipt. Refresh to retry.");
      });
    }
    const frame=requestAnimationFrame(acknowledge);
    document.addEventListener("visibilitychange",acknowledge);
    return ()=>{cancelAnimationFrame(frame);document.removeEventListener("visibilitychange",acknowledge);};
  },[receipt,loading,isPublished,weekStart]);

  useEffect(() => {
    ensureLogin();
    loadProfiles();
  }, []);

  useEffect(() => {
    if (!uid) return;
    loadMyShifts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, weekStart]);

  const grid = useMemo(() => {
    const g: ShiftRow[][] = Array.from({ length: 7 }, () => []);
    rows.forEach((r) => {
      const idx = dayIndexFromISO(r.shift_start);
      g[idx].push(r);
    });
    return g;
  }, [rows]);

  const dailyTotals = useMemo(() => {
    const totals = Array.from({ length: 7 }, () => ({ hours: 0 }));
    for (const r of rows) {
      if (!shouldCountInTotals(r)) continue;
      const idx = dayIndexFromISO(r.shift_start);
      totals[idx].hours += hoursBetween(r.shift_start, r.shift_end);
    }
    return totals;
  }, [rows]);

  const weekTotalHours = dailyTotals.reduce((s, x) => s + x.hours, 0);

  function actionButton(
    label: string,
    onClick: () => void,
    options?: { primary?: boolean; disabled?: boolean }
  ) {
    const primary = options?.primary;
    const disabled = options?.disabled;

    return (
      <button
        onClick={onClick}
        disabled={disabled}
        style={{
          padding: "12px 16px",
          minHeight: 46,
          borderRadius: 12,
          border: `1px solid ${primary ? WAK_BLUE : BORDER}`,
          background: disabled ? "#D1D5DB" : primary ? WAK_BLUE : "#fff",
          color: primary || disabled ? "#fff" : TEXT,
          fontWeight: 800,
          fontSize: 15,
          cursor: disabled ? "not-allowed" : "pointer",
          boxShadow: primary ? "0 8px 18px rgba(0,0,0,0.10)" : "none",
        }}
      >
        {label}
      </button>
    );
  }

  function infoCard(label: string, value: string, color?: string) {
    return (
      <div
        style={{
          padding: "10px 12px",
          borderRadius: 12,
          background: "#F9FAFB",
          border: `1px solid ${BORDER}`,
          minWidth: 160,
        }}
      >
        <div style={{ fontSize: 12, color: MUTED }}>{label}</div>
        <div style={{ fontWeight: 800, fontSize: 18, color: color || TEXT }}>{value}</div>
      </div>
    );
  }

  function statusBadge(published: boolean) {
    return (
      <span
        style={{
          display: "inline-block",
          padding: "7px 11px",
          borderRadius: 999,
          fontSize: 12,
          fontWeight: 800,
          background: published ? "#DCFCE7" : "#FEF3C7",
          color: published ? "#166534" : "#92400E",
        }}
      >
        {published ? "PUBLISHED" : "DRAFT"}
      </span>
    );
  }

  const todayISO = melbourneDate();

  if (authError) return <div style={{ padding: 20 }}>
    {authError} <button type="button" onClick={() => { void ensureLogin(); }}>Retry</button>{" "}
    <Link href="/staff/home" onClick={()=>sessionStorage.removeItem(pendingRosterNotice)}>Back Home</Link>
  </div>;

  return (
    <div style={{ background: WAK_BG, minHeight: "100vh", padding: 20 }}>
      <div style={{ maxWidth: 1100, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-end",
            gap: 16,
            flexWrap: "wrap",
            marginBottom: 18,
          }}
        >
          <div>
            <h1 style={{ margin: 0, color: TEXT }}>My Roster</h1>
            <div style={{ marginTop: 6, color: MUTED }}>
              Your shifts for this week (Thu → Wed)
            </div>
          </div>

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <button
              onClick={() => (window.location.href = "/staff/home")}
              style={{
                padding: "12px 16px",
                minHeight: 46,
                borderRadius: 12,
                border: `1px solid ${BORDER}`,
                background: "#fff",
                color: TEXT,
                fontWeight: 800,
                fontSize: 15,
                cursor: "pointer",
              }}
            >
              ← Back to Home
            </button>

            {actionButton("Refresh", loadMyShifts, { disabled: loading })}
          </div>
        </div>

        <div
          style={{
            border: `1px solid ${BORDER}`,
            borderRadius: 16,
            background: CARD_BG,
            padding: 18,
            marginBottom: 16,
            boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-end",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div>
              <div style={{ fontSize: 12, color: MUTED, marginBottom: 6 }}>Week range</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: TEXT }}>{weekRangeText(weekStart)}</div>
            </div>

            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {actionButton("← Prev Week", () => switchWeek(addDaysISO(weekStart, -7)), {
                disabled: loading,
              })}
              {actionButton("This Week", () => switchWeek(getThisWeekThuISO()), {
                primary: true,
                disabled: loading,
              })}
              {actionButton("Next →", () => switchWeek(addDaysISO(weekStart, 7)), {
                disabled: loading,
              })}
            </div>
          </div>

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 16 }}>
            {infoCard("Week start", weekStart)}
            {infoCard("Week total hours", isPublished ? `${weekTotalHours.toFixed(2)}h` : "-")}
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 12,
                background: "#F9FAFB",
                border: `1px solid ${BORDER}`,
                minWidth: 160,
              }}
            >
              <div style={{ fontSize: 12, color: MUTED, marginBottom: 4 }}>Roster status</div>
              {statusBadge(isPublished)}
            </div>
          </div>
        </div>

        {msg && (
          <div
            style={{
              border: `1px solid ${BORDER}`,
              background: "#fff",
              padding: "12px 14px",
              borderRadius: 12,
              marginBottom: 16,
              color: TEXT,
            }}
          >
            {msg}
          </div>
        )}

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 14,
          }}
        >
          {dayLabels.map((label, i) => {
            const list = grid[i] ?? [];
            const dateISO = toISODate(dayDates[i]);
            const isToday = isSameISODate(dateISO, todayISO);
            const dayTotal = dailyTotals[i]?.hours ?? 0;

            return (
              <div
                key={label}
                style={{
                  border: `1px solid ${isToday ? WAK_BLUE : BORDER}`,
                  borderRadius: 16,
                  padding: 14,
                  background: isToday ? "#F7FBFF" : "#fff",
                  boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "start" }}>
                  <div>
                    <div style={{ fontWeight: 900, fontSize: 16, color: TEXT }}>{label}</div>
                    <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>{fmtHeaderDate(dayDates[i])}</div>
                  </div>

                  {isToday && (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 800,
                        color: WAK_BLUE,
                        background: "#EAF3FF",
                        borderRadius: 999,
                        padding: "5px 8px",
                      }}
                    >
                      TODAY
                    </div>
                  )}
                </div>

                <div style={{ marginTop: 10, marginBottom: 12, fontSize: 12, color: MUTED }}>
                  Day total: <b style={{ color: TEXT }}>{isPublished ? `${dayTotal.toFixed(2)}h` : "-"}</b>
                </div>

                {!isPublished ? (
                  <div
                    style={{
                      color: "#999",
                      border: "1px dashed #D1D5DB",
                      borderRadius: 12,
                      padding: 12,
                      background: "#FAFAFA",
                      fontSize: 14,
                    }}
                  >
                    Hidden until published
                  </div>
                ) : list.length === 0 ? (
                  <div
                    style={{
                      color: "#999",
                      border: "1px dashed #D1D5DB",
                      borderRadius: 12,
                      padding: 12,
                      background: "#FAFAFA",
                      fontSize: 14,
                    }}
                  >
                    No shifts
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {list.map((r) => {
                      const h = hoursBetween(r.shift_start, r.shift_end);
                      const v = getShiftCardVisual(r);
                      const coveredByName = r.covered_by_staff_id ? staffName(r.covered_by_staff_id) : "";

                      return (
                        <div
                          key={r.id}
                          style={{
                            padding: 12,
                            borderRadius: 12,
                            border: `1px solid ${v.border}`,
                            background: v.bg,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "start" }}>
                            <div style={{ fontWeight: 900, fontSize: 16, color: v.title }}>
                              {fmtTime(r.shift_start)}–{fmtTime(r.shift_end)}
                            </div>

                            <div
                              style={{
                                fontSize: 11,
                                fontWeight: 800,
                                color: v.badgeColor,
                                background: v.badgeBg,
                                borderRadius: 999,
                                padding: "5px 8px",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {v.label}
                            </div>
                          </div>

                          <div style={{ fontSize: 12, color: MUTED, marginTop: 6 }}>
                            {shouldCountInTotals(r) ? `${h.toFixed(2)}h` : "Not counted in total"}
                          </div>

                          {normalizeShiftStatus(r.shift_status) === "COVERED" && coveredByName ? (
                            <div style={{ fontSize: 12, color: v.meta, marginTop: 6, fontWeight: 700 }}>
                              Covered
                            </div>
                          ) : null}

                          {r.parent_shift_id ? (
                            <div style={{ fontSize: 12, color: v.meta, marginTop: 6, fontWeight: 700 }}>
                              You are covering another shift
                            </div>
                          ) : null}

                          {r.cover_note ? (
                            <div style={{ fontSize: 12, color: MUTED, marginTop: 6 }}>
                              Note: {r.cover_note}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
