import type { NextApiRequest, NextApiResponse } from "next";
import { createClient } from "@supabase/supabase-js";
import { authorizeStoreRequest } from "../../../lib/server/storeAccess";
import { checkRosterOverlap, isRosterDate, rosterShiftTimes } from "../../../lib/rosterCalendar";
import { readRosterRows } from "../../../lib/rosterRows";
import { rosterRateColumn } from "../../../lib/rosterCreateRate";

const store = "MOOROOLBARK"; // The existing WAK roster is explicitly scoped to this store.
const pending = new Set<string>();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "操作不受支持。" });
  }
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) return res.status(access.status).json({ error: "无法验证门店权限，请确认登录状态和门店网络。" });
  if (access.role !== "MANAGER" && access.role !== "OWNER") {
    return res.status(403).json({ error: "只有 Manager 或 Owner 能创建班次。" });
  }
  const { date, start, end, staffId, source, coverShiftId } = req.body ?? {};
  if (!isRosterDate(date) || typeof start !== "string" || typeof end !== "string" ||
    typeof staffId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(staffId) ||
    (source !== "roster" && source !== "clock")) {
    return res.status(400).json({ error: "请检查员工、日期和班次时间。" });
  }
  const range = rosterShiftTimes(date, start, end);
  if (!range) return res.status(400).json({ error: "开始、结束时间不能相同，也不能落在有歧义的夏令时切换时间。" });
  if (coverShiftId !== undefined && (!Number.isSafeInteger(coverShiftId) || coverShiftId <= 0)) {
    return res.status(400).json({ error: "原班次无效。" });
  }
  const locks = [`${store}:${staffId.toLowerCase()}`, ...(coverShiftId ? [`${store}:cover:${coverShiftId}`] : [])];
  if (locks.some(lock => pending.has(lock))) return res.status(409).json({ error: "这条排班正在保存，请稍后重试。" });
  locks.forEach(lock => pending.add(lock));
  try {
    // Keep the caller's existing database policies in addition to the store/role check.
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      global: { headers: { Authorization: req.headers.authorization! } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const rows = await readRosterRows(db, store, range.startISO, range.endISO);
    const existing = checkRosterOverlap(rows, staffId, range.startISO, range.endISO);
    const duplicate = existing.duplicate?.parent_shift_id == (coverShiftId ?? null) ? existing.duplicate : undefined;
    const parent = coverShiftId ? rows.find(row => row.id === coverShiftId) : undefined;
    if (coverShiftId && (!parent || parent.parent_shift_id || parent.staff_id === staffId ||
      !["SCHEDULED", "COVERED"].includes(parent.shift_status ?? "SCHEDULED") ||
      Date.parse(range.startISO) < Date.parse(parent.shift_start) || Date.parse(range.endISO) > Date.parse(parent.shift_end))) {
      return res.status(409).json({ error: "替班时间必须在原班次内，且必须由不同员工替班。请核对原班次状态。" });
    }
    if (duplicate && (!parent || parent.shift_status === "COVERED")) return res.status(200).json({ duplicate: true });
    if (existing.overlap && !duplicate) return res.status(409).json({ error: "该员工已有重叠班次，请调整时间。" });
    if (parent) {
      const otherCover = rows.some(row => row.parent_shift_id === parent.id && row.id !== duplicate?.id &&
        ["SCHEDULED", "WORKED"].includes(row.shift_status ?? "SCHEDULED") &&
        Date.parse(row.shift_start) < Date.parse(range.endISO) && Date.parse(row.shift_end) > Date.parse(range.startISO));
      if (otherCover) return res.status(409).json({ error: "原班次的这段时间已有人替班。" });
      const history = await Promise.all(["work_periods", "work_period_versions"].map(table =>
        db.from(table).select("id").eq("matched_shift_id", parent.id).limit(1)));
      if (history.some(result => result.error || result.data?.length)) {
        return res.status(409).json({ error: "无法确认原班次不涉及考勤历史，因此未登记替班。请使用现有考勤流程处理。" });
      }
    }
    const [profile, rate] = await Promise.all([
      db.from("profiles").select("is_active").eq("id", staffId).maybeSingle(),
      db.from("staff_pay_rates").select("weekday_rate,saturday_rate,sunday_rate,holiday_rate")
        .eq("staff_id", staffId).eq("store_id", store).maybeSingle(),
    ]);
    if (profile.error || rate.error) return res.status(503).json({ error: "无法确认员工或门店资料，请重试。" });
    if (!profile.data?.is_active || !rate.data) return res.status(400).json({ error: "员工未启用，或没有该门店的薪资配置。" });
    if (!duplicate) {
      const { error } = await db.from("shifts").insert({
        store_id: store, staff_id: staffId, shift_start: range.startISO, shift_end: range.endISO,
        break_minutes: 0, hourly_rate: Number(rate.data[rosterRateColumn(date, source)] ?? 0),
        shift_status: "SCHEDULED", created_by: access.actorId,
        ...(parent ? { parent_shift_id: parent.id } : {}),
      });
      if (error) return res.status(503).json({ error: "未能确认保存结果，可刷新名单后重试。" });
    }
    if (parent && parent.shift_status !== "COVERED") {
      const update = db.from("shifts").update({
        shift_status: "COVERED", covered_by_staff_id: staffId,
        shift_status_updated_by: access.actorId, shift_status_updated_at: new Date().toISOString(),
      }).eq("store_id", store).eq("id", parent.id).eq("shift_start", parent.shift_start).eq("shift_end", parent.shift_end);
      const result = await (parent.shift_status == null ? update.is("shift_status", null) :
        update.eq("shift_status", parent.shift_status)).select("id").maybeSingle();
      if (result.error || !result.data) {
        return res.status(409).json({ error: "替班已登记，但原班次状态未更新。请刷新核对，重试同一替班不会重复创建。" });
      }
    }
    return res.status(duplicate ? 200 : 201).json({ duplicate: false });
  } catch {
    return res.status(503).json({ error: "暂时无法保存班次，请重试。" });
  } finally {
    locks.forEach(lock => pending.delete(lock));
  }
}
