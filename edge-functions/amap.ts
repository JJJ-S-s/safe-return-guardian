/* 高德开放平台工具封装：逆地理编码、周边应急资源检索（与本地 Python 版 amap.py 一致）。
   无 Key 或网络异常时自动降级为内置模拟数据，保证演示不依赖外部服务。
   高德要求 GCJ-02 坐标，模拟数据为 WGS-84，调用前做转换。 */

import { LANDMARK_TABLE, MOCK_POI_TABLE, type EmergencyResource } from "./data.ts";
import { haversineM, wgs84ToGcj02 } from "./geo.ts";
import { getRuntimeSettings } from "./state.ts";

const SEARCH_KEYWORDS: Record<string, string> = { "派出所": "派出所", "医院": "医院", "救助站": "救助站" };

async function amapGet(path: string, params: Record<string, string | number>): Promise<any | null> {
  const key = getRuntimeSettings().amap_key;
  if (!key) return null;
  try {
    const qs = new URLSearchParams({ key, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
    const resp = await fetch(`https://restapi.amap.com/v3/${path}?${qs.toString()}`, { signal: AbortSignal.timeout(4000) });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/** 返回 (位置描述, 是否真实调用了高德API)。 */
export async function reverseGeocode(lng: number, lat: number): Promise<[string, boolean]> {
  const gcj = wgs84ToGcj02(lng, lat);
  const data = await amapGet("geocode/regeo", { location: `${gcj[0].toFixed(6)},${gcj[1].toFixed(6)}` });
  const addr = data?.status === "1" ? data?.regeocode?.formatted_address : null;
  if (typeof addr === "string" && addr) return [addr, true];
  return [nearestLandmark(lng, lat), false];
}

function nearestLandmark(lng: number, lat: number): string {
  let best = "";
  let dist = Infinity;
  for (const [name, loc] of LANDMARK_TABLE) {
    const d = haversineM([lng, lat], loc);
    if (d < dist) { best = name; dist = d; }
  }
  // 内置地标仅覆盖演示城区：登记人员可能在其他城市，此时给出坐标描述而非误导性地标名
  if (dist > 50000) return `陌生区域（坐标 ${lat.toFixed(4)}, ${lng.toFixed(4)}）`;
  if (best.includes("附近")) return best;
  return dist > 200 ? `${best}附近` : best;
}

/** 按类别（派出所/医院/救助站）检索周边应急资源，返回 (结果, 是否真实调用了API)。 */
export async function searchNearby(
  lng: number, lat: number, category: string, radiusM = 3000, limit = 4,
): Promise<[EmergencyResource[], boolean]> {
  const keyword = SEARCH_KEYWORDS[category] || category;
  const gcj = wgs84ToGcj02(lng, lat);
  const data = await amapGet("place/around", {
    location: `${gcj[0].toFixed(6)},${gcj[1].toFixed(6)}`, keywords: keyword,
    radius: Math.round(radiusM), offset: limit, page: 1,
  });
  const resources: EmergencyResource[] = [];
  if (data?.status === "1" && Array.isArray(data?.pois)) {
    for (const poi of data.pois) {
      const [plng, plat] = String(poi?.location || "0,0").split(",").map(Number);
      if (!Number.isFinite(plng) || !Number.isFinite(plat)) continue;
      const tel = String(poi?.tel || poi?.telList || "010-114（查询台）");
      resources.push({
        name: String(poi?.name || "未知"),
        category,
        address: String(poi?.address || "地址待补充").slice(0, 40),
        phone: tel.slice(0, 20),
        distance_m: Number(poi?.distance) || haversineM([lng, lat], [plng, plat]),
        location: [plng, plat],
        note: "数据来源：高德开放平台",
      });
    }
    if (resources.length) return [resources, true];
  }
  return [mockNearby(lng, lat, category, radiusM, limit), false];
}

function mockNearby(lng: number, lat: number, category: string, radiusM: number, limit: number): EmergencyResource[] {
  const matched = MOCK_POI_TABLE
    .filter((r) => r.category === category)
    .map((r) => ({ ...r, distance_m: Math.round(haversineM([lng, lat], r.location)) }))
    .filter((r) => r.distance_m <= radiusM)
    .sort((a, b) => a.distance_m - b.distance_m)
    .slice(0, limit)
    .map((r) => ({ ...r, note: "演示模拟数据（未配置高德Key或网络不可用）" }));
  // 内置点位仅覆盖演示城区：登记人员的住址可能在其他城市，此时按最后已知位置生成模拟点位，
  // 保证降级模式下三类应急资源始终可见（并明确标注为模拟数据）。
  return matched.length ? matched : syntheticNearby(lng, lat, category, radiusM, limit);
}

function seedOf(lng: number, lat: number, category: string): number {
  const s = `${lng.toFixed(3)},${lat.toFixed(3)},${category}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** 同一位置 + 同一类别的生成结果稳定（跨 Edge 实例一致），避免刷新后点位跳变。 */
function syntheticNearby(lng: number, lat: number, category: string, radiusM: number, limit: number): EmergencyResource[] {
  const seed = seedOf(lng, lat, category);
  const phone = category === "派出所" ? "110" : category === "医院" ? "120" : "12345";
  const maxDist = Math.max(600, Math.min(radiusM - 200, 2800));
  const frac = (shift: number) => ((seed >> shift) & 0xffff) / 0xffff;
  const out: EmergencyResource[] = [];
  for (let i = 0; i < limit; i++) {
    const dist = 300 + frac(i * 3) * (maxDist - 300);
    const ang = frac(i * 3 + 1) * Math.PI * 2;
    const dLat = (dist * Math.cos(ang)) / 111320;
    const dLng = (dist * Math.sin(ang)) / (111320 * Math.cos((lat * Math.PI) / 180));
    out.push({
      name: `就近${category}（模拟点位 ${i + 1}）`,
      category,
      address: `距最后已知位置约 ${Math.round(dist)} 米`,
      phone,
      distance_m: Math.round(dist),
      location: [Number((lng + dLng).toFixed(6)), Number((lat + dLat).toFixed(6))],
      note: "演示模拟数据（该区域无内置点位且未配置高德Key）",
    });
  }
  return out.sort((a, b) => a.distance_m - b.distance_m);
}

/** 高德路径规划（步行/驾车）。输入为 WGS-84，返回路线为 GCJ-02（可直接叠加高德底图）。
    无 Key 或失败时返回 null，由调用方降级为直线示意。 */
export async function directionRoute(
  from: number[], to: number[], mode: "walking" | "driving",
): Promise<{ path: number[][]; distance_m: number; duration_s: number; mode: string; source: string; coord_source: string } | null> {
  const o = wgs84ToGcj02(from[0], from[1]);
  const d = wgs84ToGcj02(to[0], to[1]);
  const data = await amapGet(`direction/${mode}`, {
    origin: `${o[0].toFixed(6)},${o[1].toFixed(6)}`,
    destination: `${d[0].toFixed(6)},${d[1].toFixed(6)}`,
    extensions: "base",
  });
  const path0 = data?.status === "1" ? data?.route?.paths?.[0] : null;
  if (!path0) return null;
  const distanceM = Number(path0.distance) || 0;
  const durationS = Number(path0.duration) || distanceM / (mode === "walking" ? 1.0 : 8.0);
  const steps = Array.isArray(path0.steps) ? path0.steps : [];
  const pts: number[][] = [];
  for (const s of steps) {
    for (const pair of String(s?.polyline || "").split(";")) {
      const [x, y] = pair.split(",").map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    }
  }
  return {
    path: pts.length ? pts : [[o[0], o[1]], [d[0], d[1]]],
    distance_m: distanceM,
    duration_s: durationS,
    mode,
    source: "amap",
    coord_source: "gcj02",
  };
}
