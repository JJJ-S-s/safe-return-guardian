"""LangGraph 节点实现。

每个节点都是图中的一个处理步骤：
- consent_gate       授权网关：双重知情授权校验，未授权即拦截（伦理闸门）
- supervisor         意图路由：LLM 分类 + 关键词兜底
- risk_analyst       位置安全研判：规则引擎信号 + LLM 综合分析
- resource_retriever 应急资源检索：高德/内置数据 + 行动建议
- notice_generator   寻人材料生成：规范寻人启事 + 隐私脱敏
- chat_assistant     监护人咨询：带多轮记忆的对话
- respond            收尾：整理回复并写入 messages（checkpoint 记忆）

节点返回 dict 更新状态，或 Command(goto=...) 控制流转。
"""

from datetime import datetime

from langchain_core.messages import AIMessage, HumanMessage
from langgraph.types import Command

from app.agent.llm import invoke_llm, llm_available
from app.schemas import ElderProfile, NoticeMaterial
from app.services import consent as consent_svc
from app.services.mock_data import LOST_DESTINATION, PLACE_TABLE
from app.services.persons import find_elder as get_elder
from app.services.risk_rules import run_rules
from app.services.track import generate_track
from app.tools.amap import reverse_geocode, search_nearby
from app.tools.location_source import (
    MANUAL,
    REALTIME,
    SIMULATED,
    describe_source,
    get_provider,
)

_INTENTS = {"risk", "resource", "notice", "chat"}

# LLM 不可用（未配置 Key 或调用失败）时的关键词路由兜底
_KEYWORDS = {
    "risk": ("风险", "研判", "安全", "位置", "走失", "异常", "状态", "情况"),
    "resource": ("附近", "派出所", "医院", "救助", "报警", "求助", "资源", "联系"),
    "notice": ("寻人", "启事", "材料", "海报", "发布"),
}

_RISK_SYSTEM = """你是"归途守护"系统的位置安全研判专家，面向认知障碍老人的监护人。
你收到的是规则引擎输出的客观信号与老人轨迹摘要。请综合输出：
【风险等级】复述最高风险等级（无风险/低风险/中风险/高风险）
【研判说明】用通俗语言解释为什么，引用关键数字（离家距离、静止时长等）
【建议措施】给出 3-5 条具体、可执行的行动建议，按优先级排序（例如先联系、再报警的条件）
语气专业、克制，明确说明系统仅为辅助研判，最终判断需结合监护人实地确认。"""

_RESOURCE_SYSTEM = """你是"归途守护"系统的应急资源协调助手。
根据老人当前位置与检索到的周边应急资源（派出所、医院、救助站），输出：
【行动建议】按"先家属联系、后报警、同步查医院"的顺序给出具体步骤
【联系清单】用 markdown 表格列出资源名称/类别/距离/电话
提示：报警时说明老人情况（认知障碍）、最后出现时间地点、体貌特征。"""

_NOTICE_SYSTEM = """你是"归途守护"系统的寻人材料撰写助手。根据老人档案与最后已知位置生成规范的寻人启事。
要求：
1. 标题格式：《寻人启事：{姓名}》
2. 正文包含：老人基本信息（姓名/年龄/性别/患病情况）、走失时间与最后出现地点（写街道级别，不写详细门牌）、体貌特征与随身物品、联系方式（紧急联系人及电话）、恳请注意事项
3. 隐私保护：隐去详细门牌号与详细病史用药，不写家庭经济信息
4. 结尾附一行说明：本启事由"归途守护"辅助生成，发布前请监护人核实内容
直接输出标题与正文，不要输出其他解释。"""


# ---------- 通用辅助 ----------


def _fmt_timeline(track, n=8) -> str:
    """轨迹最近 n 个点格式化为时间线文本，供 LLM 阅读与提示展示。"""
    pts = track[-n:]
    return "\n".join(f"- {p.ts.strftime('%H:%M')} {p.place}（{p.lng:.4f}, {p.lat:.4f}）" for p in pts)


def _recent_history(state: dict, n: int = 6) -> str:
    """读取 checkpoint 记忆中的最近对话（messages channel），供多轮上下文推理。"""
    msgs = state.get("messages") or []
    lines = []
    for m in msgs[-n:]:
        role = "监护人" if getattr(m, "type", "") == "human" else "助手"
        lines.append(f"{role}：{getattr(m, 'content', '')}")
    return "\n".join(lines) or "（无历史对话）"


def _resolve_manual_place(elder_id: str, manual_place: str):
    """手动位置解析：优先从预设活动地点/走失终点表反查坐标；纯文本地名返回 (地名, None)。"""
    if not manual_place:
        return None, None
    places = dict(PLACE_TABLE.get(elder_id, {}))
    if elder_id in LOST_DESTINATION:
        name, loc = LOST_DESTINATION[elder_id]
        places[name] = loc
    if manual_place in places:
        return manual_place, places[manual_place]
    return manual_place, None


