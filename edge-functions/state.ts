/* 运行时状态（内存实现，演示用）：
   - 运行时设置：Key 可经站点设置面板注入（POST /api/settings），或配置平台 Secret；
   - 授权与审计：双重知情授权状态 + 全链路访问日志；
   - 会话记忆：监护人 × 老人 thread 隔离（对应本地版 LangGraph checkpointer）。 */

import { type ElderProfile, MOCK_ELDER_MAP, registerCustomPlaces } from "./data.ts";
import { isoBeijing } from "./geo.ts";

export interface RuntimeSettings {
  deepseek_api_key: string;
  amap_key: string;
  location_gateway_url: string;
}

function envGet(name: string): string {
  try {
    const deno = (globalThis as any).Deno;
    return String(deno?.env?.get?.(name) || "");
  } catch {
    return "";
  }
}

/** 运行时设置：初始值来自平台 Secret，可被站点设置面板运行时覆盖。 */
export const runtimeSettings: RuntimeSettings = {
  deepseek_api_key: envGet("DEEPSEEK_API_KEY"),
  amap_key: envGet("AMAP_KEY"),
  location_gateway_url: envGet("LOCATION_GATEWAY_URL"),
};

export function getRuntimeSettings(): RuntimeSettings {
  return runtimeSettings;
}

export function applySettings(patch: Partial<RuntimeSettings>): void {
  if (patch.deepseek_api_key !== undefined && patch.deepseek_api_key !== null) {
    runtimeSettings.deepseek_api_key = String(patch.deepseek_api_key).trim();
  }
  if (patch.amap_key !== undefined && patch.amap_key !== null) {
    runtimeSettings.amap_key = String(patch.amap_key).trim();
  }
  if (patch.location_gateway_url !== undefined && patch.location_gateway_url !== null) {
    runtimeSettings.location_gateway_url = String(patch.location_gateway_url).trim();
  }
}

/* ---------- 授权与审计 ---------- */

export interface AuditLogEntry {
  ts: string;
  elder_id: string;
  action: string;
  actor: string;
  detail: string;
  consent_ok: boolean;
}

export const auditLogs: AuditLogEntry[] = [];

export function logAction(elderId: string, action: string, actor: string, detail: string, consentOk: boolean): void {
  auditLogs.push({ ts: isoBeijing(), elder_id: elderId, action, actor, detail, consent_ok: consentOk });
}

export function listLogs(elderId?: string): AuditLogEntry[] {
  return elderId ? auditLogs.filter((x) => x.elder_id === elderId) : [...auditLogs];
}

export function consentGranted(elder: ElderProfile): boolean {
  const c = elder.consent;
  // 儿童（未成年人）：按《个人信息保护法》由监护人单独行使知情同意，无需"本人签署"
  if (elder.person_type === "child") return !c.revoked && c.guardian_signed;
  return !c.revoked && c.guardian_signed && c.elder_signed;
}

export function consentBlockReason(elder: ElderProfile): string {
  const c = elder.consent;
  if (c.revoked) return "监护人或老人本人已撤回授权，系统已停止处理该老人的位置数据。";
  if (!c.guardian_signed) {
    return elder.person_type === "child"
      ? "尚未取得监护人知情授权（未成年人由监护人代为行使知情同意，并代为填写信息）。"
      : "尚未取得监护人知情授权。";
  }
  if (elder.person_type !== "child" && !c.elder_signed) return "尚未取得老人本人知情授权。";
  return "";
}

export function setConsent(elder: ElderProfile, granted: boolean): void {
  const c = elder.consent;
  const isChild = elder.person_type === "child";
  if (granted) {
    c.revoked = false;
    c.revoked_at = null;
    if (!c.guardian_signed) { c.guardian_signed = true; c.guardian_signed_at = isoBeijing(); }
    if (!isChild && !c.elder_signed) { c.elder_signed = true; c.elder_signed_at = isoBeijing(); }
  } else {
    c.revoked = true;
    c.revoked_at = isoBeijing();
  }
  const grantedText = isChild ? "恢复监护人知情授权（未成年人由监护人代为同意）" : "恢复双重知情授权";
  const revokedText = isChild ? "撤回监护人知情授权，停止一切位置数据处理" : "撤回知情授权，停止一切位置数据处理";
  logAction(elder.id, "授权变更", "监护人", granted ? grantedText : revokedText, true);
}

/* ---------- 会话记忆（thread 隔离） ---------- */

export interface NoticeMaterial {
  title: string;
  body: string;
  generated_at: string;
  key_facts: Record<string, string>;
  /** 监护人是否对 AI 生成稿做过人工修正（反幻觉补救通道） */
  edited?: boolean;
  edited_at?: string | null;
}

export interface ThreadState {
  messages: { role: "human" | "ai"; content: string }[];
  rule_result: Record<string, any> | null;
  resources: Record<string, any>[] | null;
  notice: NoticeMaterial | null;
  latest_place: string;
}

const threads = new Map<string, ThreadState>();

