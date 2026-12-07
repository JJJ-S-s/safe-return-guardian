"""归途守护 REST API。

会话记忆：
    graph 编译时挂载 InMemorySaver checkpointer；thread_id = f"{guardian_id}:{elder_id}"，
    不同监护人（同一老人）之间的对话状态完全隔离；GET /api/agent/history 可回放历史。

位置数据来源：
    simulated 模拟轨迹（默认）/ manual 监护人手动指定 / realtime 实时定位网关（预留，默认关闭）。

运行时设置：
    POST /api/settings 可在不重启服务的情况下注入 DeepSeek / 高德 Key（内存态，演示用）。
"""

import math
from datetime import datetime

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel

from app.agent.graph import graph
from app.agent.llm import get_llm
from app.config import amap_available, llm_available, realtime_available, settings
from app.schemas import NoticeMaterial
from app.services import consent as consent_svc
from app.services.mock_data import LOST_DESTINATION, PLACE_TABLE
from app.services.persons import PersonInput, find_elder, list_elders, register_person
from app.services.risk_rules import run_rules
from app.services.track import generate_track
from app.tools.amap import reverse_geocode, search_direction, search_nearby
from app.tools.location_source import SOURCE_OPTIONS, describe_source

router = APIRouter()


class AgentRequest(BaseModel):
    elder_id: str
    message: str
    guardian_id: str = "guardian-a"          # 监护人标识，决定 thread_id（会话隔离）
    track_mode: str = "lost"                 # 模拟轨迹场景：normal / lost
    location_source: str = "simulated"       # 位置来源：simulated / manual / realtime
    manual_place: str = ""                   # 手动指定的最后已知位置


class ConsentRequest(BaseModel):
    granted: bool


class SettingsRequest(BaseModel):
    deepseek_api_key: str | None = None
    amap_key: str | None = None
    location_gateway_url: str | None = None


class NoticeEditRequest(BaseModel):
    guardian_id: str = "guardian-a"
    elder_id: str
    body: str


def _thread_config(guardian_id: str, elder_id: str) -> dict:
    """监护人 × 老人 = 独立会话线程（thread_id 隔离）。"""
    return {"configurable": {"thread_id": f"{guardian_id}:{elder_id}"}}


def _build_sections(values: dict) -> dict:
    """把会话内的最新状态整理为结构化三块：【风险研判结果】【附近应急资源】【寻人文稿】。"""
    rr = values.get("rule_result")
    resources = values.get("resources")
    notice = values.get("notice")
    place = values.get("latest_place") or ""
    return {
        "risk": (
            {
                "level": rr["level"],
                "signals": rr["signals"],
                "distance_from_home_m": rr.get("distance_from_home_m", 0),
                "stationary_min": rr.get("stationary_min", 0),
                "latest_place": place,
            }
            if rr
            else None
        ),
        "resources": {"latest_place": place, "items": resources} if resources else None,
        "notice": notice,
    }


def _serialize_messages(values: dict) -> list[dict]:
    return [
        {
            "role": "human" if getattr(m, "type", "") == "human" else "ai",
            "content": str(getattr(m, "content", "")),
        }
        for m in (values.get("messages") or [])
    ]


# ---------- 状态与设置 ----------


@router.get("/status")
def status():
    return {
        "llm_available": llm_available(),
        "amap_available": amap_available(),
        "realtime_available": realtime_available(),
        "llm_model": "DeepSeek" if llm_available() else "降级规则模式",
        "map_source": "高德开放平台" if amap_available() else "内置演示数据",
        "location_source_options": SOURCE_OPTIONS,
    }


@router.get("/settings")
def get_settings():
    """查看运行时配置状态（脱敏，仅返回是否已配置）。"""
    return {
        "deepseek_configured": bool(settings.deepseek_api_key),
        "amap_configured": bool(settings.amap_key),
        "realtime_configured": bool(settings.location_gateway_url),
    }


@router.post("/settings")
def update_settings(req: SettingsRequest):
    """运行时注入 Key（内存态，演示用；生产环境请走环境变量或密钥管理服务）。

    LLM 客户端按 Key 缓存，注入新 Key 后必须重建。
    """
    if req.deepseek_api_key is not None:
        settings.deepseek_api_key = req.deepseek_api_key.strip()
    if req.amap_key is not None:
        settings.amap_key = req.amap_key.strip()
    if req.location_gateway_url is not None:
        settings.location_gateway_url = req.location_gateway_url.strip()
    get_llm.cache_clear()
    return get_settings()


# ---------- 监护对象（内置演示档案 + 登记档案）与轨迹 ----------


