/* 智能体流程（本地 Python LangGraph 图的 Edge Function 移植）：
   consent_gate → supervisor（意图路由）→ 专家节点（risk/resource/notice/chat）→ respond（写回会话记忆）。
   每个专家节点先产出客观事实（规则引擎/检索结果），LLM 仅在事实之上综合表达（反幻觉设计）。 */

import { reverseGeocode, searchNearby } from "./amap.ts";
import { consentOk } from "./consent.ts";
import { LOST_DESTINATION, PLACE_TABLE, type ElderProfile, type TrackPoint } from "./data.ts";
import { isoBeijing, parseTs } from "./geo.ts";
import { invokeLlm, llmAvailable } from "./llm.ts";
import { runRules } from "./rules.ts";
import {
  consentBlockReason, consentGranted, findElder, getRuntimeSettings, getThread,
  logAction, type NoticeMaterial, type ThreadState,
} from "./state.ts";
import { generateTrack } from "./track.ts";

export const SOURCE_OPTIONS = ["simulated", "manual", "realtime"];
export const INTENTS = ["risk", "resource", "notice", "chat", "blocked"];

const KEYWORDS: Record<string, string[]> = {
  risk: ["风险", "研判", "安全", "位置", "走失", "异常", "状态", "情况"],
  resource: ["附近", "派出所", "医院", "救助", "报警", "求助", "资源", "联系"],
  notice: ["寻人", "启事", "材料", "海报", "发布"],
};

const RISK_SYSTEM = `你是"归途守护"系统的位置安全研判专家，面向认知障碍老人的监护人。
你收到的是规则引擎输出的客观信号与老人轨迹摘要。请综合输出：
【风险等级】复述最高风险等级（无风险/低风险/中风险/高风险）
【研判说明】用通俗语言解释为什么，引用关键数字（离家距离、静止时长等）
【建议措施】给出 3-5 条具体、可执行的行动建议，按优先级排序（例如先联系、再报警的条件）
语气专业、克制，明确说明系统仅为辅助研判，最终判断需结合监护人实地确认。`;

const RESOURCE_SYSTEM = `你是"归途守护"系统的应急资源协调助手。
根据老人当前位置与检索到的周边应急资源（派出所、医院、救助站），输出：
【行动建议】按「先家属联系、后报警、同步查医院」的顺序给出具体步骤
【联系清单】用 markdown 表格列出资源名称/类别/距离/电话
提示：报警时说明老人情况（认知障碍）、最后出现时间地点、体貌特征。`;

const NOTICE_SYSTEM = `你是"归途守护"系统的寻人材料撰写助手。根据老人档案与最后已知位置生成规范的寻人启事。
要求：
1. 标题格式：《寻人启事：{姓名}》
2. 正文包含：老人基本信息（姓名/年龄/性别/患病情况）、走失时间与最后出现地点（写街道级别，不写详细门牌）、体貌特征与随身物品、联系方式（紧急联系人及电话）、恳请注意事项
3. 隐私保护：隐去详细门牌号与详细病史用药，不写家庭经济信息
4. 结尾附一行说明：本启事由"归途守护"辅助生成，发布前请监护人核实内容
直接输出标题与正文，不要输出其他解释。`;

export interface AgentInput {
  elder_id: string;
  guardian_id: string;
  message: string;
  track_mode: string;
  location_source: string;
  manual_place: string;
}

/* ---------- 通用辅助 ---------- */

function fmtTimeline(track: TrackPoint[], n = 8): string {
  return track.slice(-n)
    .map((p) => `- ${p.ts.slice(11, 16)} ${p.place}（${p.lng.toFixed(4)}, ${p.lat.toFixed(4)}）`)
    .join("\n");
}

function recentHistory(thread: ThreadState, n = 6): string {
  const lines = thread.messages.slice(-n).map((m) => `${m.role === "human" ? "监护人" : "助手"}：${m.content}`);
  return lines.join("\n") || "（无历史对话）";
}

function resolveManualPlace(elderId: string, manualPlace: string): [string | null, number[] | null] {
  if (!manualPlace) return [null, null];
  const places: Record<string, number[]> = { ...(PLACE_TABLE[elderId] || {}) };
  const dest = LOST_DESTINATION[elderId];
  if (dest) places[dest[0]] = dest[1];
  if (places[manualPlace]) return [manualPlace, places[manualPlace]];
  return [manualPlace, null];
}

