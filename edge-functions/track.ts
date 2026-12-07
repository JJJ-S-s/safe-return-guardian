/* 轨迹模拟器：以当前时间（北京时间）为锚倒推生成轨迹，normal（日常）/ lost（走失演练）两种模式。
   固定分钟级随机种子，同一分钟内多次请求结果一致（与本地 Python 版 track.py 一致）。 */

import { LOST_DESTINATION, PLACE_TABLE, type TrackPoint } from "./data.ts";
import { beijingMinuteSeed, isoBeijing } from "./geo.ts";

function xmur3(str: string): () => number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
}

function mulberry32(a: number): () => number {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed: string): () => number {
  return mulberry32(xmur3(seed)());
}

function jitter(rng: () => number, lng: number, lat: number, meter: number): number[] {
  const d = meter / 111000;
  return [lng + (rng() * 2 - 1) * d, lat + (rng() * 2 - 1) * d];
}

function pt(now: Date, offsetMin: number, lng: number, lat: number, place: string): TrackPoint {
  return { ts: isoBeijing(new Date(now.getTime() + offsetMin * 60000)), lng, lat, place, source: "模拟轨迹" };
}

function stay(
  pts: TrackPoint[], now: Date, place: string, loc: number[],
  fromMin: number, toMin: number, rng: () => number, stepMin = 15, wanderM = 15.0,
): void {
  for (let m = fromMin; m <= toMin; m += stepMin) {
    const [lng, lat] = jitter(rng, loc[0], loc[1], wanderM);
    pts.push(pt(now, m, lng, lat, place));
  }
}

function interp(a: number[], b: number[], steps: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < steps; i++) {
    out.push([a[0] + ((b[0] - a[0]) * (i + 1)) / steps, a[1] + ((b[1] - a[1]) * (i + 1)) / steps]);
  }
  return out;
}

function move(
  pts: TrackPoint[], now: Date, place: string, a: number[], b: number[], startMin: number, minutes: number,
): void {
  const steps = Math.floor(minutes / 5);
  interp(a, b, steps).forEach(([lng, lat], i) => {
    pts.push(pt(now, startMin + 5 * (i + 1), lng, lat, place));
  });
}

export function generateTrack(elderId: string, mode = "normal", now: Date = new Date()): TrackPoint[] {
  const rng = makeRng(`${elderId}-${mode}-${beijingMinuteSeed(now)}`);
  const places = PLACE_TABLE[elderId];
  if (!places || Object.keys(places).length < 3) throw new Error("老人不存在或缺少地点表");
  const names = Object.keys(places);
  const home = places[names[0]];
  const market = places[names[1]];
  const park = places[names[2]];
  const pts: TrackPoint[] = [];

  if (mode === "lost") {
    const [destName, destLoc] = LOST_DESTINATION[elderId];
    // 200 分钟前：在家
    stay(pts, now, "家", home, -200, -170, rng, 10);
    // 170~140 分钟前：去菜市场途中
    move(pts, now, "前往菜市场途中", home, market, -170, 30);
    // 140~110 分钟前：菜市场买菜
    stay(pts, now, names[1], market, -140, -110, rng, 10, 30);
    // 110~70 分钟前：离开市场后游走（认知障碍典型漂移轨迹）
    const wander = interp(market, destLoc, 8);
    wander.forEach(([lng, lat], i) => {
      const [jlng, jlat] = jitter(rng, lng, lat, 40);
      pts.push(pt(now, -110 + 5 * (i + 1), jlng, jlat, i >= 6 ? destName : "陌生街道"));
    });
    // 70 分钟前到达陌生位置后一直静止
    stay(pts, now, destName, destLoc, -70, 0, rng, 10, 10);
  } else {
    // 200 分钟前在家；150 分钟前去公园；70 分钟前返程；50 分钟前到家
    stay(pts, now, "家", home, -200, -150, rng, 10);
    move(pts, now, "前往公园途中", home, park, -150, 20);
    stay(pts, now, names[2], park, -130, -70, rng, 10, 40);
    move(pts, now, "返回家中途中", park, home, -70, 20);
    stay(pts, now, "家", home, -50, 0, rng, 10);
  }

  pts.sort((a, b) => a.ts.localeCompare(b.ts));
  return pts;
}