@router.get("/elders")
def api_list_elders(request: Request = None):
    receipt = request.headers.get("x-consent-receipt") if request else ""
    result = []
    for elder in list_elders():
        # 凭据验签通过即同步本进程授权状态（验签对 id 不匹配的凭据快速失败）
        consent_svc.consent_ok(elder, receipt)
        try:
            assessment = run_rules(elder, generate_track(elder.id, "lost"))
            level, signals = assessment.level.value, [s.rule for s in assessment.signals]
        except Exception:
            level, signals = "未知", []
        result.append(
            {
                "id": elder.id,
                "name": elder.name,
                "age": elder.age,
                "gender": elder.gender,
                "diagnosis": elder.diagnosis,
                "person_type": elder.person_type,
                "custom": elder.custom,
                "risk_level": level,
                "risk_signals": signals,
                "consent_ok": consent_svc.consent_granted(elder),
                "consent_revoked": elder.consent.revoked,
            }
        )
    return result


@router.get("/elders/{elder_id}")
def get_elder_detail(elder_id: str, request: Request = None):
    elder = find_elder(elder_id)
    if not elder:
        raise HTTPException(404, "监护对象不存在")
    # 「授权与合规」页读取详情前先凭据验签同步，保证页面显示与实际放行状态一致
    consent_svc.consent_ok(elder, request.headers.get("x-consent-receipt") if request else "")
    return elder.model_dump()


@router.get("/elders/{elder_id}/places")
def elder_places(elder_id: str):
    """预设地点表（手动指定位置的选择窗口数据源）。"""
    if not find_elder(elder_id):
        raise HTTPException(404, "监护对象不存在")
    places = [ {"name": n, "location": loc} for n, loc in PLACE_TABLE.get(elder_id, {}).items() if n != "家" ]
    dest = LOST_DESTINATION.get(elder_id)
    if dest:
        places.append({"name": dest[0], "location": dest[1]})
    return {"places": places}


@router.get("/elders/{elder_id}/track")
def get_track(elder_id: str, mode: str = "lost", request: Request = None):
    elder = find_elder(elder_id)
    if not elder:
        raise HTTPException(404, "监护对象不存在")
    if mode not in ("normal", "lost"):
        raise HTTPException(400, "mode 仅支持 normal/lost")
    if not consent_svc.consent_ok(elder, request.headers.get("x-consent-receipt") if request else ""):
        raise HTTPException(403, consent_svc.consent_block_reason(elder))
    track = generate_track(elder_id, mode)
    latest = track[-1]
    place_desc, _ = reverse_geocode(latest.lng, latest.lat)
    assessment = run_rules(elder, track)
    return {
        "points": [p.model_dump() for p in track],
        "latest": latest.model_dump(),
        "latest_place_desc": place_desc,
        "risk_level": assessment.level.value,
        "distance_from_home_m": assessment.distance_from_home_m,
        "stationary_min": assessment.stationary_min,
        "signals": [s.model_dump() for s in assessment.signals],
        "source_desc": describe_source("simulated", None),
    }


@router.get("/elders/{elder_id}/resources")
def get_resources(elder_id: str, mode: str = "lost", manual_place: str = "", request: Request = None):
    """应急资源检索。manual_place 优先（监护人手动指定的最后已知位置）。"""
    elder = find_elder(elder_id)
    if not elder:
        raise HTTPException(404, "监护对象不存在")
    if not consent_svc.consent_ok(elder, request.headers.get("x-consent-receipt") if request else ""):
        raise HTTPException(403, consent_svc.consent_block_reason(elder))

    track = generate_track(elder_id, mode if mode in ("normal", "lost") else "lost")
    latest = track[-1]
    if manual_place and manual_place in PLACE_TABLE.get(elder_id, {}):
        center, place_desc = PLACE_TABLE[elder_id][manual_place], manual_place
        source_desc = describe_source("manual", manual_place)
    elif manual_place and LOST_DESTINATION.get(elder_id) and manual_place == LOST_DESTINATION[elder_id][0]:
        center, place_desc = LOST_DESTINATION[elder_id][1], manual_place
        source_desc = describe_source("manual", manual_place)
    else:
        center, place_desc = [latest.lng, latest.lat], reverse_geocode(latest.lng, latest.lat)[0]
        source_desc = describe_source("simulated", None)

    all_resources, any_api = [], False
    for cat in ("派出所", "医院", "救助站"):
        items, used_api = search_nearby(center[0], center[1], cat, radius_m=3000, limit=3)
        all_resources.extend(items)
        any_api = any_api or used_api
    all_resources.sort(key=lambda r: r.distance_m)
    consent_svc.log_action(
        elder_id, "应急资源检索", "监护人",
        f"来源={source_desc}｜基于位置 {place_desc} 检索周边资源 {len(all_resources)} 条｜数据源={'高德API' if any_api else '内置模拟'}",
        consent_ok=True,
    )
    return {
        "latest_place_desc": place_desc,
        "last_seen_at": latest.ts,
        "center": center,
        "center_name": place_desc,
        "resources": [r.model_dump() for r in all_resources],
        "data_source": "amap" if any_api else "mock",
        "source_desc": source_desc,
    }


# ---------- 人员信息登记（老人 / 儿童，登记不等于授权） ----------


