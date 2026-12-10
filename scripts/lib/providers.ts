/**
 * LLM 供应商预设：把「Base URL + 推荐模型 + Key 变量名」收在一起。
 *
 * 新增供应商只需在 LLM_PROVIDERS 里加一条；调用层与界面都从这里读取，
 * 不需要再散落硬编码端点。
 */

export type LlmProviderId = "opencode-go" | "deepseek";

export interface LlmProviderPreset {
  id: LlmProviderId;
  /** 界面上显示的名字 */
  label: string;
  /** OpenAI 兼容 Base URL（不带末尾斜杠） */
  baseUrl: string;
  /** 批量取证 / 分类用的快模型 */
  fastModel: string;
  /** 全书聚合 / 技法提炼用的强模型 */
  strongModel: string;
  /** 该供应商 Key 在 .env 中的变量名 */
  keyEnv: string;
  /** 界面 Key 输入框的占位提示 */
  keyHint: string;
}

export const LLM_PROVIDERS: readonly LlmProviderPreset[] = [
  {
    id: "opencode-go",
    label: "OpenCode Go 订阅",
    baseUrl: "https://opencode.ai/zen/go/v1",
    fastModel: "deepseek-v4-flash",
    strongModel: "deepseek-v4-pro",
    keyEnv: "OPENCODE_API_KEY",
    keyHint: "粘贴你的 OpenCode Go API Key",
  },
  {
    id: "deepseek",
    label: "DeepSeek 官方 API",
    baseUrl: "https://api.deepseek.com/v1",
    fastModel: "deepseek-chat",
    strongModel: "deepseek-reasoner",
    keyEnv: "DEEPSEEK_API_KEY",
    keyHint: "粘贴 DeepSeek 开放平台 API Key（sk-…）",
  },
];

export const DEFAULT_PROVIDER_ID: LlmProviderId = "opencode-go";

export function isProviderId(value: string): value is LlmProviderId {
  return LLM_PROVIDERS.some((p) => p.id === value);
}

/**
 * 按 id 取预设；未知 id 回退到默认供应商，保证旧配置 / 手误不会让程序崩溃。
 */
export function getProviderPreset(value: string | undefined | null): LlmProviderPreset {
  const id = (value || "").trim();
  return LLM_PROVIDERS.find((p) => p.id === id) ?? LLM_PROVIDERS[0];
}

/**
 * 老 .env 没有 LLM_PROVIDER 时，按 Base URL 推断供应商，保证旧配置继续可用。
 */
export function inferProviderId(baseUrl: string | undefined | null): LlmProviderId {
  const url = (baseUrl || "").trim().toLowerCase();
  if (url.includes("api.deepseek.com")) return "deepseek";
  return DEFAULT_PROVIDER_ID;
}