export function getThread(threadId: string): ThreadState {
  let t = threads.get(threadId);
  if (!t) {
    t = { messages: [], rule_result: null, resources: null, notice: null, latest_place: "" };
    threads.set(threadId, t);
  }
  return t;
}

export function editNotice(threadId: string, body: string): NoticeMaterial | null {
  const t = threads.get(threadId);
  if (!t || !t.notice) return null;
  t.notice.body = body;
  t.notice.edited = true;
  t.notice.edited_at = isoBeijing();
  // elder_id 位于 thread_id 的 ":" 之后，用于审计归档
  logAction(threadId.split(":").slice(1).join(":"), "寻人材料人工修正", "监护人",
    "监护人对 AI 生成的寻人材料进行人工修订（反幻觉补救），以修订后版本为准", true);
  return t.notice;
}

/* ---------- 人员信息登记（老人 / 儿童，预留风险把控） ---------- */

const customPersons: Record<string, ElderProfile> = {};

export interface PersonInput {
  person_type: string;
  name: string;
  age: number;
  gender: string;
  diagnosis: string;
  appearance: string;
  home_address: string;
  home_location: number[];
  daily_habits: string;
  medical_notes: string;
  contact_name: string;
  contact_relation: string;
  contact_phone: string;
  guardian_phone: string;
}

/** 登记自定义监护对象（老人/儿童）。登记 ≠ 授权：consent 初始全部未签署，
    未完成知情授权前授权网关将拒绝一切位置数据处理（风险把控默认收紧）。 */
export function registerPerson(input: PersonInput): ElderProfile {
  const isChild = input.person_type === "child";
  const name = String(input.name || "").trim().slice(0, 20);
  const age = Number(input.age);
  if (!name) throw new Error("姓名不能为空");
  if (!Number.isFinite(age) || age < 0 || age > 120) throw new Error("年龄须为 0-120 的数字");
  if (!["男", "女"].includes(input.gender)) throw new Error("性别须为 男/女");
  const home = Array.isArray(input.home_location) && input.home_location.length === 2
    && input.home_location.every((n) => Number.isFinite(Number(n)))
    ? [Number(input.home_location[0]), Number(input.home_location[1])]
    : null;
  if (!home) throw new Error("请在地图上点选家庭住址位置");
  if (isChild && !String(input.guardian_phone || "").trim()) {
    throw new Error("未成年人登记须填写监护人联系电话（《个人信息保护法》要求监护人同意）");
  }
  // 客户端可携带幂等 id 重建档案（Edge 实例回收后前端自愈时保持同一 id，会话与审计键不变）
  const id = typeof input.id === "string" && /^p[a-z0-9]{3,16}$/.test(input.id)
    ? input.id
    : `p${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const elder: ElderProfile = {
    id,
    name,
    age: Math.round(age),
    gender: input.gender,
    diagnosis: String(input.diagnosis || "").trim().slice(0, 120) || (isChild ? "自闭症谱系 / 发育障碍等情况（可补充）" : "认知障碍等情况（可补充）"),
    appearance: String(input.appearance || "").trim().slice(0, 150) || "（未填写，请在寻人材料中补充体貌特征）",
    home_address: String(input.home_address || "").trim().slice(0, 80) || "（未填写详细住址）",
    home_location: home,
    daily_habits: String(input.daily_habits || "").trim().slice(0, 150) || "（未填写日常活动习惯）",
    medical_notes: String(input.medical_notes || "").trim().slice(0, 150) || "（未填写健康与用药信息）",
    emergency_contacts: [{
      name: String(input.contact_name || "").trim().slice(0, 20) || name,
      relation: String(input.contact_relation || "").trim().slice(0, 20) || (isChild ? "监护人" : "家属"),
      phone: String(input.contact_phone || "").trim().slice(0, 20),
    }],
    geofence_center: [...home],
    geofence_radius_m: 500.0,
    consent: {
      guardian_signed: false,
      guardian_signed_at: null,
      elder_signed: false,
      elder_signed_at: null,
      revoked: false,
      revoked_at: null,
      scope_description: "位置安全研判、应急资源检索、寻人材料生成；位置数据仅用于走失防护与应急寻回",
    },
    person_type: isChild ? "child" : "elder",
    guardian_phone: String(input.guardian_phone || "").trim().slice(0, 20),
    custom: true,
  };
  customPersons[id] = elder;
  registerCustomPlaces(id, home);
  logAction(id, "人员信息登记", "监护人",
    `登记${isChild ? "儿童" : "老人"}「${name}」（${age}岁）｜登记不等于授权：完成知情授权前系统拒绝处理该对象位置数据`,
    false);
  return elder;
}

export function findElder(elderId: string): ElderProfile | null {
  return MOCK_ELDER_MAP[elderId] || customPersons[elderId] || null;
}

export function listElders(): ElderProfile[] {
  return [...Object.values(MOCK_ELDER_MAP), ...Object.values(customPersons)];
}
