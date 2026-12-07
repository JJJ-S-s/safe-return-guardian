/* 授权凭据（演示版无状态授权）：
   Sites Edge 为多实例且实例随时回收，授权状态仅存实例内存会导致实例间不一致
   （在 A 实例签署后，B 实例仍视为未签署并拒绝服务）。
   设计：签署时服务端签发 HMAC-SHA256 授权凭据，监护人浏览器本机持有；后续请求
   携带凭据（X-Consent-Receipt），任何实例验签通过即放行，并把自身内存状态同步为
   已授权（写入审计日志）。撤回即删除本机凭据（监护人本端即时生效）。
   演示口径：签名密钥为内置常量；生产部署应改为平台 Secret / 环境变量注入。 */

import { type ElderProfile } from "./data.ts";
import { consentGranted, setConsent } from "./state.ts";

const CONSENT_SECRET = "rgx-demo-consent-secret-v1";

function b64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function payloadToObj(payload: string): any {
  const pad = payload.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(pad + "=".repeat((4 - (pad.length % 4)) % 4)));
}

async function hmacHex(data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(CONSENT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 签发授权凭据（payload 仅含 ASCII 字段）。 */
export async function signReceipt(elderId: string): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ v: 1, e: elderId, g: 1, t: new Date().toISOString().slice(0, 19) + "+08:00" })));
  return `${payload}.${await hmacHex(payload)}`;
}

export async function verifyReceipt(receipt: string, elderId: string): Promise<boolean> {
  if (!receipt || !receipt.includes(".")) return false;
  const [payload, sig] = receipt.split(".");
  try {
    const claims = payloadToObj(payload);
    if (claims?.v !== 1 || claims?.e !== elderId || claims?.g !== 1) return false;
    return (await hmacHex(payload)) === sig;
  } catch {
    return false;
  }
}

function receiptTs(receipt: string): number {
  try {
    return new Date(payloadToObj(receipt.split(".")[0]).t).getTime() || 0;
  } catch {
    return 0;
  }
}

/** 授权闸门：凭据验签优先（跨实例一致），无凭据时退回服务端内存状态。
    验签通过但内存状态未同步时，先 setConsent 同步（写入审计日志）；
    若内存记录的撤回时间晚于凭据签发时间，则凭据失效（撤回优先，重新签署会签发更新时间的新凭据）。 */
export async function consentOk(elder: ElderProfile, receipt: string): Promise<boolean> {
  if (await verifyReceipt(receipt, elder.id)) {
    const revokedAt = elder.consent.revoked && elder.consent.revoked_at ? new Date(elder.consent.revoked_at).getTime() : 0;
    if (revokedAt > receiptTs(receipt)) return false;
    if (!consentGranted(elder)) setConsent(elder, true);
    return true;
  }
  return consentGranted(elder);
}