def _latest_context(elder_id: str, manual_place: str, track):
    """统一取"最后已知位置"：监护人手动指定优先，否则用轨迹最新点 + 逆地理编码。

    返回 (坐标[lng,lat], 位置描述文本, 最后已知时间)。
    """
    name, loc = _resolve_manual_place(elder_id, manual_place)
    latest = track[-1]
    if loc:
        return loc, name, latest.ts
    place_desc, _ = reverse_geocode(latest.lng, latest.lat)
    return [latest.lng, latest.lat], place_desc, latest.ts


def _get_track(state: dict, elder: ElderProfile):
    """按监护人选择的位置数据来源取轨迹。

    - simulated：模拟轨迹（默认，演示）
    - realtime：实时定位网关（预留）；未配置或失败时回退模拟轨迹并给出提示
    返回 (轨迹, 来源说明文本)。
    """
    source = state.get("location_source") or SIMULATED
    if source == REALTIME:
        try:
            track = get_provider(REALTIME).get_track(elder.id)
            return track, describe_source(REALTIME, None)
        except RuntimeError as e:
            return generate_track(elder.id, state.get("track_mode", "lost")), f"{e}（已回退模拟轨迹）"
    mode = state.get("track_mode") if state.get("track_mode") in ("normal", "lost") else "lost"
    return generate_track(elder.id, mode), describe_source(SIMULATED, None)


# ---------- 节点 ----------


def consent_gate(state: dict):
    """伦理闸门：监护人+老人本人双重授权缺一即拒绝处理位置数据。"""
    elder = get_elder(state["elder_id"])
    ok = consent_svc.consent_granted(elder)
    consent_svc.log_action(
        elder.id, "会话进入", "监护人", f"授权校验：{'通过' if ok else '拒绝'}，请求：{state['user_message'][:50]}", consent_ok=ok,
    )
    if ok:
        return Command(goto="supervisor", update={"consent_ok": True})
    return Command(
        goto="respond",
        update={
            "consent_ok": False,
            "intent": "blocked",
            "reply": (
                "⛔ **无法处理该请求**\n\n"
                f"{consent_svc.consent_block_reason(elder)}\n\n"
                "根据《个人信息保护法》与系统伦理准则，位置数据属于敏感个人信息："
                "仅在取得**监护人知情授权**与**老人本人知情授权**且未撤回的前提下，"
                "系统才会进行位置研判、资源检索与材料生成。\n\n"
                "您可以在「授权与合规」页面完成签署或查看授权范围。"
            ),
        },
    )


def supervisor(state: dict):
    """意图路由：LLM 优先（带多轮记忆），失败时关键词兜底。"""
    msg = state["user_message"]
    history = _recent_history(state)
    intent = None
    if llm_available():
        out = invoke_llm(
            "你是意图路由器。结合对话历史，从以下意图中选择唯一一个输出（只输出单词）："
            "risk=位置安全研判/老人在哪/是否走失；resource=查找附近派出所/医院/救助站等应急资源；"
            "notice=生成寻人启事/寻人材料；chat=其他咨询。不要输出任何其他内容。",
            f"对话历史：\n{history}\n\n本轮请求：{msg}",
        )
        if out and not out.startswith("（LLM"):
            candidate = out.strip().lower().split()[0].strip("。.,， ")
            intent = candidate if candidate in _INTENTS else None
    if intent is None:
        for key, words in _KEYWORDS.items():
            if any(w in msg for w in words):
                intent = key
                break
        intent = intent or "chat"
    return Command(
        goto={"risk": "risk_analyst", "resource": "resource_retriever", "notice": "notice_generator", "chat": "chat_assistant"}[intent],
        update={"intent": intent},
    )


