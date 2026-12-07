/* DeepSeek 接入（OpenAI 兼容协议）。未配置 Key 时返回 null，各节点走降级逻辑。
   Key 优先级：站点 Settings 运行时注入 > 平台 Secret（DEEPSEEK_API_KEY）。 */

import { getRuntimeSettings } from "./state.ts";

export function llmAvailable(): boolean {
  return !!getRuntimeSettings().deepseek_api_key;
}

export async function invokeLlm(system: string, user: string): Promise<string | null> {
  const key = getRuntimeSettings().deepseek_api_key;
  if (!key) return null;
  try {
    const resp = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "deepseek-chat",
        temperature: 0.3,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) return `（LLM 调用失败：HTTP ${resp.status}）`;
    const data: any = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === "string" && content.trim() ? content.trim() : null;
  } catch (e) {
    return `（LLM 调用失败：${e instanceof Error ? e.message : String(e)}）`;
  }
}
