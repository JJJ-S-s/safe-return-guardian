/* 归途守护 Edge Function HTTP 处理器。
   发布后由网关挂载在 /functions/v1/app（含子路径）；按路径中的 /api/ 段路由，与本地 FastAPI 契约一致。 */

import { directionRoute, reverseGeocode, searchNearby } from "./amap.ts";
import { runAgent, SOURCE_OPTIONS } from "./agent.ts";
import { consentOk, signReceipt } from "./consent.ts";
import { LOST_DESTINATION, PLACE_TABLE, type EmergencyResource } from "./data.ts";
import { haversineM } from "./geo.ts";
import { runRules } from "./rules.ts";
import {
  applySettings, consentBlockReason, consentGranted, editNotice, findElder, getRuntimeSettings,
  getThread, listElders, listLogs, registerPerson, setConsent, type ThreadState,
} from "./state.ts";
import { generateTrack } from "./track.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-consent-receipt",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

const SIMULATED_DESC = "模拟轨迹（演示数据，非真实采集）";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
}

function fail(detail: string, status: number): Response {
  return json({ detail }, status);
}

function buildSections(t: ThreadState) {
  const place = t.latest_place || "";
  const rr = t.rule_result;
  return {
    risk: rr
      ? {
          level: rr.level,
          signals: rr.signals,
          distance_from_home_m: rr.distance_from_home_m ?? 0,
          stationary_min: rr.stationary_min ?? 0,
          latest_place: place,
        }
      : null,
    resources: t.resources ? { latest_place: place, items: t.resources } : null,
    notice: t.notice,
  };
}

async function readJson(request: Request): Promise<Record<string, any> | null> {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > 100_000) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function settingsView() {
  const s = getRuntimeSettings();
  return {
    deepseek_configured: !!s.deepseek_api_key,
    amap_configured: !!s.amap_key,
    realtime_configured: !!s.location_gateway_url,
  };
}