def risk_analyst(state: dict):
    """位置安全研判：规则引擎先行（可解释信号），LLM 在客观信号之上综合分析。"""
    elder = get_elder(state["elder_id"])
    track, source_desc = _get_track(state, elder)

    # 手动指定位置：将轨迹末点替换为监护人报告的位置（相当于"老人此刻在此"，静止时长归零）
    manual_name, manual_loc = _resolve_manual_place(elder.id, state.get("manual_place"))
    if manual_loc:
        latest_pt = track[-1]
        track = track[:-1] + [
            type(latest_pt)(ts=datetime.now(), lng=manual_loc[0], lat=manual_loc[1], place=manual_name, source="手动输入"),
        ]

    rule_result = run_rules(elder, track)
    latest = track[-1]
    place_desc = manual_name or reverse_geocode(latest.lng, latest.lat)[0]

    rule_text = "\n".join(f"- [{s.level.value}] {s.rule}：{s.detail}" for s in rule_result.signals) or "- 各项规则检查均未触发异常"
    analysis = None
    if llm_available():
        user_prompt = (
            f"## 老人档案\n{_profile_brief(elder)}\n\n"
            f"## 规则引擎信号（当前时间 {datetime.now().strftime('%H:%M')}，位置来源：{source_desc}）\n"
            f"综合风险等级：{rule_result.level.value}\n{rule_text}\n\n"
            f"## 最新位置\n{place_desc}（距家 {rule_result.distance_from_home_m} 米，"
            f"已持续静止约 {rule_result.stationary_min} 分钟）\n\n"
            f"## 最近轨迹时间线\n{_fmt_timeline(track)}\n\n请输出研判。"
        )
        analysis = invoke_llm(_RISK_SYSTEM, user_prompt)

    consent_svc.log_action(
        elder.id, "位置安全研判", "监护人",
        f"来源={source_desc}｜风险等级 {rule_result.level.value}｜最新位置 {place_desc}｜LLM={'是' if analysis else '降级规则输出'}",
        consent_ok=True,
    )

    level_emoji = {"无风险": "🟢", "低风险": "🟡", "中风险": "🟠", "高风险": "🔴"}[rule_result.level.value]
    if analysis and not analysis.startswith("（LLM"):
        summary = analysis
    else:
        summary = (
            f"{level_emoji} **综合风险等级：{rule_result.level.value}**\n\n"
            f"{rule_text}\n\n"
            f"**最新位置**：{place_desc}（距家 {rule_result.distance_from_home_m/1000:.1f} 公里，已静止约 {rule_result.stationary_min} 分钟）\n\n"
            "**建议**：若多项高风险信号同时触发，请立即联系老人；联系不上时按「先家属后报警」顺序行动，"
            "并使用「应急资源」与「寻人材料」功能。"
        )
    if "已回退模拟轨迹" in source_desc:
        summary = f"⚠️ {source_desc}\n\n{summary}"

    return {
        "rule_result": rule_result.model_dump(mode="json"),
        "latest_place": place_desc,
        "llm_analysis": analysis or "",
        "reply": summary,
    }


def resource_retriever(state: dict):
    """应急资源检索：以最后已知位置为圆心检索 3km 内派出所/医院/救助站。"""
    elder = get_elder(state["elder_id"])
    track, source_desc = _get_track(state, elder)
    center, place_desc, last_seen = _latest_context(elder.id, state.get("manual_place"), track)

    all_resources, any_api = [], False
    for cat in ("派出所", "医院", "救助站"):
        items, used_api = search_nearby(center[0], center[1], cat, radius_m=3000, limit=3)
        all_resources.extend(items)
        any_api = any_api or used_api
    all_resources.sort(key=lambda r: r.distance_m)

    manual_name, manual_loc = _resolve_manual_place(elder.id, state.get("manual_place"))
    loc_desc = describe_source(MANUAL, state.get("manual_place")) if manual_loc else source_desc
    consent_svc.log_action(
        elder.id, "应急资源检索", "监护人",
        f"位置来源={loc_desc}｜基于位置 {place_desc} 检索周边资源 {len(all_resources)} 条｜数据源={'高德API' if any_api else '内置模拟'}",
        consent_ok=True,
    )

    advice = None
    if llm_available():
        res_text = "\n".join(f"- {r.category}｜{r.name}｜{r.distance_m:.0f}米｜{r.phone}｜{r.address}" for r in all_resources)
        advice = invoke_llm(
            _RESOURCE_SYSTEM,
            f"老人：{_profile_brief(elder)}\n当前位置：{place_desc}（最后已知时间 {last_seen.strftime('%H:%M')}）\n\n周边应急资源：\n{res_text}",
        )

    table_lines = ["| 类别 | 名称 | 距离 | 电话 | 地址 |", "| --- | --- | --- | --- | --- |"]
    for r in all_resources:
        table_lines.append(f"| {r.category} | {r.name} | {r.distance_m/1000:.1f}km | {r.phone} | {r.address} |")

    head = f"已基于老人最后已知位置 **{place_desc}** 检索 3 公里内应急资源（位置来源：{loc_desc}；数据源：{'高德开放平台' if any_api else '内置演示数据'}）：\n\n" + "\n".join(table_lines)
    tail = (
        advice
        if advice and not advice.startswith("（LLM")
        else "\n\n**行动建议**：1) 持续拨打老人电话/手表；2) 请紧急联系人就近寻找；3) 联系不上且风险信号持续时，携带老人照片与特征信息前往最近派出所报警；4) 报警时说明认知障碍情况、最后出现时间地点与衣着特征。"
    )
    return {
        "resources": [r.model_dump() for r in all_resources],
        "latest_place": place_desc,
        "reply": head + tail,
    }


