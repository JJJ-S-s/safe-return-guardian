"""高德开放平台工具封装：逆地理编码、周边应急资源检索。

无 Key 或网络异常时自动降级为内置模拟数据，保证演示不依赖外部服务。
高德要求 GCJ-02 坐标，模拟数据为 WGS-84，调用前做转换。
"""

import math
import random
import zlib

import httpx

from app.config import settings
from app.schemas import EmergencyResource
from app.services.mock_data import LANDMARK_TABLE, MOCK_POI_TABLE
from app.services.track import haversine_m

_http = httpx.Client(timeout=4.0, trust_env=False)

_SEARCH_KEYWORDS = {
    "派出所": "派出所",
    "医院": "医院",
    "救助站": "救助站",
}


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * abs(x)
    if x > 0.0:
        ret += (20.0 * math.sin(6.0 * x * math.pi) - 20.0) * 2.0 / 3.0
        ret += (20.0 * math.sin(2.0 * x * math.pi) + 40.0) * 2.0 / 3.0
        ret += (160.0 * math.sin(x / 12.0 * math.pi) + 320.0) * 2.0 / 3.0
    return ret


def _transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * abs(x)
    if x > 0.0:
        ret += (20.0 * math.sin(6.0 * x * math.pi) - 20.0) * 2.0 / 3.0
        ret += (20.0 * math.sin(2.0 * x * math.pi) + 40.0) * 2.0 / 3.0
        ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lng: float, lat: float) -> list[float]:
    a, ee = 6378245.0, 0.00669342162296594323
    dlat = _transform_lat(lng - 105.0, lat - 35.0)
    dlng = _transform_lng(lng - 105.0, lat - 35.0)
    radlat = lat / 180.0 * math.pi
    magic = 1 - ee * math.sin(radlat) ** 2
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((a * (1 - ee)) / (magic * sqrtmagic) * math.pi)
    dlng = (dlng * 180.0) / (a / sqrtmagic * math.cos(radlat) * math.pi)
    return [lng + dlng, lat + dlat]


def reverse_geocode(lng: float, lat: float) -> tuple[str, bool]:
    """返回 (位置描述, 是否真实调用了高德API)。"""
    if settings.amap_key:
        try:
            gcj = wgs84_to_gcj02(lng, lat)
            resp = _http.get(
                "https://restapi.amap.com/v3/geocode/regeo",
                params={"key": settings.amap_key, "location": f"{gcj[0]:.6f},{gcj[1]:.6f}"},
            )
            data = resp.json()
            if data.get("status") == "1" and data.get("regeocode", {}).get("formatted_address"):
                return data["regeocode"]["formatted_address"], True
        except Exception:
            pass
    return _nearest_landmark(lng, lat), False


def _nearest_landmark(lng: float, lat: float) -> str:
    best, dist = None, float("inf")
    for name, loc in LANDMARK_TABLE:
        d = haversine_m([lng, lat], loc)
        if d < dist:
            best, dist = name, d
    # 内置地标仅覆盖演示城区：登记人员可能在其他城市，此时给出坐标描述而非误导性地标名
    if dist > 50000:
        return f"陌生区域（坐标 {lat:.4f}, {lng:.4f}）"
    return best if "附近" in best else f"{best}附近" if dist > 200 else best


def search_nearby(lng: float, lat: float, category: str, radius_m: float = 3000, limit: int = 4) -> tuple[list[EmergencyResource], bool]:
    """按类别（派出所/医院/救助站）检索周边应急资源，返回 (结果, 是否真实调用了API)。"""
    keyword = _SEARCH_KEYWORDS.get(category, category)
    if settings.amap_key:
        try:
            gcj = wgs84_to_gcj02(lng, lat)
            resp = _http.get(
                "https://restapi.amap.com/v3/place/around",
                params={
                    "key": settings.amap_key,
                    "location": f"{gcj[0]:.6f},{gcj[1]:.6f}",
                    "keywords": keyword,
                    "radius": int(radius_m),
                    "offset": limit,
                    "page": 1,
                },
            )
            data = resp.json()
            resources: list[EmergencyResource] = []
            if data.get("status") == "1":
                for poi in data.get("pois", []):
                    try:
                        plng, plat = map(float, poi.get("location", "0,0").split(","))
                    except ValueError:
                        continue
                    tel = str(poi.get("tel") or poi.get("telList") or "010-114（查询台）")
                    resources.append(
                        EmergencyResource(
                            name=poi.get("name", "未知"),
                            category=category,
                            address=(poi.get("address") or "地址待补充")[:40],
                            phone=tel[:20],
                            distance_m=float(poi.get("distance") or haversine_m([lng, lat], [plng, plat])),
                            location=[plng, plat],
                            note="数据来源：高德开放平台",
                        )
                    )
                if resources:
                    return resources, True
        except Exception:
            pass
    return _mock_nearby(lng, lat, category, radius_m, limit), False


