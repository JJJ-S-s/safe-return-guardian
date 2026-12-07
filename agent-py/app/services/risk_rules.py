"""确定性风险规则引擎：在 LLM 研判之前先算出可解释的客观风险信号。

规则（v1）：
1. geofence_breach   电子围栏偏离
2. stationary_anomaly 围栏外长时间静止（走失后滞留的典型特征）
3. unknown_area       陌生区域（超出全部日常活动地点 300m）
4. time_anomaly       深夜未归家
5. track_drift        近 60 分钟持续向外移动（疑似走失进行中）
"""

from datetime import datetime, timedelta

from app.config import settings
from app.schemas import ElderProfile, RiskAssessment, RiskLevel, RiskSignal, TrackPoint
from app.services.mock_data import PLACE_TABLE
from app.services.track import haversine_m

_LEVEL_ORDER = {RiskLevel.NONE: 0, RiskLevel.LOW: 1, RiskLevel.MEDIUM: 2, RiskLevel.HIGH: 3}


def stationary_minutes(track: list[TrackPoint], now: datetime, move_radius_m: float = 80.0) -> int:
    """从轨迹尾部回溯，计算最新位置的持续静止时长（分钟）。"""
    if not track:
        return 0
    last = track[-1]
    start_ts = track[-1].ts
    for pt in reversed(track):
        if haversine_m([pt.lng, pt.lat], [last.lng, last.lat]) > move_radius_m:
            break
        start_ts = pt.ts
    return max(0, int((now - start_ts).total_seconds() // 60))


def run_rules(elder: ElderProfile, track: list[TrackPoint], now: datetime | None = None) -> RiskAssessment:
    now = now or datetime.now()
    signals: list[RiskSignal] = []

    if not track:
        return RiskAssessment(level=RiskLevel.NONE, signals=[], latest_place="无轨迹数据", assessed_at=now)

    latest = track[-1]
    latest_loc = [latest.lng, latest.lat]
    dist_home = haversine_m(latest_loc, elder.home_location)
    dist_fence = haversine_m(latest_loc, elder.geofence_center)
    stay_min = stationary_minutes(track, now)

    # 1. 电子围栏偏离
    if dist_fence > elder.geofence_radius_m:
        signals.append(
            RiskSignal(
                rule="电子围栏偏离",
                level=RiskLevel.HIGH,
                detail=f"当前位置距安全围栏中心 {dist_fence:.0f} 米，超出围栏半径 {elder.geofence_radius_m:.0f} 米，距家 {dist_home/1000:.1f} 公里。",
            )
        )

    # 2. 围栏外长时间静止
    if dist_fence > elder.geofence_radius_m and stay_min >= settings.stationary_threshold_min:
        signals.append(
            RiskSignal(
                rule="静止异常",
                level=RiskLevel.HIGH,
                detail=f"老人已在陌生位置持续停留约 {stay_min} 分钟（阈值 {settings.stationary_threshold_min} 分钟），且该位置位于安全围栏之外，符合走失后滞留特征。",
            )
        )

    # 3. 陌生区域
    known_places = list(PLACE_TABLE.get(elder.id, {}).values())
    if known_places:
        min_known = min(haversine_m(latest_loc, p) for p in known_places)
        if min_known > 300:
            signals.append(
                RiskSignal(
                    rule="陌生区域",
                    level=RiskLevel.MEDIUM,
                    detail=f"当前位置距老人全部日常活动地点均超过 {min_known:.0f} 米（最近 {min_known/1000:.1f} 公里），不属于熟悉活动范围。",
                )
            )

    # 4. 深夜未归家
    hour = now.hour
    if (hour >= 22 or hour < 6) and dist_home > 150:
        signals.append(
            RiskSignal(
                rule="时段异常",
                level=RiskLevel.HIGH,
                detail=f"当前为夜间时段（{now.strftime('%H:%M')}），老人未在家，距家 {dist_home/1000:.1f} 公里，存在夜间走失风险。",
            )
        )

    # 5. 近 60 分钟持续向外移动
    recent = [p for p in track if p.ts >= now - timedelta(minutes=60)]
    if len(recent) >= 3:
        first_d = haversine_m([recent[0].lng, recent[0].lat], elder.home_location)
        grew = [haversine_m([p.lng, p.lat], elder.home_location) for p in recent]
        net_increase = grew[-1] - grew[0]
        if first_d > 200 and net_increase > 300 and grew[-1] == max(grew):
            signals.append(
                RiskSignal(
                    rule="轨迹外漂",
                    level=RiskLevel.MEDIUM,
                    detail=f"近 {int((now - recent[0].ts).total_seconds() // 60)} 分钟内老人持续向外移动，离家距离净增加 {net_increase:.0f} 米，疑似正在走失途中。",
                )
            )

    level = RiskLevel.NONE
    for s in signals:
        if _LEVEL_ORDER[s.level] > _LEVEL_ORDER[level]:
            level = s.level

    return RiskAssessment(
        level=level,
        signals=signals,
        latest_place=latest.place,
        distance_from_home_m=round(dist_home),
        stationary_min=stay_min,
        assessed_at=now,
        source="rule-engine",
    )
