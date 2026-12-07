"""定位数据源抽象层（合规设计核心）。

系统不主动采集任何设备定位。位置数据一律来自以下三种来源之一，
由监护人（授权主体）在前端"数据来源"窗口显式选择：

1. simulated  —— 模拟轨迹（默认，演示用）：以当前时间为锚生成的虚拟轨迹；
2. manual     —— 手动指定：监护人从预设地点选择或填写最后已知位置；
3. realtime   —— 实时定位（预留接口，默认关闭）：
   仅当同时满足以下条件才可用：
     a) .env 或设置面板配置了自建定位网关 URL（LOCATION_GATEWAY_URL）；
     b) 监护人在界面显式选择"实时定位"；
     c) 请求通过授权网关（consent_gate）校验。
   适配器只定义了拉取协议（GET {gateway}/{elder_id}/latest → {"lng","lat","ts"}），
   不内置任何具体设备 SDK，接入何种设备由部署方自行实现网关。

新增数据源只需实现 LocationProvider 协议并注册到 PROVIDERS。
"""

from datetime import datetime
from typing import Protocol

import httpx

from app.config import settings, realtime_available
from app.schemas import TrackPoint
from app.services.track import generate_track

_http = httpx.Client(timeout=4.0, trust_env=False)

SIMULATED = "simulated"
MANUAL = "manual"
REALTIME = "realtime"
SOURCE_OPTIONS = [SIMULATED, MANUAL, REALTIME]


class LocationProvider(Protocol):
    """统一位置获取协议：返回时间升序的轨迹点列表（至少 1 点）。"""

    def get_track(self, elder_id: str, mode: str = "lost", manual_place: str | None = None) -> list[TrackPoint]: ...


class SimulatedProvider:
    """模拟轨迹数据源（演示默认）。不做任何真实采集，随机种子按分钟固定保证可复现。"""

    def get_track(self, elder_id: str, mode: str = "lost", manual_place: str | None = None) -> list[TrackPoint]:
        return generate_track(elder_id, mode if mode in ("normal", "lost") else "lost")


class RealtimeProvider:
    """实时定位适配器（预留骨架，默认关闭）。

    从自建定位网关拉取设备最新上报点；为维持"轨迹"形态，
    会在内存中按 elder_id 缓存最近的上报点（最多 200 条）。
    网关未配置或拉取失败时抛 RuntimeError，由调用方给出明确提示。
    """

    _buffer: dict[str, list[TrackPoint]] = {}
    _max_buffer = 200

    def get_track(self, elder_id: str, mode: str = "lost", manual_place: str | None = None) -> list[TrackPoint]:
        if not realtime_available():
            raise RuntimeError(
                "实时定位网关未配置（LOCATION_GATEWAY_URL 为空）。"
                "演示请使用「模拟轨迹」或「手动指定位置」，不影响任何功能体验。"
            )
        try:
            resp = _http.get(f"{settings.location_gateway_url.rstrip('/')}/{elder_id}/latest")
            resp.raise_for_status()
            data = resp.json()
            point = TrackPoint(
                ts=datetime.fromtimestamp(data.get("ts", datetime.now().timestamp())),
                lng=float(data["lng"]),
                lat=float(data["lat"]),
                place=str(data.get("place", "实时上报位置")),
                source="实时定位网关",
            )
        except Exception as e:
            raise RuntimeError(f"实时定位网关拉取失败：{e}") from e

        buf = self._buffer.setdefault(elder_id, [])
        if not buf or (point.ts - buf[-1].ts).total_seconds() > 5:
            buf.append(point)
            if len(buf) > self._max_buffer:
                buf.pop(0)
        return list(buf)


def get_provider(source: str) -> LocationProvider:
    if source == REALTIME:
        return RealtimeProvider()
    return SimulatedProvider()


def describe_source(source: str, manual_place: str | None) -> str:
    """面向界面与审计日志的位置来源说明文案。"""
    if source == REALTIME:
        return "实时定位接口（预留，需网关配置与显式选择）" if realtime_available() else "实时定位接口（未配置，已回退模拟轨迹）"
    if source == MANUAL and manual_place:
        return f"监护人手动指定位置：{manual_place}"
    return "模拟轨迹（演示数据，非真实采集）"
