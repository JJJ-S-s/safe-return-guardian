# agent-py · 本地智能体服务（FastAPI + LangGraph）

作品的完整技术实现：基于 **LangGraph + LangChain** 构建的辅助决策智能体，同时挂载前端静态资源，一条命令即可本地跑通全部能力。

## 快速开始

```bash
cd agent-py

# 1. 安装依赖（Python 3.10+）
pip install -r requirements.txt

# 2. 配置 Key（可跳过；跳过则进入降级演示模式，也可在页面工作台「设置」中运行时注入）
cp .env.example .env       # Windows: copy .env.example .env
                           # 填入 DEEPSEEK_API_KEY 与 AMAP_KEY

# 3. 启动
uvicorn app.main:app --reload --port 8000
```

打开 <http://localhost:8000> 即可使用，接口文档在 <http://localhost:8000/docs>。

前端目录由 [`app/main.py`](app/main.py) 的 `resolve_web_dir()` 自动定位，查找顺序：
`WEB_DIR` 环境变量 → `agent-py/web`（早期单体布局）→ `../frontend/src` → `../frontend/dist`。
本仓库结构下默认命中 `../frontend/src`。

## 目录结构

```
agent-py/
├── requirements.txt
├── .env.example
└── app/
    ├── main.py               # FastAPI 入口、静态资源挂载、HTML 禁缓存中间件
    ├── config.py             # pydantic-settings 配置与能力可用性判定
    ├── schemas.py            # 请求/响应模型
    ├── api/routes.py         # 全部 /api 路由
    ├── agent/
    │   ├── graph.py          # LangGraph 状态图编译 + InMemorySaver checkpointer
    │   ├── nodes.py          # consent_gate / supervisor / 四个业务节点 / respond
    │   └── llm.py            # ChatOpenAI（DeepSeek 兼容端点）封装
    ├── services/
    │   ├── risk_rules.py     # 确定性风险规则引擎
    │   ├── consent.py        # 双重授权、撤回、授权回执、审计日志
    │   ├── persons.py        # 老人/监护人档案
    │   ├── track.py          # 模拟轨迹生成
    │   └── mock_data.py      # 内置演示数据
    └── tools/
        ├── amap.py           # 高德 Web 服务 + WGS84/GCJ-02 坐标转换
        └── location_source.py# 实时定位预留适配器（默认关闭）
```

## 智能体架构（LangGraph）

```
START → consent_gate（授权网关）
      → supervisor（意图路由，LLM + 关键词兜底）
      → risk_analyst / resource_retriever / notice_generator / chat_assistant
      → respond（写入 messages 对话记忆）→ END
```

- **`consent_gate`**：伦理闸门。未获监护人 + 老人本人双重授权时，任何位置相关请求都被拒绝并返回合规说明，不进入后续任何节点。
- **`supervisor`**：意图路由。优先用 LLM 判别，失败时回退关键词匹配，保证无 Key 也能路由。
- **`risk_analyst`**：确定性规则引擎先行（[`app/services/risk_rules.py`](app/services/risk_rules.py)），LLM 只在客观信号之上做综合研判——刻意避免让模型直接"猜"风险等级造成幻觉式安全判断。
- **`resource_retriever`** / **`notice_generator`** / **`chat_assistant`**：分别对应应急资源检索、寻人材料生成、多轮追问。

## 关键设计（答辩要点）

### 1. 会话记忆与监护人隔离

- LangGraph 编译时挂载 `InMemorySaver` checkpointer（[`app/agent/graph.py`](app/agent/graph.py)），完整 `AgentState`（含 `messages`）按线程持久化。
- `thread_id = f"{guardian_id}:{elder_id}"`：同一老人被不同监护人查看时，会话完全隔离；切换监护人即恢复各自历史（见 [`app/api/routes.py`](app/api/routes.py) 的 `_thread_config`）。
- 页面刷新或切换身份后通过 `GET /api/agent/history` 回放对话与三块结果。
- **持久化升级路径**：把 checkpointer 换成 `SqliteSaver`（`langgraph-checkpoint-sqlite`）即可跨进程重启保留记忆，业务代码无需改动。

### 2. 输出结构化三块

`POST /api/agent` 除对话文本外额外返回 `sections`，前端按块渲染而非解析自然语言：

- 【风险研判结果】风险等级 + 触发信号 + 位置/静止摘要
- 【附近应急资源】类别 / 名称 / 距离 / 电话 表格
- 【寻人文稿】可折叠的规范寻人启事

这样做的价值：结构化数据不经过 LLM 转写，**距离、电话等关键事实不会被模型改写**，可解释性与可核查性都更强。

### 3. 位置数据来源：三档可选（合规核心）

默认与演示只用前两档，系统**不做任何主动定位采集**：

| 来源 | 说明 | 启用条件 |
| --- | --- | --- |
| `simulated` 模拟轨迹 | 以当前时间为锚生成的虚拟轨迹（默认） | 无 |
| `manual` 手动指定 | 监护人从预设地点选择最后已知位置 | 无 |
| `realtime` 实时定位 | **预留接口**（[`app/tools/location_source.py`](app/tools/location_source.py)） | 定位网关 URL 已配置 **且** 监护人显式选择 **且** 授权校验通过 |

实时适配器只定义拉取协议（`GET {gateway}/{elder_id}/latest → {"lng","lat","ts"}`），**不内置任何设备 SDK**；接入何种定位设备由部署方自行实现网关。未配置时该选项在界面上禁用，调用会回退模拟轨迹并明确提示。

### 4. 运行时 API Key 注入

- `POST /api/settings` 可在不重启进程的情况下注入 DeepSeek / 高德 Key 与定位网关 URL（内存态、脱敏回读，面向演示；生产环境应走环境变量或密钥管理服务）。
- 未配置 Key 时全链路自动降级：规则引擎 + 模板输出 + 内置模拟数据，演示不依赖任何外部服务。

### 5. 伦理与合规

授权网关、撤回即时生效、全链路审计、寻人材料最小必要脱敏——完整说明见 [`../docs/ethics-and-compliance.md`](../docs/ethics-and-compliance.md)。

## 接口一览

```
GET  /api/status                        服务与能力可用性状态
GET  /api/settings    POST /api/settings  运行时 Key 读写（脱敏回读）
GET  /api/elders      GET  /api/elders/{id}
GET  /api/elders/{id}/places            预设地点（家 / 常去地）
GET  /api/elders/{id}/track             轨迹（含来源标记）
GET  /api/elders/{id}/resources         周边应急资源
POST /api/elders/{id}/consent           授权 / 撤回
POST /api/persons                       档案录入
GET  /api/route                         路径规划
POST /api/agent       GET  /api/agent/history   智能体对话 / 历史回放
POST /api/notice-edit                   寻人启事人工修订
GET  /api/audit                         访问审计日志
```

## 依赖

`langgraph` · `langchain` · `langchain-openai` · `langchain-core` · `fastapi` · `uvicorn` · `pydantic` · `pydantic-settings` · `httpx`（版本约束见 [`requirements.txt`](requirements.txt)）

LLM 走 DeepSeek 的 OpenAI 兼容端点，因此换用任何兼容 OpenAI 协议的服务只需改 `DEEPSEEK_BASE_URL` 与 `DEEPSEEK_MODEL`。