@router.post("/persons")
def api_register_person(data: PersonInput):
    try:
        return register_person(data).model_dump()
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------- 路线规划：高德路径优先，未配置 Key 时直线示意 ----------


@router.get("/route")
def api_route(
    from_coord: str = Query(alias="from"),
    to_coord: str = Query(alias="to"),
    mode: str = "walking",
):
    def parse(s: str) -> list[float]:
        parts = [x for x in s.split(",") if x.strip() != ""]
        vals = [float(x) for x in parts]
        if len(vals) != 2 or not all(math.isfinite(x) for x in vals):
            raise ValueError
        return vals

    try:
        origin, dest = parse(from_coord), parse(to_coord)
    except ValueError:
        raise HTTPException(400, "from_coord/to_coord 须为 lng,lat 格式")
    if mode not in ("walking", "driving"):
        mode = "walking"
    real = search_direction(origin[0], origin[1], dest[0], dest[1], mode)
    if real:
        return real
    # 直线示意降级（未配置高德 Key 或服务不可用）
    lat1, lat2 = math.radians(origin[1]), math.radians(dest[1])
    dlat, dlng = lat2 - lat1, math.radians(dest[0] - origin[0])
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlng / 2) ** 2
    dist = 2 * 6371000 * math.asin(math.sqrt(h))
    return {
        "path": [origin, dest],
        "distance_m": round(dist),
        "duration_s": round(dist / (8.0 if mode == "driving" else 1.1)),
        "mode": mode,
        "source": "straight-line",
        "coord_source": "wgs84",
    }


# ---------- 智能体 ----------


@router.post("/agent")
def run_agent(req: AgentRequest, request: Request = None):
    """运行智能体：带 thread_id 会话记忆，返回结构化三块（sections）+ 对话文本。"""
    elder = find_elder(req.elder_id)
    if not elder:
        raise HTTPException(404, "监护对象不存在")
    if req.location_source not in SOURCE_OPTIONS:
        raise HTTPException(400, f"location_source 仅支持 {SOURCE_OPTIONS}")
    # 授权凭据验签（跨进程一致）：通过则同步本进程内存授权状态，图内 consent_gate 即可放行
    consent_svc.consent_ok(elder, request.headers.get("x-consent-receipt") if request else "")
    state = graph.invoke(
        {
            "elder_id": req.elder_id,
            "user_message": req.message,
            "track_mode": req.track_mode if req.track_mode in ("normal", "lost") else "lost",
            "location_source": req.location_source,
            "manual_place": req.manual_place,
        },
        _thread_config(req.guardian_id, req.elder_id),
    )
    return {
        "intent": state.get("intent"),
        "consent_ok": state.get("consent_ok"),
        "reply": state.get("reply"),
        "sections": _build_sections(state),
        "llm_available": llm_available(),
    }


@router.get("/agent/history")
def agent_history(guardian_id: str, elder_id: str):
    """回放某监护人 × 老人线程的对话历史与三块状态（页面刷新/切换监护人时恢复）。"""
    if not find_elder(elder_id):
        raise HTTPException(404, "监护对象不存在")
    snap = graph.get_state(_thread_config(guardian_id, elder_id))
    values = snap.values or {}
    if not values:
        return {"exists": False, "messages": [], "sections": None}
    return {"exists": True, "messages": _serialize_messages(values), "sections": _build_sections(values)}


# ---------- 寻人材料人工修正（反幻觉补救通道） ----------


@router.post("/notice-edit")
def notice_edit(req: NoticeEditRequest):
    if not find_elder(req.elder_id):
        raise HTTPException(404, "监护对象不存在")
    text = req.body.strip()
    if not text:
        raise HTTPException(422, "修正内容不能为空")
    config = _thread_config(req.guardian_id, req.elder_id)
    snap = graph.get_state(config)
    notice = (snap.values or {}).get("notice")
    if not notice:
        raise HTTPException(404, "该会话暂无寻人材料，请先在「寻人材料」页生成")
    notice["body"] = text[:8000]
    notice["edited"] = True
    notice["edited_at"] = datetime.now()
    graph.update_state(config, {"notice": notice})
    consent_svc.log_action(
        req.elder_id, "寻人材料人工修正", "监护人",
        "监护人对 AI 生成的寻人材料进行人工修订（反幻觉补救），以修订后版本为准",
        consent_ok=True,
    )
    return {"notice": notice}


# ---------- 授权与审计 ----------


@router.post("/elders/{elder_id}/consent")
def update_consent(elder_id: str, req: ConsentRequest):
    elder = find_elder(elder_id)
    if not elder:
        raise HTTPException(404, "监护对象不存在")
    elder = consent_svc.set_consent(elder, req.granted)
    return {
        "consent": elder.consent.model_dump(),
        "consent_ok": consent_svc.consent_granted(elder),
        "receipt": consent_svc.sign_receipt(elder_id) if req.granted else None,
    }


@router.get("/audit")
def audit_logs(elder_id: str | None = None):
    return [x.model_dump() for x in consent_svc.list_logs(elder_id)]