/** 统一取「最后已知位置」：监护人手动指定优先，否则用轨迹最新点 + 逆地理编码。 */
async function latestContext(elderId: string, manualPlace: string, track: TrackPoint[]) {
  const [name, loc] = resolveManualPlace(elderId, manualPlace);
  const latest = track[track.length - 1];
  if (loc) return { center: loc, placeDesc: name as string, lastSeen: latest.ts };
  const [placeDesc] = await reverseGeocode(latest.lng, latest.lat);
  return { center: [latest.lng, latest.lat], placeDesc, lastSeen: latest.ts };
}

/** 按监护人选择的位置数据来源取轨迹；realtime 未配置或失败时回退模拟轨迹。 */
async function getTrack(state: AgentInput, elder: ElderProfile): Promise<[TrackPoint[], string]> {
  const source = state.location_source || "simulated";
  if (source === "realtime") {
    const gateway = getGatewayUrl();
    if (!gateway) {
      const fb = generateTrack(elder.id, state.track_mode === "normal" ? "normal" : "lost");
      return [fb, "实时定位网关未配置（LOCATION_GATEWAY_URL 为空）。演示请使用「模拟轨迹」或「手动指定位置」，不影响任何功能体验。（已回退模拟轨迹）"];
    }
    try {
      const resp = await fetch(`${gateway.replace(/\/+$/, "")}/${elder.id}/latest`, { signal: AbortSignal.timeout(4000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data: any = await resp.json();
      const point: TrackPoint = {
        ts: typeof data.ts === "string" ? data.ts : isoBeijing(new Date(Number(data.ts) * 1000 || Date.now())),
        lng: Number(data.lng),
        lat: Number(data.lat),
        place: String(data.place || "实时上报位置"),
        source: "实时定位网关",
      };
      if (!Number.isFinite(point.lng) || !Number.isFinite(point.lat)) throw new Error("网关返回坐标格式无效");
      const buf = realtimeBuffer.get(elder.id) || [];
      const lastTs = buf.length ? parseTs(buf[buf.length - 1].ts) : 0;
      if (!buf.length || parseTs(point.ts) - lastTs > 5000) buf.push(point);
      if (buf.length > 200) buf.shift();
      realtimeBuffer.set(elder.id, buf);
      return [[...buf], "实时定位接口（预留，需网关配置与显式选择）"];
    } catch (e) {
      const fb = generateTrack(elder.id, state.track_mode === "normal" ? "normal" : "lost");
      return [fb, `实时定位网关拉取失败：${e instanceof Error ? e.message : String(e)}（已回退模拟轨迹）`];
    }
  }
  const mode = state.track_mode === "normal" ? "normal" : "lost";
  return [generateTrack(elder.id, mode), "模拟轨迹（演示数据，非真实采集）"];
}

const realtimeBuffer = new Map<string, TrackPoint[]>();

function describeSource(source: string, manualPlace: string | null): string {
  if (source === "realtime") return "实时定位接口（预留，需网关配置与显式选择）";
  if (source === "manual" && manualPlace) return `监护人手动指定位置：${manualPlace}`;
  return "模拟轨迹（演示数据，非真实采集）";
}

function getGatewayUrl(): string {
  return getRuntimeSettings().location_gateway_url;
}

function profileBrief(elder: ElderProfile): string {
  const c = elder.emergency_contacts[0];
  return `${elder.name}，${elder.age}岁，${elder.gender}，${elder.diagnosis}；居住：${elder.home_address}；日常：${elder.daily_habits}；紧急联系人：${c.name}（${c.relation}）${c.phone}`;
}

/* ---------- 流程节点 ---------- */

async function routeIntent(thread: ThreadState, state: AgentInput): Promise<string> {
  const msg = state.message;
  if (llmAvailable()) {
    const out = await invokeLlm(
      "你是意图路由器。结合对话历史，从以下意图中选择唯一一个输出（只输出单词）："
      + "risk=位置安全研判/老人在哪/是否走失；resource=查找附近派出所/医院/救助站等应急资源；"
      + "notice=生成寻人启事/寻人材料；chat=其他咨询。不要输出任何其他内容。",
      `对话历史：\n${recentHistory(thread)}\n\n本轮请求：${msg}`,
    );
    if (out && !out.startsWith("（LLM")) {
      const candidate = out.trim().toLowerCase().split(/\s+/)[0].replace(/[。.,，\s]/g, "");
      if (["risk", "resource", "notice", "chat"].includes(candidate)) return candidate;
    }
  }
  for (const [key, words] of Object.entries(KEYWORDS)) {
    if (words.some((w) => msg.includes(w))) return key;
  }
  return "chat";
}

async function riskAnalyst(thread: ThreadState, state: AgentInput, elder: ElderProfile): Promise<void> {
  let [track, sourceDesc] = await getTrack(state, elder);

  // 手动指定位置：将轨迹末点替换为监护人报告的位置（静止时长归零）
  const [manualName, manualLoc] = resolveManualPlace(elder.id, state.manual_place);
  if (manualLoc) {
    const nowTs = isoBeijing();
    track = [...track.slice(0, -1), { ts: nowTs, lng: manualLoc[0], lat: manualLoc[1], place: manualName as string, source: "手动输入" }];
  }

  const ruleResult = runRules(elder, track);
  const latest = track[track.length - 1];
  const placeDesc = manualLoc ? (manualName as string) : (await reverseGeocode(latest.lng, latest.lat))[0];

  const ruleText = ruleResult.signals.length
    ? ruleResult.signals.map((s) => `- [${s.level}] ${s.rule}：${s.detail}`).join("\n")
    : "- 各项规则检查均未触发异常";

  let analysis: string | null = null;
  if (llmAvailable()) {
    const userPrompt = `## 老人档案\n${profileBrief(elder)}\n\n`
      + `## 规则引擎信号（当前时间 ${isoBeijing().slice(11, 16)}，位置来源：${sourceDesc}）\n`
      + `综合风险等级：${ruleResult.level}\n${ruleText}\n\n`
      + `## 最新位置\n${placeDesc}（距家 ${ruleResult.distance_from_home_m} 米，已持续静止约 ${ruleResult.stationary_min} 分钟）\n\n`
      + `## 最近轨迹时间线\n${fmtTimeline(track)}\n\n请输出研判。`;
    analysis = await invokeLlm(RISK_SYSTEM, userPrompt);
  }

  logAction(elder.id, "位置安全研判", "监护人",
    `来源=${sourceDesc}｜风险等级 ${ruleResult.level}｜最新位置 ${placeDesc}｜LLM=${analysis && !analysis.startsWith("（LLM") ? "是" : "降级规则输出"}`,
    true);

  const emoji: Record<string, string> = { "无风险": "🟢", "低风险": "🟡", "中风险": "🟠", "高风险": "🔴" };
  let summary: string;
  if (analysis && !analysis.startsWith("（LLM")) {
    summary = analysis;
  } else {
    summary = `${emoji[ruleResult.level]} **综合风险等级：${ruleResult.level}**\n\n${ruleText}\n\n`
      + `**最新位置**：${placeDesc}（距家 ${(ruleResult.distance_from_home_m / 1000).toFixed(1)} 公里，已静止约 ${ruleResult.stationary_min} 分钟）\n\n`
      + `**建议**：若多项高风险信号同时触发，请立即联系老人；联系不上时按「先家属后报警」顺序行动，并使用「应急资源」与「寻人材料」功能。`;
  }
  if (sourceDesc.includes("已回退模拟轨迹")) summary = `⚠️ ${sourceDesc}\n\n${summary}`;

  thread.rule_result = ruleResult as unknown as Record<string, any>;
  thread.latest_place = placeDesc;
  state.reply = summary;
}

async function resourceRetriever(thread: ThreadState, state: AgentInput, elder: ElderProfile): Promise<void> {
  const [track, sourceDesc] = await getTrack(state, elder);
  const { center, placeDesc, lastSeen } = await latestContext(elder.id, state.manual_place, track);

  const allResources = [];
  let anyApi = false;
  for (const cat of ["派出所", "医院", "救助站"]) {
    const [items, usedApi] = await searchNearby(center[0], center[1], cat, 3000, 3);
    allResources.push(...items);
    anyApi = anyApi || usedApi;
  }
  allResources.sort((a, b) => a.distance_m - b.distance_m);

  const [manualName, manualLoc] = resolveManualPlace(elder.id, state.manual_place);
  const locDesc = manualLoc ? describeSource("manual", manualName) : sourceDesc;
  logAction(elder.id, "应急资源检索", "监护人",
    `位置来源=${locDesc}｜基于位置 ${placeDesc} 检索周边资源 ${allResources.length} 条｜数据源=${anyApi ? "高德API" : "内置模拟"}`,
    true);

  let advice: string | null = null;
  if (llmAvailable()) {
    const resText = allResources.map((r) => `- ${r.category}｜${r.name}｜${r.distance_m.toFixed(0)}米｜${r.phone}｜${r.address}`).join("\n");
    advice = await invokeLlm(RESOURCE_SYSTEM,
      `老人：${profileBrief(elder)}\n当前位置：${placeDesc}（最后已知时间 ${lastSeen.slice(11, 16)}）\n\n周边应急资源：\n${resText}`);
  }

  const tableLines = ["| 类别 | 名称 | 距离 | 电话 | 地址 |", "| --- | --- | --- | --- | --- |"];
  for (const r of allResources) {
    tableLines.push(`| ${r.category} | ${r.name} | ${(r.distance_m / 1000).toFixed(1)}km | ${r.phone} | ${r.address} |`);
  }

  const head = `已基于老人最后已知位置 **${placeDesc}** 检索 3 公里内应急资源（位置来源：${locDesc}；数据源：${anyApi ? "高德开放平台" : "内置演示数据"}）：\n\n${tableLines.join("\n")}`;
  const tail = advice && !advice.startsWith("（LLM")
    ? advice
    : "\n\n**行动建议**：1) 持续拨打老人电话/手表；2) 请紧急联系人就近寻找；3) 联系不上且风险信号持续时，携带老人照片与特征信息前往最近派出所报警；4) 报警时说明认知障碍情况、最后出现时间地点与衣着特征。";

  thread.resources = allResources as unknown as Record<string, any>[];
  thread.latest_place = placeDesc;
  state.reply = head + tail;
}

async function noticeGenerator(thread: ThreadState, state: AgentInput, elder: ElderProfile): Promise<void> {
  const [track, sourceDesc] = await getTrack(state, elder);
  const { placeDesc, lastSeen } = await latestContext(elder.id, state.manual_place, track);
  const lostTime = lastSeen.slice(0, 16).replace("T", " ");
  const contact = elder.emergency_contacts[0];

  const facts: Record<string, string> = {
    "老人姓名": elder.name,
    "最后已知时间": lostTime,
    "最后出现地点": placeDesc,
    "紧急联系人": `${contact.name}（${contact.relation}）${contact.phone}`,
  };

  let body: string | null = null;
  if (llmAvailable()) {
    const subjectLabel = elder.person_type === "child" ? "儿童（未成年人，监护人代为填写档案）" : "老人";
    const userPrompt = `老人档案：${profileBrief(elder)}\n`
      + `走失人员类型：${subjectLabel}\n`
      + `体貌特征：${elder.appearance}\n`
      + `最后已知位置：${placeDesc}（时间 ${lostTime}）\n`
      + `最近轨迹：\n${fmtTimeline(track)}\n\n请生成寻人启事。`;
    body = await invokeLlm(NOTICE_SYSTEM, userPrompt);
  }

  if (!body || body.startsWith("（LLM")) {
    body = `《寻人启事：${elder.name}》\n\n`
      + `${elder.name}，${elder.age}岁，${elder.gender}，${elder.diagnosis}。`
      + `于 ${lostTime} 最后出现在 ${placeDesc}，此后失去联系。\n\n`
      + `体貌特征：${elder.appearance}。\n\n`
      + `如有发现，请第一时间联系：${contact.name}（${contact.relation}） ${contact.phone}，或就近送至派出所、救助站。\n\n`
      + `恳请广大好心人留意，感谢！\n\n`
      + `—— 本启事由「归途守护」辅助生成（规则模板模式），发布前请监护人核实内容。`;
  } else if (!body.includes("归途守护")) {
    body += "\n\n—— 本启事由「归途守护」辅助生成，发布前请监护人核实内容。";
  }

  const [manualName, manualLoc] = resolveManualPlace(elder.id, state.manual_place);
  const locDesc = manualLoc ? describeSource("manual", manualName) : sourceDesc;
  logAction(elder.id, "寻人材料生成", "监护人",
    `位置来源=${locDesc}｜生成寻人启事（最后位置 ${placeDesc}）｜LLM=${body.includes("规则模板") ? "降级模板" : "是"}`,
    true);

  const notice: NoticeMaterial = { title: `寻人启事：${elder.name}`, body, generated_at: isoBeijing(), key_facts: facts };
  thread.notice = notice;
  thread.latest_place = placeDesc;
  state.reply = `✅ 已为 **${elder.name}** 生成寻人材料（最后已知位置：${placeDesc}）。请前往「寻人材料」页预览、核实后使用。`;
}

async function chatAssistant(state: AgentInput, elder: ElderProfile, thread: ThreadState): Promise<void> {
  if (llmAvailable()) {
    const out = await invokeLlm(
      "你是「归途守护」系统的监护人助手，服务对象是认知障碍老人的家属。"
      + "系统具备三项能力：位置安全研判、应急资源检索、寻人材料生成。回答要简短友好，并主动引导使用上述功能。"
      + `当前服务对象：${profileBrief(elder)}。`,
      `对话历史：\n${recentHistory(thread)}\n\n监护人本轮消息：${state.message}`,
    );
    if (out && !out.startsWith("（LLM")) { state.reply = out; return; }
  }
  state.reply = "您好，我是「归途守护」监护人助手（当前为降级模式，可在工作台右上角「设置」填入 DeepSeek Key 启用 AI 对话）。"
    + "您可以直接使用以下功能：\n- **位置安全研判**：查看老人当前风险等级与触发信号\n"
    + "- **应急资源检索**：查找老人最后位置附近的派出所/医院/救助站\n"
    + "- **寻人材料生成**：一键生成规范寻人启事\n\n也可直接输入，如「研判当前风险」。";
}

/* ---------- 入口：consent_gate → supervisor → 专家 → respond ---------- */

export async function runAgent(input: AgentInput, receipt = ""): Promise<{
  intent: string; consent_ok: boolean; reply: string;
  thread: ThreadState; llm_available: boolean;
}> {
  const elder = findElder(input.elder_id);
  if (!elder) throw new Error("老人不存在");
  const thread = getThread(`${input.guardian_id}:${input.elder_id}`);
  const state: AgentInput & { reply?: string } = { ...input };

  // 授权网关：凭据验签优先（跨实例一致），双重知情授权缺一即拦截
  const ok = await consentOk(elder, receipt);
  logAction(elder.id, "会话进入", "监护人", `授权校验：${ok ? "通过" : "拒绝"}，请求：${input.message.slice(0, 50)}`, ok);

  let intent = "blocked";
  if (ok) {
    intent = await routeIntent(thread, state);
    if (intent === "risk") await riskAnalyst(thread, state, elder);
    else if (intent === "resource") await resourceRetriever(thread, state, elder);
    else if (intent === "notice") await noticeGenerator(thread, state, elder);
    else await chatAssistant(state, elder, thread);
  } else {
    state.reply = `⛔ **无法处理该请求**\n\n${consentBlockReason(elder)}\n\n`
      + `根据《个人信息保护法》与系统伦理准则，位置数据属于敏感个人信息：`
      + `仅在取得**监护人知情授权**与**老人本人知情授权**且未撤回的前提下，`
      + `系统才会进行位置研判、资源检索与材料生成。\n\n`
      + `您可以在「授权与合规」页面完成签署或查看授权范围。`;
  }

  // respond：写入会话记忆（checkpoint 语义）
  const reply = state.reply || "处理完成。";
  thread.messages.push({ role: "human", content: input.message }, { role: "ai", content: reply });

  return { intent, consent_ok: ok, reply, thread, llm_available: llmAvailable() };
}
