/**
 * Known AI providers. Every one speaks the OpenAI wire format; `api` says which endpoint the agent uses.
 * 'responses' = POST /responses (xAI, OpenAI). 'chat' = POST /chat/completions (everyone else).
 * 'custom' lets a user point at any OpenAI-compatible base URL.
 */
export type ApiStyle = 'responses' | 'chat';

export interface ProviderPreset {
  id: string;
  name: string;
  baseURL: string;
  api: ApiStyle;
  /** Suggested model id; the user can type any id the provider serves. */
  model: string;
  /** Where to get a key. */
  keyUrl?: string;
  /** Local servers (Ollama, LM Studio) usually need no key. */
  keyOptional?: boolean;
}

export const PRESETS: ProviderPreset[] = [
  { id: 'xai', name: 'xAI (Grok)', baseURL: 'https://api.x.ai/v1', api: 'responses', model: 'grok-4.7', keyUrl: 'https://console.x.ai' },
  { id: 'openrouter', name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', api: 'chat', model: 'anthropic/claude-sonnet-5.5', keyUrl: 'https://openrouter.ai/keys' },
  { id: 'nvidia', name: 'NVIDIA NIM', baseURL: 'https://integrate.api.nvidia.com/v1', api: 'chat', model: 'meta/llama-3.3-70b-instruct', keyUrl: 'https://build.nvidia.com' },
  { id: 'openai', name: 'OpenAI', baseURL: 'https://api.openai.com/v1', api: 'responses', model: 'gpt-5', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'groq', name: 'Groq', baseURL: 'https://api.groq.com/openai/v1', api: 'chat', model: 'llama-3.3-70b-versatile', keyUrl: 'https://console.groq.com/keys' },
  { id: 'together', name: 'Together AI', baseURL: 'https://api.together.xyz/v1', api: 'chat', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'deepseek', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', api: 'chat', model: 'deepseek-chat', keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'mistral', name: 'Mistral', baseURL: 'https://api.mistral.ai/v1', api: 'chat', model: 'mistral-large-latest', keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'ollama', name: 'Ollama (local)', baseURL: 'http://localhost:11434/v1', api: 'chat', model: 'llama3.3', keyOptional: true },
  { id: 'custom', name: 'Custom (OpenAI-compatible)', baseURL: '', api: 'chat', model: '', keyOptional: true },
];

export const presetById = (id: string) => PRESETS.find((p) => p.id === id);
