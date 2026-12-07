"""轨迹模拟器：以当前时间为锚倒推生成轨迹，支持 normal（日常）与 lost（走失演练）两种模式。

坐标均为 WGS-84。使用固定随机种子保证同一分钟内多次请求结果一致。
"""

import math
import random
from datetime import datetime, timedelta

from app.schemas import TrackPoint
from app.services.mock_data import LOST_DESTINATION, PLACE_TABLE


def _interp(p1: list[float], p2: list[float], steps: int) -> list[list[float]]:
    return [
        [
            p1[0] + (p2[0] - p1[0]) * (i + 1) / steps,
            p1[1] + (p2[1] - p1[1]) * (i + 1) / steps,
        ]
        for i in range(steps)
    ]


def _jitter(rng: random.Random, lng: float, lat: float, meter: float) -> list[float]:
    d = meter / 111_000
    return [lng + rng.uniform(-d, d), lat + rng.uniform(-d, d)]


def _stay(
    pts: list[TrackPoint],
    place: str,
    loc: list[float],
    start: datetime,
    end: datetime,
    rng: random.Random,
    step_min: int = 15,
    wander_m: float = 15.0,
) -> None:
    t = start
    while t <= end:
        lng, lat = _jitter(rng, loc[0], loc[1], wander_m)
        pts.append(TrackPoint(ts=t, lng=lng, lat=lat, place=place))
        t += timedelta(minutes=step_min)


def _move(pts: list[TrackPoint], place: str, a: list[float], b: list[float], start: datetime, minutes: int) -> datetime:
    for i, (lng, lat) in enumerate(_interp(a, b, minutes // 5)):
        pts.append(TrackPoint(ts=start + timedelta(minutes=5 * (i + 1)), lng=lng, lat=lat, place=place))


def generate_track(elder_id: str, mode: str = "normal", now: datetime | None = None) -> list[TrackPoint]:
    now = now or datetime.now()
    rng = random.Random(f"{elder_id}-{mode}-{now.strftime('%Y%m%d%H%M')}")
    if elder_id not in PLACE_TABLE or len(PLACE_TABLE[elder_id]) < 3:
        raise KeyError("监护对象不存在或缺少地点表")
    places = PLACE_TABLE[elder_id]
    names = list(places.keys())
    home, market, park = places[names[0]], places[names[1]], places[names[2]]
    pts: list[TrackPoint] = []
    m = 0  # 分钟偏移，从过去往 now 推进

    if mode == "lost":
        dest_name, dest_loc = LOST_DESTINATION[elder_id]
        # 200 分钟前：在家
        _stay(pts, "家", home, now - timedelta(minutes=200), now - timedelta(minutes=170), rng, step_min=10)
        # 170~140 分钟前：去菜市场途中
        _move(pts, "前往菜市场途中", home, market, now - timedelta(minutes=170), 30)
        # 140~110 分钟前：菜市场买菜
        _stay(pts, next(n for n, v in places.items() if v == market), market, now - timedelta(minutes=140), now - timedelta(minutes=110), rng, step_min=10, wander_m=30)
        # 110~70 分钟前：离开市场后游走（认知障碍典型漂移轨迹，带拐弯）
        wander_pts = _interp(market, dest_loc, 8)
        t = now - timedelta(minutes=110)
        for i, (lng, lat) in enumerate(wander_pts):
            t += timedelta(minutes=5)
            jlng, jlat = _jitter(rng, lng, lat, 40)
            pts.append(TrackPoint(ts=t, lng=jlng, lat=jlat, place=dest_name if i >= 6 else "陌生街道"))
        # 70 分钟前到达陌生位置后一直静止
        _stay(pts, dest_name, dest_loc, now - timedelta(minutes=70), now, rng, step_min=10, wander_m=10)
    else:
        # 200 分钟前在家；140 分钟前到公园；60 分钟前回家
        _stay(pts, "家", home, now - timedelta(minutes=200), now - timedelta(minutes=150), rng, step_min=10)
        _move(pts, "前往公园途中", home, park, now - timedelta(minutes=150), 20)
        _stay(pts, names[2], park, now - timedelta(minutes=130), now - timedelta(minutes=70), rng, step_min=10, wander_m=40)
        _move(pts, "返回家中途中", park, home, now - timedelta(minutes=70), 20)
        _stay(pts, "家", home, now - timedelta(minutes=50), now, rng, step_min=10)

    pts.sort(key=lambda p: p.ts)
    return pts


def haversine_m(a: list[float], b: list[float]) -> float:
    lng1, lat1, lng2, lat2 = map(math.radians, [a[0], a[1], b[0], b[1]])
    dlat, dlng = lat2 - lat1, lng2 - lng1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlng / 2) ** 2
    return 2 * 6_371_000 * math.asin(math.sqrt(h))
