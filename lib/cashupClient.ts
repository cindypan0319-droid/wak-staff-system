import { supabase } from "./supabaseClient";
import type { CashupAction } from "./cashupContract";

export async function cashupRpc(action: CashupAction, args: Record<string, unknown>): Promise<{data: unknown;error: {message:string}|null}> {
  try {
    const {data:session,error} = await supabase.auth.getSession();
    const token=session.session?.access_token;
    const login=localStorage.getItem("wak_single_login_token");
    if (error || !token || !login) return {data:null,error:{message:"Authentication required"}};
    const response=await fetch("/api/daily-cashup", {
      method:"POST", cache:"no-store",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+token,"X-WAK-Login":login},
      body:JSON.stringify({action,args}),
    });
    const body=await response.json().catch(()=>null);
    if (!response.ok || !body || body.data === undefined) return {data:null,error:{message:typeof body?.error==="string"?body.error:"Daily Cashup response unavailable"}};
    return {data:body.data,error:null};
  } catch {
    return {data:null,error:{message:"Daily Cashup connection interrupted. Refresh and try again."}};
  }
}
