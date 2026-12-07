"""DeepSeek 接入：OpenAI 兼容协议。未配置 Key 时返回 None，各节点走降级逻辑。"""

from functools import lru_cache

import httpx
from langchain_openai import ChatOpenAI

from app.config import settings


def llm_available() -> bool:
    return bool(settings.deepseek_api_key)


@lru_cache(maxsize=1)
def get_llm() -> ChatOpenAI | None:
    if not llm_available():
        return None
    return ChatOpenAI(
        model=settings.deepseek_model,
        api_key=settings.deepseek_api_key,
        base_url=settings.deepseek_base_url,
        temperature=0.3,
        timeout=60,
        http_client=httpx.Client(trust_env=False, timeout=60),
    )


def invoke_llm(system: str, user: str) -> str | None:
    llm = get_llm()
    if llm is None:
        return None
    try:
        resp = llm.invoke(
            [
                ("system", system),
                ("user", user),
            ]
        )
        return str(resp.content).strip() or None
    except Exception as e:
        return f"（LLM 调用失败：{e}）"
