from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=BASE_DIR / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    deepseek_api_key: str = ""
    deepseek_base_url: str = "https://api.deepseek.com"
    deepseek_model: str = "deepseek-chat"

    amap_key: str = ""

    # 电子围栏默认半径（米）
    geofence_radius_m: float = 500.0
    # 静止异常判定阈值（分钟）
    stationary_threshold_min: int = 60

    # 实时定位网关（预留能力，默认关闭）：
    # 指向自建设备上报服务的 URL，服务需提供 GET /{elder_id}/latest 返回 {"lng","lat","ts"}
    # 接入实时定位必须同时满足：网关已配置 + 监护人在界面显式选择该数据源 + 授权网关校验通过
    location_gateway_url: str = ""


settings = Settings()


def llm_available() -> bool:
    """LLM 是否可用（Key 可通过设置面板运行时注入，故做成函数而非常量）。"""
    return bool(settings.deepseek_api_key)


def amap_available() -> bool:
    return bool(settings.amap_key)


def realtime_available() -> bool:
    return bool(settings.location_gateway_url)
