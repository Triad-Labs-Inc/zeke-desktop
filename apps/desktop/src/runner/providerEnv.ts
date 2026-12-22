import type { StudioProvider } from "@zeke/shared";

/**
 * Which of the user's own auth and endpoint variables each harness may inherit.
 *
 * A harness gets only what its vendor documents, so API-key and cloud-backend
 * users work while one provider's key never reaches another provider's CLI.
 * Discovery probes and runs share this list, so a harness that probes as ready
 * runs with the same credentials.
 *
 * Deliberately absent everywhere:
 * - GitHub tokens (`GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN`): Zeke never passes one on.
 * - Claude subscription tokens (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`):
 *   a Claude.ai sign-in belongs to Claude Code itself, never to a third-party harness.
 */

interface ProviderEnvRule {
  readonly keys: ReadonlyArray<string>;
  readonly prefixes?: ReadonlyArray<string>;
  /** Values Zeke always sets, whatever the inherited environment says. */
  readonly fixed?: Readonly<Record<string, string>>;
}

const awsKeys = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_BEARER_TOKEN_BEDROCK",
];

const byokRule: ProviderEnvRule = {
  keys: [
    ...awsKeys,
    // Anthropic, OpenAI, and Google, direct or through Azure and Vertex.
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "OPENAI_ORGANIZATION",
    "OPENAI_PROJECT",
    "AZURE_API_KEY",
    "AZURE_RESOURCE_NAME",
    "AZURE_COGNITIVE_SERVICES_RESOURCE_NAME",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_API_VERSION",
    "AZURE_OPENAI_BASE_URL",
    "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_OPENAI_RESOURCE_NAME",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_API_KEY",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_VERTEX_API_KEY",
    "GOOGLE_VERTEX_LOCATION",
    "GOOGLE_VERTEX_PROJECT",
    "GCLOUD_PROJECT",
    "GCP_PROJECT",
    "VERTEX_LOCATION",
    // Gateways and hosted open models.
    "AI_GATEWAY_API_KEY",
    "ALIBABA_CODING_PLAN_API_KEY",
    "ANT_LING_API_KEY",
    "BASETEN_API_KEY",
    "CEREBRAS_API_KEY",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_KEY",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_GATEWAY_ID",
    "COHERE_API_KEY",
    "DASHSCOPE_API_KEY",
    "DEEPINFRA_API_KEY",
    "DEEPSEEK_API_KEY",
    "FIREWORKS_API_KEY",
    "GROQ_API_KEY",
    "HF_TOKEN",
    "KIMI_API_KEY",
    "META_API_KEY",
    "MINIMAX_API_KEY",
    "MINIMAX_CN_API_KEY",
    "MISTRAL_API_KEY",
    "MOONSHOT_API_KEY",
    "NEBIUS_API_KEY",
    "NOVITA_API_KEY",
    "NVIDIA_API_KEY",
    "OPENROUTER_API_KEY",
    "PERPLEXITY_API_KEY",
    "QWEN_TOKEN_PLAN_API_KEY",
    "QWEN_TOKEN_PLAN_CN_API_KEY",
    "RADIUS_API_KEY",
    "SILICONFLOW_API_KEY",
    "TOGETHER_AI_API_KEY",
    "TOGETHER_API_KEY",
    "VENICE_API_KEY",
    "XAI_API_KEY",
    "XIAOMI_API_KEY",
    "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
    "XIAOMI_TOKEN_PLAN_CN_API_KEY",
    "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
    "ZAI_API_KEY",
    "ZAI_CODING_CN_API_KEY",
    "ZHIPU_API_KEY",
    // Local model servers.
    "LLAMA_API_KEY",
    "LLAMA_BASE_URL",
    "LMSTUDIO_API_KEY",
    "OLLAMA_API_KEY",
    "OLLAMA_HOST",
  ],
};

const providerEnvRules: Readonly<Record<StudioProvider, ProviderEnvRule>> = {
  "claude-code": {
    keys: [
      ...awsKeys,
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
      "ANTHROPIC_VERTEX_BASE_URL",
      "ANTHROPIC_VERTEX_PROJECT_ID",
      "CLOUD_ML_REGION",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_BASE_URL",
      "ANTHROPIC_FOUNDRY_RESOURCE",
    ],
    prefixes: ["ANTHROPIC_DEFAULT_", "VERTEX_REGION_CLAUDE_"],
    // Tells Anthropic honestly which app is driving Claude Code.
    fixed: { CLAUDE_CODE_ENTRYPOINT: "zeke-desktop" },
  },
  codex: {
    keys: [
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_ORGANIZATION",
      "OPENAI_PROJECT",
      "CODEX_API_KEY",
      "CODEX_HOME",
    ],
  },
  // `agy` signs in with its own Google account and reads no provider key.
  antigravity: { keys: ["ANTIGRAVITY_HOME"] },
  opencode: { keys: [...byokRule.keys, "OPENCODE_API_KEY"] },
  pi: byokRule,
};

/** A trimmed value, or `undefined` for one that is unset or blank. */
export const nonEmptyEnvValue = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

/**
 * The config directory a harness runs with: Zeke's own choice, else the user's
 * environment. Blank counts as unset: a CLI handed `CODEX_HOME=""` reads the wrong place.
 */
export const resolveConfigDir = (
  configDir: string | null | undefined,
  inherited: string | undefined,
): string | null => nonEmptyEnvValue(configDir) ?? nonEmptyEnvValue(inherited) ?? null;

/** The variables `provider`'s CLI may inherit from `source`, plus the ones Zeke always sets. */
export const pickProviderEnv = (
  provider: StudioProvider,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const rule = providerEnvRules[provider];
  const env: Record<string, string> = {};
  const copy = (key: string) => {
    const value = source[key];
    if (value !== undefined && nonEmptyEnvValue(value) !== undefined) {
      env[key] = value;
    }
  };
  rule.keys.forEach(copy);
  if (rule.prefixes !== undefined) {
    for (const key of Object.keys(source)) {
      if (rule.prefixes.some((prefix) => key.startsWith(prefix))) {
        copy(key);
      }
    }
  }
  return { ...env, ...rule.fixed };
};
