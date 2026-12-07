"""归途守护：面向认知障碍老人的走失防护智能体服务。"""

import os
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles

from app.api.routes import router

BASE_DIR = Path(__file__).resolve().parent.parent
REPO_DIR = BASE_DIR.parent


def resolve_web_dir() -> Path:
    """定位前端静态资源目录。

    仓库按模块拆分后前端位于 ``frontend/``，同时兼容早期单体布局（前端与本服务同级的 ``web/``）。
    本地开发优先使用 ``frontend/src``：``frontend/dist`` 是 Qoder Sites 发布产物，
    其中注入了 ``window.__API_BASE__ = "/functions/v1/app"``，会把请求打到 Edge Function 而非本地 FastAPI。
    需要指向其他目录时设置环境变量 ``WEB_DIR``。
    """
    candidates = [
        Path(os.environ["WEB_DIR"]) if os.environ.get("WEB_DIR") else None,
        BASE_DIR / "web",
        REPO_DIR / "frontend" / "src",
        REPO_DIR / "frontend" / "dist",
    ]
    for candidate in candidates:
        if candidate and (candidate / "index.html").is_file():
            return candidate
    raise RuntimeError(
        "未找到前端静态资源目录。请确认仓库结构完整（frontend/src/index.html），"
        "或通过环境变量 WEB_DIR 指定前端目录。"
    )


WEB_DIR = resolve_web_dir()

app = FastAPI(title="归途守护", description="LangGraph + LangChain 智能体：位置安全研判 / 应急资源检索 / 寻人材料生成", version="1.0.0")


@app.middleware("http")
async def no_cache_html(request: Request, call_next):
    """HTML 页面禁止缓存：避免浏览器使用旧版 index.html 导致新界面/新脚本不生效。"""
    response = await call_next(request)
    path = request.url.path
    if path == "/" or path.endswith(".html"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


app.include_router(router, prefix="/api")
app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
