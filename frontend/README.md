# frontend · 前端界面

Vue 3 + Leaflet 单页应用，**无构建步骤、无 npm 依赖**，所有第三方库以本地文件形式随仓库提供，克隆后可直接打开。

## 目录

```
frontend/
├── src/                 # 源码（本地开发 / 由 agent-py FastAPI 挂载）
│   ├── index.html       # 单页骨架，Vue 模板内联
│   ├── css/style.css
│   ├── js/app.js        # 全部交互逻辑（约 900 行）
│   └── vendor/          # vue.global.prod.js / leaflet / marked
└── dist/                # 线上发布产物（Qoder Sites 部署所用）
```

`src/` 与 `dist/` 的唯一差异是 `dist/index.html` 多注入了一行：

```html
<script>window.__API_BASE__ = "/functions/v1/app";</script>
```

`app.js` 里对应这一句：

```js
// 发布版由 index.html 注入 window.__API_BASE__="/functions/v1/app"；本地 FastAPI 版留空走同源 /api
const API_BASE = window.__API_BASE__ || "";
```

即：**同一份前端代码，靠一个全局变量切换后端**，本地走同源 `/api`（FastAPI），线上走 Edge Function 网关。

## 界面结构

| 视图 | 内容 |
| --- | --- |
| 看板 | 老人列表与风险概览，可一键载入「走失演练」高风险画像 |
| 工作台 | 三个动作按钮（研判当前风险 / 查找附近应急资源 / 生成寻人材料）+ Leaflet 轨迹地图 + 对话区；结果按【风险研判】【应急资源】【寻人文稿】三块结构化渲染 |
| 授权与合规 | 双重授权开关、撤回授权、访问审计日志 |
| 档案 / 设置 | 老人档案录入；运行时注入 DeepSeek / 高德 Key 与定位网关 URL |

页面顶部常驻合规提示：**本系统仅在授权后使用，禁止私自监控他人**。

## 本地运行

```bash
# 推荐：连同 Python 后端一起跑
cd ../agent-py && uvicorn app.main:app --reload --port 8000
# 打开 http://localhost:8000

# 只看界面（无后端，数据区为空）
cd src && python -m http.server 5173
```

## 技术选型说明

刻意不引入打包器：作品需要在答辩现场零依赖快速启动，且部署形态是静态托管 + Edge Function，构建链只会增加不确定性。代价是 `app.js` 单文件较长，通过注释分区维持可读性。
