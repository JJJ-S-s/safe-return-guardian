# edge-functions · 线上后端（Deno Edge Runtime）

TypeScript 编写的边缘函数，是[在线演示](https://safe-return-guardian-8ulszdq2x97.qoder.zone/)的实际后端。与 [`agent-py/`](../agent-py/) 保持**完全一致的 `/api/*` 接口契约**，前端无需改动即可切换。

逻辑函数名 `app`，运行时 `edge`，由网关挂载在 `/functions/v1/app`（含子路径）。

## 模块划分

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 入口，`Deno.serve(handler)` |
| `handler.ts` | HTTP 路由与响应组装，按路径中的 `/api/` 段分发；统一 CORS、JSON 封装、三块结构化输出 |
| `agent.ts` | 智能体编排：意图识别 → 分派到规则研判 / 资源检索 / 寻人文稿 / 对话 |
| `rules.ts` | 确定性风险规则引擎（围栏偏离 / 静止异常 / 陌生区域 / 时段异常 / 轨迹外漂） |
| `consent.ts` | 授权校验与授权回执签发（`consentOk` / `signReceipt`） |
| `state.ts` | 会话线程、人员档案、授权状态、运行时设置、审计日志的内存态存储 |
| `track.ts` | 模拟轨迹生成（以当前时间为锚，非真实采集） |
| `geo.ts` | Haversine 距离、WGS84 ↔ GCJ-02 坐标转换 |
| `amap.ts` | 高德 Web 服务封装：周边检索 / 逆地理编码 / 路径规划 |
| `llm.ts` | DeepSeek Chat Completions 调用封装 |
| `data.ts` | 内置演示数据：预设地点表、走失目的地、应急资源清单 |

## 接口

路由在 `handler.ts` 中按 `/api/` 段匹配，与 FastAPI 版一一对应：

```
GET  /api/status                        GET  /api/settings        POST /api/settings
GET  /api/elders                        GET  /api/elders/{id}
GET  /api/elders/{id}/places            GET  /api/elders/{id}/track
GET  /api/elders/{id}/resources         POST /api/elders/{id}/consent
POST /api/persons                       GET  /api/route
POST /api/agent                         GET  /api/agent/history
POST /api/notice-edit                   GET  /api/audit
```

请求体上限 100 KB；`OPTIONS` 预检统一返回 CORS 头（允许 `content-type`、`x-consent-receipt`）。

## 降级策略

DeepSeek Key 与高德 Key 均未配置时，全链路自动降级：规则引擎照常输出客观信号，LLM 部分回退到模板化文本，地理检索回退到 `data.ts` 的内置资源表。**在线演示不依赖任何外部付费服务即可完整走通。**

## 与 agent-py 的差异

| | `edge-functions/` | `agent-py/` |
| --- | --- | --- |
| 运行时 | Deno Edge（无状态、内存态存储） | FastAPI 常驻进程 |
| 智能体 | 手写编排（`agent.ts`） | LangGraph 状态图 + `InMemorySaver` checkpointer |
| 会话记忆 | 线程内存态 | LangGraph checkpoint，按 `guardian_id:elder_id` 隔离 |
| 用途 | 公网演示、免运维 | 完整实现、本地调试、答辩讲解 |

选择保留两套的原因：LangGraph 的图式编排与 checkpoint 记忆是作品的技术核心，需要在本地完整呈现；而公网演示要求零运维、冷启动快，边缘函数更合适。两者对外契约一致，因此前端只有一份。
