# 归途守护 · AI 走失防护助手

> 「技术向善」赛道作品 ｜ 面向有走失风险的认知障碍老人，在**监护人及老人本人双重知情授权**前提下，提供位置安全研判、应急资源检索、寻人材料自动生成三项辅助能力。

**在线演示**：<https://safe-return-guardian-8ulszdq2x97.qoder.zone/>

---

## 这个仓库有什么

仓库按运行形态拆分为三个可独立阅读的模块，共享同一套 API 契约与前端界面：

| 目录 | 角色 | 技术栈 | 说明 |
| --- | --- | --- | --- |
| [`frontend/`](frontend/) | 前端界面 | Vue 3 + Leaflet（无构建，CDN 免依赖） | `src/` 为源码，`dist/` 为线上发布产物 |
| [`edge-functions/`](edge-functions/) | 线上后端 | TypeScript / Deno Edge Runtime | 驱动上面那个在线演示地址 |
| [`agent-py/`](agent-py/) | 本地后端 | Python · FastAPI + LangGraph + LangChain | 完整智能体实现，可本地跑通全部能力 |
| [`docs/`](docs/) | 设计与答辩材料 | Markdown | 架构、伦理合规、演示脚本 |

两个后端**接口契约一致**，前端通过一行开关切换：本地跑 FastAPI 时走同源 `/api`；线上发布版由 `index.html` 注入 `window.__API_BASE__ = "/functions/v1/app"` 走 Edge Function。

```
                    ┌──────────────────────┐
                    │  frontend/src        │  Vue 3 + Leaflet
                    │  看板 / 工作台 / 合规 │
                    └──────────┬───────────┘
                               │ 同一套 /api/* 契约
              ┌────────────────┴────────────────┐
              ▼                                 ▼
   ┌─────────────────────┐          ┌─────────────────────────┐
   │ agent-py/           │          │ edge-functions/         │
   │ FastAPI + LangGraph │          │ Deno Edge Runtime (TS)  │
   │ 本地 / 答辩演示      │          │ 线上公网部署             │
   └──────────┬──────────┘          └────────────┬────────────┘
              └────────────────┬────────────────┘
                               ▼
                  DeepSeek（LLM 研判）· 高德（地理检索）
                  两者缺失时全链路自动降级为规则引擎 + 内置模拟数据
```

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 位置安全研判 | 确定性规则引擎（电子围栏偏离 / 静止异常 / 陌生区域 / 时段异常 / 轨迹外漂）先行，LLM 在客观信号之上做综合研判，输出可解释的风险等级与建议 |
| 应急资源检索 | 基于最后已知位置检索 3km 内派出所 / 医院 / 救助站，生成联系清单与行动建议 |
| 寻人材料生成 | 汇总档案、最后位置、轨迹时间线，自动撰写规范寻人启事（内置隐私脱敏要求） |
| 伦理合规 | 授权网关节点（缺任一授权即拒绝处理位置数据）、撤回即时生效、全链路访问审计日志 |

## 快速开始

### 方式一：本地跑完整智能体（推荐用于阅读代码与答辩）

```bash
cd agent-py
pip install -r requirements.txt        # Python 3.10+
cp .env.example .env                   # 两个 Key 均可留空，留空则进入降级演示模式
uvicorn app.main:app --reload --port 8000
```

打开 <http://localhost:8000>，接口文档在 <http://localhost:8000/docs>。
详见 [`agent-py/README.md`](agent-py/README.md)。

> 服务会自动定位前端目录，按 `WEB_DIR` 环境变量 → `agent-py/web` → `frontend/src` → `frontend/dist` 的顺序查找。
> 默认命中 `frontend/src`；不用 `frontend/dist` 是因为它注入了线上 API 地址，会把请求打到 Edge Function 而非本地。

### 方式二：只看前端

前端无构建步骤，直接用任意静态服务器打开 `frontend/src/index.html` 即可看到界面（无后端时数据区为空）。

### 方式三：直接访问在线演示

<https://safe-return-guardian-8ulszdq2x97.qoder.zone/> —— 由 `frontend/dist` + `edge-functions` 驱动。

## 智能体架构（LangGraph）

```
START → consent_gate（授权网关，缺授权即拦截）
      → supervisor（意图路由，LLM + 关键词兜底）
      → risk_analyst / resource_retriever / notice_generator / chat_assistant
      → respond（写入 messages 对话记忆）→ END
```

完整设计说明见 [`docs/architecture.md`](docs/architecture.md)，伦理与合规设计见 [`docs/ethics-and-compliance.md`](docs/ethics-and-compliance.md)。

## 答辩 / 演示路线

五分钟演示脚本见 [`docs/demo-script.md`](docs/demo-script.md)，覆盖高风险研判、监护人会话隔离、授权撤回拦截、运行时注入 Key 四个关键动作。

## 免责声明

系统输出仅为辅助参考，不能替代监护人与专业救援机构的判断。仓库内所有演示数据均为虚构模拟，不含任何真实个人信息；系统本身不做任何主动定位采集。