def notice_generator(state: dict):
    """寻人材料生成：汇总档案+最后已知位置+轨迹时间线，撰写规范寻人启事（内置隐私脱敏要求）。"""
    elder = get_elder(state["elder_id"])
    track, source_desc = _get_track(state, elder)
    _, place_desc, last_seen = _latest_context(elder.id, state.get("manual_place"), track)
    lost_time = last_seen.strftime("%Y-%m-%d %H:%M")

    facts = {
        "老人姓名": elder.name,
        "最后已知时间": lost_time,
        "最后出现地点": place_desc,
        "紧急联系人": f"{elder.emergency_contacts[0].name}（{elder.emergency_contacts[0].relation}）{elder.emergency_contacts[0].phone}",
    }

    body = None
    if llm_available():
        subject_label = "儿童（未成年人，监护人代为填写档案）" if getattr(elder, "person_type", "elder") == "child" else "老人"
        user_prompt = (
            f"老人档案：{_profile_brief(elder)}\n"
            f"走失人员类型：{subject_label}\n"
            f"体貌特征：{elder.appearance}\n"
            f"最后已知位置：{place_desc}（时间 {lost_time}）\n"
            f"最近轨迹：\n{_fmt_timeline(track)}\n\n请生成寻人启事。"
        )
        body = invoke_llm(_NOTICE_SYSTEM, user_prompt)

    if not body or body.startswith("（LLM"):
        body = (
            f"《寻人启事：{elder.name}》\n\n"
            f"{elder.name}，{elder.age}岁，{elder.gender}，{elder.diagnosis}。"
            f"于 {lost_time} 最后出现在 {place_desc}，此后失去联系。\n\n"
            f"体貌特征：{elder.appearance}。\n\n"
            f"如有发现，请第一时间联系：{elder.emergency_contacts[0].name}（{elder.emergency_contacts[0].relation}）"
            f" {elder.emergency_contacts[0].phone}，或就近送至派出所、救助站。\n\n"
            f"恳请广大好心人留意，感谢！\n\n"
            f"—— 本启事由「归途守护」辅助生成（规则模板模式），发布前请监护人核实内容。"
        )
    elif "归途守护" not in body:
        body += "\n\n—— 本启事由「归途守护」辅助生成，发布前请监护人核实内容。"

    manual_name, manual_loc = _resolve_manual_place(elder.id, state.get("manual_place"))
    loc_desc = describe_source(MANUAL, state.get("manual_place")) if manual_loc else source_desc
    consent_svc.log_action(
        elder.id, "寻人材料生成", "监护人",
        f"位置来源={loc_desc}｜生成寻人启事（最后位置 {place_desc}）｜LLM={'是' if '规则模板' not in body else '降级模板'}",
        consent_ok=True,
    )

    notice = NoticeMaterial(title=f"寻人启事：{elder.name}", body=body, generated_at=datetime.now(), key_facts=facts)
    return {
        "notice": notice.model_dump(),
        "latest_place": place_desc,
        "reply": f"✅ 已为 **{elder.name}** 生成寻人材料（最后已知位置：{place_desc}）。请前往「寻人材料」页预览、核实后使用。",
    }


def chat_assistant(state: dict):
    """监护人咨询：带 checkpoint 多轮记忆的对话；LLM 不可用时给出功能引导。"""
    elder = get_elder(state["elder_id"])
    if llm_available():
        out = invoke_llm(
            "你是「归途守护」系统的监护人助手，服务对象是认知障碍老人的家属。"
            "系统具备三项能力：位置安全研判、应急资源检索、寻人材料生成。回答要简短友好，并主动引导使用上述功能。"
            f"当前服务对象：{_profile_brief(elder)}。",
            f"对话历史：\n{_recent_history(state)}\n\n监护人本轮消息：{state['user_message']}",
        )
        if out and not out.startswith("（LLM"):
            return {"reply": out}
    return {
        "reply": (
            "您好，我是「归途守护」监护人助手（当前为降级模式，可在工作台右上角「设置」填入 DeepSeek Key 启用 AI 对话）。"
            "您可以直接使用以下功能：\n- **位置安全研判**：查看老人当前风险等级与触发信号\n"
            "- **应急资源检索**：查找老人最后位置附近的派出所/医院/救助站\n"
            "- **寻人材料生成**：一键生成规范寻人启事\n\n也可直接输入，如「研判当前风险」。"
        )
    }


def respond(state: dict):
    """收尾节点：兜底回复文本，并将本轮对话写入 messages（checkpoint 持久化）。"""
    reply = state.get("reply") or "处理完成。"
    return {"reply": reply, "messages": [HumanMessage(content=state.get("user_message", "")), AIMessage(content=reply)]}
