"""归途守护 Agent：面向认知障碍老人走失防护的辅助决策智能体。

图结构（LangGraph StateGraph）：
  START → consent_gate（知情授权网关）
        → supervisor（意图路由）
        → risk_analyst / resource_retriever / notice_generator / chat_assistant
        → respond → END

会话记忆：
  通过 InMemorySaver checkpoint 保存完整 AgentState（含 messages 对话历史）。
  每个监护人 × 老人组合使用独立 thread_id，实现监护人会话隔离。
  演示环境使用内存存储；如需重启后保留，可将 checkpointer 替换为
  langgraph-checkpoint-sqlite 提供的 SqliteSaver（一行改动）。
"""

from typing import Annotated, TypedDict

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

from app.agent import nodes


class AgentState(TypedDict):
    """智能体共享状态。checkpoint 会持久化全部 channel，实现跨轮次记忆。"""

    elder_id: str          # 当前服务对象（老人）
    user_message: str      # 监护人本轮输入
    track_mode: str        # 演示场景：normal 日常 / lost 走失演练（模拟轨迹模式）
    location_source: str   # 位置数据来源：simulated 模拟轨迹 / manual 手动指定 / realtime 实时接口（预留）
    manual_place: str      # 监护人手动指定的位置（空串则使用模拟轨迹最新点）

    intent: str            # supervisor 路由结果
    consent_ok: bool       # 授权网关校验结果
    block_reason: str      # 授权被拒原因

    latest_place: str      # 最新已知位置（轨迹地点｜逆地理编码描述）
    rule_result: dict      # 规则引擎研判结果（RiskAssessment.model_dump）
    llm_analysis: str      # LLM 研判文本
    resources: list[dict]  # 附近应急资源列表
    notice: dict           # 寻人材料（NoticeMaterial.model_dump）

    reply: str             # 本轮最终回复
    messages: Annotated[list, add_messages]  # 对话历史（checkpoint 记忆核心）


def build_graph():
    g = StateGraph(AgentState)
    g.add_node("consent_gate", nodes.consent_gate)
    g.add_node("supervisor", nodes.supervisor)
    g.add_node("risk_analyst", nodes.risk_analyst)
    g.add_node("resource_retriever", nodes.resource_retriever)
    g.add_node("notice_generator", nodes.notice_generator)
    g.add_node("chat_assistant", nodes.chat_assistant)
    g.add_node("respond", nodes.respond)

    g.add_edge(START, "consent_gate")
    # 专家节点统一流入 respond（写入 messages 对话记忆），再由 respond 收尾
    for expert in ("risk_analyst", "resource_retriever", "notice_generator", "chat_assistant"):
        g.add_edge(expert, "respond")
    g.add_edge("respond", END)
    return g.compile(checkpointer=InMemorySaver())


graph = build_graph()