def _mock_nearby(lng: float, lat: float, category: str, radius_m: float, limit: int) -> list[EmergencyResource]:
    matched = []
    for r in MOCK_POI_TABLE:
        if r.category == category:
            d = haversine_m([lng, lat], r.location)
            if d <= radius_m:
                matched.append(r.model_copy(update={"distance_m": round(d), "note": "演示模拟数据（未配置高德Key或网络不可用）"}))
    matched.sort(key=lambda r: r.distance_m)
    # 内置点位仅覆盖演示城区：登记人员住址在其他城市时按最后已知位置生成模拟点位，
    # 保证降级模式下三类应急资源始终可见（明确标注为模拟数据）。
    return matched[:limit] if matched else _synthetic_nearby(lng, lat, category, radius_m, limit)


def _synthetic_nearby(lng: float, lat: float, category: str, radius_m: float, limit: int) -> list[EmergencyResource]:
    seed = zlib.crc32(f"{lng:.3f},{lat:.3f},{category}".encode())
    phone = {"派出所": "110", "医院": "120"}.get(category, "12345")
    max_dist = max(600.0, min(radius_m - 200, 2800.0))
    rnd = random.Random(seed)
    out = []
    for i in range(limit):
        dist = 300 + rnd.random() * (max_dist - 300)
        ang = rnd.random() * 2 * math.pi
        d_lat = dist * math.cos(ang) / 111320
        d_lng = dist * math.sin(ang) / (111320 * math.cos(math.radians(lat)))
        out.append(
            EmergencyResource(
                name=f"就近{category}（模拟点位 {i + 1}）",
                category=category,
                address=f"距最后已知位置约 {round(dist)} 米",
                phone=phone,
                distance_m=round(dist),
                location=[round(lng + d_lng, 6), round(lat + d_lat, 6)],
                note="演示模拟数据（该区域无内置点位且未配置高德Key）",
            )
        )
    out.sort(key=lambda r: r.distance_m)
    return out


def search_direction(lng1: float, lat1: float, lng2: float, lat2: float, mode: str = "walking") -> dict | None:
    """高德路径规划（步行/驾车）。输入输出均为 WGS-84，内部转换 GCJ-02。
    无 Key 或失败时返回 None，由调用方降级为直线示意。"""
    if not settings.amap_key or mode not in ("walking", "driving"):
        return None
    o = wgs84_to_gcj02(lng1, lat1)
    d = wgs84_to_gcj02(lng2, lat2)
    try:
        resp = _http.get(
            f"https://restapi.amap.com/v3/direction/{mode}",
            params={
                "key": settings.amap_key,
                "origin": f"{o[0]:.6f},{o[1]:.6f}",
                "destination": f"{d[0]:.6f},{d[1]:.6f}",
                "extensions": "base",
                "output": "json",
            },
        )
        data = resp.json()
        paths = (data.get("route") or {}).get("paths") or []
        if data.get("status") != "1" or not paths:
            return None
        path0 = paths[0]
        distance_m = float(path0.get("distance") or 0)
        duration_s = float(path0["duration"]) if path0.get("duration") else distance_m / (1.0 if mode == "walking" else 8.0)
        pts: list[list[float]] = []
        steps = path0.get("steps") or []
        if steps and isinstance(steps[0], dict):
            for s in steps:
                for pair in str(s.get("polyline", "")).split(";"):
                    xy = pair.split(",")
                    if len(xy) == 2:
                        pts.append([float(xy[0]), float(xy[1])])
        return {"path": pts or [list(o), list(d)], "distance_m": distance_m, "duration_s": duration_s,
                "mode": mode, "source": "amap", "coord_source": "gcj02"}
    except Exception:
        return None