export async function handler(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(request.url);
  const idx = url.pathname.lastIndexOf("/api/");
  const route = idx >= 0 ? url.pathname.slice(idx + 5).replace(/\/+$/, "") : "";
  // 授权凭据：签署时签发、监护人浏览器持有、随请求携带，跨 Edge 实例验签放行
  const receipt = request.headers.get("x-consent-receipt") || "";

  try {
    /* ---------- 根路径连接检查 ---------- */
    if (!route) return json({ ok: true, service: "归途守护 API", version: "1.0.0" });

    /* ---------- 状态与设置 ---------- */
    if (route === "status" && request.method === "GET") {
      const s = getRuntimeSettings();
      return json({
        llm_available: !!s.deepseek_api_key,
        amap_available: !!s.amap_key,
        realtime_available: !!s.location_gateway_url,
        llm_model: s.deepseek_api_key ? "DeepSeek" : "降级规则模式",
        map_source: s.amap_key ? "高德开放平台" : "内置演示数据",
        location_source_options: SOURCE_OPTIONS,
      });
    }

    if (route === "settings" && request.method === "GET") return json(settingsView());

    if (route === "settings" && request.method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("请求体须为 JSON 对象", 422);
      applySettings({
        deepseek_api_key: body.deepseek_api_key ?? undefined,
        amap_key: body.amap_key ?? undefined,
        location_gateway_url: body.location_gateway_url ?? undefined,
      });
      return json(settingsView());
    }

    /* ---------- 监护对象（内置演示档案 + 登记档案）与轨迹 ---------- */
    if (route === "elders" && request.method === "GET") {
      // 凭据验签通过即同步各实例内存授权状态（验签对 id 不匹配的凭据快速失败）
      for (const e of listElders()) await consentOk(e, receipt);
      const result = listElders().map((elder) => {
        let assessment;
        try {
          assessment = runRules(elder, generateTrack(elder.id, "lost"));
        } catch {
          assessment = { level: "未知", signals: [] };
        }
        return {
          id: elder.id, name: elder.name, age: elder.age, gender: elder.gender,
          diagnosis: elder.diagnosis,
          person_type: elder.person_type || "elder",
          custom: !!elder.custom,
          risk_level: assessment.level,
          risk_signals: (assessment.signals || []).map((s) => s.rule),
          consent_ok: consentGranted(elder), consent_revoked: elder.consent.revoked,
        };
      });
      return json(result);
    }

    const elderMatch = route.match(/^elders\/([^/]+)(?:\/(places|track|resources|consent))?$/);

    if (request.method === "GET" && elderMatch && !elderMatch[2]) {
      const elder = findElder(elderMatch[1]);
      if (!elder) return fail("监护对象不存在", 404);
      // 「授权与合规」页读取详情前先凭据验签同步，保证页面显示与实际放行状态一致
      await consentOk(elder, receipt);
      return json(elder);
    }

    if (request.method === "GET" && elderMatch && elderMatch[2] === "places") {
      const elder = findElder(elderMatch[1]);
      if (!elder) return fail("监护对象不存在", 404);
      const places = Object.entries(PLACE_TABLE[elder.id] || {})
        .filter(([n]) => n !== "家")
        .map(([name, location]) => ({ name, location }));
      const dest = LOST_DESTINATION[elder.id];
      if (dest) places.push({ name: dest[0], location: dest[1] });
      return json({ places });
    }

    if (request.method === "GET" && elderMatch && elderMatch[2] === "track") {
      const elder = findElder(elderMatch[1]);
      if (!elder) return fail("监护对象不存在", 404);
      const mode = url.searchParams.get("mode") || "lost";
      if (mode !== "normal" && mode !== "lost") return fail("mode 仅支持 normal/lost", 400);
      if (!(await consentOk(elder, receipt))) return fail(consentBlockReason(elder), 403);
      const track = generateTrack(elder.id, mode);
      const latest = track[track.length - 1];
      const [placeDesc] = await reverseGeocode(latest.lng, latest.lat);
      const assessment = runRules(elder, track);
      return json({
        points: track, latest,
        latest_place_desc: placeDesc,
        risk_level: assessment.level,
        distance_from_home_m: assessment.distance_from_home_m,
        stationary_min: assessment.stationary_min,
        signals: assessment.signals,
        source_desc: SIMULATED_DESC,
      });
    }

    if (request.method === "GET" && elderMatch && elderMatch[2] === "resources") {
      const elder = findElder(elderMatch[1]);
      if (!elder) return fail("监护对象不存在", 404);
      if (!(await consentOk(elder, receipt))) return fail(consentBlockReason(elder), 403);
      const mode = url.searchParams.get("mode") || "lost";
      const manualPlace = url.searchParams.get("manual_place") || "";

      const track = generateTrack(elder.id, mode === "normal" ? "normal" : "lost");
      const latest = track[track.length - 1];
      const places = PLACE_TABLE[elder.id] || {};
      const dest = LOST_DESTINATION[elder.id];
      let center: number[]; let placeDesc: string; let sourceDesc: string;
      if (manualPlace && places[manualPlace]) {
        center = places[manualPlace]; placeDesc = manualPlace; sourceDesc = `监护人手动指定位置：${manualPlace}`;
      } else if (manualPlace && dest && manualPlace === dest[0]) {
        center = dest[1]; placeDesc = manualPlace; sourceDesc = `监护人手动指定位置：${manualPlace}`;
      } else {
        center = [latest.lng, latest.lat];
        placeDesc = (await reverseGeocode(latest.lng, latest.lat))[0];
        sourceDesc = SIMULATED_DESC;
      }

      const allResources: EmergencyResource[] = [];
      let anyApi = false;
      for (const cat of ["派出所", "医院", "救助站"]) {
        const [items, usedApi] = await searchNearby(center[0], center[1], cat, 3000, 3);
        allResources.push(...items);
        anyApi = anyApi || usedApi;
      }
      allResources.sort((a, b) => a.distance_m - b.distance_m);
      return json({
        latest_place_desc: placeDesc,
        last_seen_at: latest.ts,
        center,
        center_name: placeDesc,
        resources: allResources,
        data_source: anyApi ? "amap" : "mock",
        source_desc: sourceDesc,
      });
    }

    /* ---------- 人员信息登记（老人 / 儿童，登记不等于授权） ---------- */
    if (route === "persons" && request.method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("请求体须为 JSON 对象", 422);
      try {
        const elder = registerPerson(body as any);
        return json(elder);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), 400);
      }
    }

    /* ---------- 路线规划：高德路径优先，未配置 Key 时直线示意 ---------- */
    if (route === "route" && request.method === "GET") {
      const parse = (s: string | null) => String(s || "").split(",").map(Number);
      const from = parse(url.searchParams.get("from"));
      const to = parse(url.searchParams.get("to"));
      const mode = url.searchParams.get("mode") === "driving" ? "driving" : "walking";
      if (from.length !== 2 || to.length !== 2 || ![...from, ...to].every(Number.isFinite)) {
        return fail("from/to 须为 lng,lat 格式", 400);
      }
      const real = await directionRoute(from, to, mode);
      if (real) return json(real);
      const dist = haversineM(from, to);
      return json({
        path: [from, to],
        distance_m: Math.round(dist),
        duration_s: Math.round(mode === "driving" ? dist / 8 : dist / 1.1),
        mode,
        source: "straight-line",
        coord_source: "wgs84",
      });
    }

    /* ---------- 智能体 ---------- */
    if (route === "agent" && request.method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("请求体须为 JSON 对象", 422);
      const elderId = String(body.elder_id || "");
      if (!findElder(elderId)) return fail("监护对象不存在", 404);
      const locationSource = String(body.location_source || "simulated");
      if (!SOURCE_OPTIONS.includes(locationSource)) return fail(`location_source 仅支持 ${SOURCE_OPTIONS.join("/")}`, 400);
      const result = await runAgent({
        elder_id: elderId,
        guardian_id: String(body.guardian_id || "guardian-a"),
        message: String(body.message || "").slice(0, 4000),
        track_mode: body.track_mode === "normal" ? "normal" : "lost",
        location_source: locationSource,
        manual_place: String(body.manual_place || ""),
      }, receipt);
      return json({
        intent: result.intent,
        consent_ok: result.consent_ok,
        reply: result.reply,
        sections: buildSections(result.thread),
        llm_available: result.llm_available,
      });
    }

    if (route === "agent/history" && request.method === "GET") {
      const guardianId = url.searchParams.get("guardian_id") || "guardian-a";
      const elderId = url.searchParams.get("elder_id") || "";
      if (!findElder(elderId)) return fail("监护对象不存在", 404);
      const t = getThread(`${guardianId}:${elderId}`);
      if (!t.messages.length) return json({ exists: false, messages: [], sections: null });
      return json({
        exists: true,
        messages: t.messages.map((m) => ({ role: m.role, content: m.content })),
        sections: buildSections(t),
      });
    }

    /* ---------- 寻人材料人工修正（反幻觉补救通道） ---------- */
    if (route === "notice-edit" && request.method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("请求体须为 JSON 对象", 422);
      const elderId = String(body.elder_id || "");
      if (!findElder(elderId)) return fail("监护对象不存在", 404);
      const guardianId = String(body.guardian_id || "guardian-a");
      const text = String(body.body ?? "").trim();
      if (!text) return fail("修正内容不能为空", 422);
      const notice = editNotice(`${guardianId}:${elderId}`, text.slice(0, 8000));
      if (!notice) return fail("该会话暂无寻人材料，请先在「寻人材料」页生成", 404);
      return json({ notice });
    }

    /* ---------- 授权与审计 ---------- */
    if (request.method === "POST" && elderMatch && elderMatch[2] === "consent") {
      const elder = findElder(elderMatch[1]);
      if (!elder) return fail("监护对象不存在", 404);
      const body = await readJson(request);
      if (!body || typeof body.granted !== "boolean") return fail("granted 须为布尔值", 422);
      setConsent(elder, body.granted);
      return json({
        consent: elder.consent,
        consent_ok: consentGranted(elder),
        receipt: body.granted ? await signReceipt(elder.id) : null,
      });
    }

    if (route === "audit" && request.method === "GET") {
      return json(listLogs(url.searchParams.get("elder_id") || undefined));
    }

    return fail("Not Found", 404);
  } catch (e) {
    return fail(`服务内部错误：${e instanceof Error ? e.message : String(e)}`, 500);
  }
}
