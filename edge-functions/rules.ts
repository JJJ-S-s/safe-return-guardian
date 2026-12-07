/* 确定性风险规则引擎：在 LLM 研判之前先算出可解释的客观风险信号（与本地 Python 版 risk_rules.py 一致）。
   规则：电子围栏偏离 / 静止异常 / 陌生区域 / 时段异常 / 轨迹外漂。 */

import { PLACE_TABLE, type ElderProfile, type RiskSignal, type TrackPoint } from "./data.ts";
import { haversineM, isoBeijing, parseTs } from "./geo.ts";

export const STATIONARY_THRESHOLD_MIN = 60;

const LEVEL_ORDER: Record<string, number> = { "无风险": 0, "低风险": 1, "中风险": 2, "高风险": 3 };

export function stationaryMinutes(track: TrackPoint[], now: Date, moveRadiusM = 80.0): number {
  if (!track.length) return 0;
  const last = track[track.length - 1];
  let startTs = last.ts;
  for (let i = track.length - 1; i >= 0; i--) {
    const p = track[i];
    if (haversineM([p.lng, p.lat], [last.lng, last.lat]) > moveRadiusM) break;
    startTs = p.ts;
  }
  return Math.max(0, Math.floor((now.getTime() - parseTs(startTs)) / 60000));
}

export interface RuleResult {
  level: string;
  signals: RiskSignal[];
  latest_place: string;
  distance_from_home_m: number;
  stationary_min: number;
  assessed_at: string;
  source: string;
}

export function runRules(elder: ElderProfile, track: TrackPoint[], now: Date = new Date()): RuleResult {
  const signals: RiskSignal[] = [];
  if (!track.length) {
    return { level: "无风险", signals, latest_place: "无轨迹数据", distance_from_home_m: 0, stationary_min: 0, assessed_at: isoBeijing(now), source: "rule-engine" };
  }

  const latest = track[track.length - 1];
  const latestLoc = [latest.lng, latest.lat];
  const distHome = haversineM(latestLoc, elder.home_location);
  const distFence = haversineM(latestLoc, elder.geofence_center);
  const stayMin = stationaryMinutes(track, now);

  // 1. 电子围栏偏离
  if (distFence > elder.geofence_radius_m) {
    signals.push({
      rule: "电子围栏偏离", level: "高风险",
      detail: `当前位置距安全围栏中心 ${distFence.toFixed(0)} 米，超出围栏半径 ${elder.geofence_radius_m.toFixed(0)} 米，距家 ${(distHome / 1000).toFixed(1)} 公里。`,
    });
  }

  // 2. 围栏外长时间静止
  if (distFence > elder.geofence_radius_m && stayMin >= STATIONARY_THRESHOLD_MIN) {
    signals.push({
      rule: "静止异常", level: "高风险",
      detail: `老人已在陌生位置持续停留约 ${stayMin} 分钟（阈值 ${STATIONARY_THRESHOLD_MIN} 分钟），且该位置位于安全围栏之外，符合走失后滞留特征。`,
    });
  }

  // 3. 陌生区域
  const knownPlaces = Object.values(PLACE_TABLE[elder.id] || {});
  if (knownPlaces.length) {
    const minKnown = Math.min(...knownPlaces.map((p) => haversineM(latestLoc, p)));
    if (minKnown > 300) {
      signals.push({
        rule: "陌生区域", level: "中风险",
        detail: `当前位置距老人全部日常活动地点均超过 ${minKnown.toFixed(0)} 米（最近 ${(minKnown / 1000).toFixed(1)} 公里），不属于熟悉活动范围。`,
      });
    }
  }

  // 4. 深夜未归家
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", hour12: false }).format(now));
  if ((hour >= 22 || hour < 6) && distHome > 150) {
    signals.push({
      rule: "时段异常", level: "高风险",
      detail: `当前为夜间时段（${isoBeijing(now).slice(11, 16)}），老人未在家，距家 ${(distHome / 1000).toFixed(1)} 公里，存在夜间走失风险。`,
    });
  }

  // 5. 近 60 分钟持续向外移动
  const cutoff = now.getTime() - 60 * 60000;
  const recent = track.filter((p) => parseTs(p.ts) >= cutoff);
  if (recent.length >= 3) {
    const firstD = haversineM([recent[0].lng, recent[0].lat], elder.home_location);
    const grew = recent.map((p) => haversineM([p.lng, p.lat], elder.home_location));
    const netIncrease = grew[grew.length - 1] - grew[0];
    if (firstD > 200 && netIncrease > 300 && grew[grew.length - 1] === Math.max(...grew)) {
      const spanMin = Math.max(0, Math.floor((now.getTime() - parseTs(recent[0].ts)) / 60000));
      signals.push({
        rule: "轨迹外漂", level: "中风险",
        detail: `近 ${spanMin} 分钟内老人持续向外移动，离家距离净增加 ${netIncrease.toFixed(0)} 米，疑似正在走失途中。`,
      });
    }
  }

  let level = "无风险";
  for (const s of signals) if (LEVEL_ORDER[s.level] > LEVEL_ORDER[level]) level = s.level;

  return {
    level, signals, latest_place: latest.place,
    distance_from_home_m: Math.round(distHome), stationary_min: stayMin,
    assessed_at: isoBeijing(now), source: "rule-engine",
  };
}
