import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  clampThinkingLevel,
  streamAnthropic,
  streamAzureOpenAIResponses,
  streamGoogle,
  streamGoogleVertex,
  streamMistral,
  streamOpenAICodexResponses,
  streamOpenAICompletions,
  streamOpenAIResponses,
  streamSimpleAnthropic,
  streamSimpleAzureOpenAIResponses,
  streamSimpleGoogle,
  streamSimpleGoogleVertex,
  streamSimpleMistral,
  streamSimpleOpenAICodexResponses,
  streamSimpleOpenAICompletions,
  streamSimpleOpenAIResponses,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type StreamOptions,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface ProviderOptionRule {
  name: string;
  enabled?: boolean;
  /** Provider names/globs, e.g. ["openai-codex", "github-copilot"]. Omit for any. */
  providers?: string[];
  /** API names/globs, e.g. ["openai-codex-responses"]. Omit for any. */
  apis?: string[];
  /** Model ids or provider/model refs/globs, e.g. ["gpt-5.5", "openai-codex/*"]. Omit for any. */
  models?: string[];
  /** Native Pi provider options computed from provider-facing config keys. */
  options?: JsonObject;
  /** Final provider payload patch computed from provider-facing config keys. */
  payload?: JsonObject;
  /** Pi model-registry metadata overrides, applied before status/context budgeting reads the model. */
  modelMetadata?: ModelMetadataPatch;
}

export interface ModelMetadataPatch {
  contextWindow?: number;
  maxTokens?: number;
}

export interface ProviderOptionsConfig {
  rules?: ProviderOptionRule[];
  [provider: string]: unknown;
}

const CONFIG_METADATA_KEYS = new Set(["rules", "$schema"]);
const PROVIDER_METADATA_KEYS = new Set([
  "_enabled",
  "_apis",
  "_models",
  "_name",
]);

const MODEL_METADATA_ALIASES: Record<string, keyof ModelMetadataPatch> = {
  contextWindow: "contextWindow",
  context_window: "contextWindow",
  modelContextWindow: "contextWindow",
  model_context_window: "contextWindow",
  maxTokens: "maxTokens",
  max_tokens: "maxTokens",
  modelMaxTokens: "maxTokens",
  model_max_tokens: "maxTokens",
  modelMaxOutputTokens: "maxTokens",
  model_max_output_tokens: "maxTokens",
};

export interface ResolvedConfig {
  path: string;
  rules: ProviderOptionRule[];
  writable: boolean;
  source: "config-file" | "flag-inline" | "flag-file";
}

export interface CollectedPatches {
  ruleNames: string[];
  options: JsonObject;
  payload: JsonObject;
  modelMetadata: ModelMetadataPatch;
}

const PACKAGE_NAME = "pi-provider-options";
const CONFIG_BASENAME = "provider-options.json";
const FLAG_NAME = "provider-options";
const FAST_FLAG_NAME = "fast";
const SERVICE_TIER_FLAG_NAME = "service-tier";
const STATUS_KEY = PACKAGE_NAME;
const DEFAULT_FAST_COMMAND_PROVIDER = "openai-codex";
const FAST_COMMAND_PROVIDERS = {
  openai: "openai-responses",
  "openai-codex": "openai-codex-responses",
} as const;
export type FastCommandProvider = keyof typeof FAST_COMMAND_PROVIDERS;
export type ServiceTierFlag = "fast" | "default";

export const SUPPORTED_NATIVE_APIS = [
  "anthropic-messages",
  "azure-openai-responses",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
] as const;

export const DEFAULT_CONFIG: ProviderOptionsConfig = {
  "openai-codex": {
    _enabled: false,
    _apis: ["openai-codex-responses"],
    service_tier: "fast",
  },
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asJsonObject(value: unknown): JsonObject | undefined {
  return isRecord(value) ? (value as JsonObject) : undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const normalized = item.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizeRule(value: unknown): ProviderOptionRule | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) return undefined;
  const options = asJsonObject(value.options);
  const providerOptions = asJsonObject(value.providerOptions);
  const payload = asJsonObject(value.payload);
  return {
    name: value.name.trim(),
    enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
    providers: normalizeStringArray(value.providers),
    apis: normalizeStringArray(value.apis),
    models: normalizeStringArray(value.models),
    ...(options ? { options } : {}),
    ...(providerOptions ? { providerOptions } : {}),
    ...(payload ? { payload } : {}),
  };
}

function normalizeCodexStyleServiceTier(value: JsonValue): JsonValue {
  // ~/.codex/config.toml uses service_tier = "fast". Pi/OpenAI provider code expects
  // the request value used by the Responses API; priority is the fast tier there.
  return value === "fast" ? "priority" : value;
}

function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

const NATIVE_OPTION_KEYS = new Set([
  "apiKey",
  "headers",
  "metadata",
  "temperature",
  "maxTokens",
  "timeoutMs",
  "maxRetries",
  "maxRetryDelayMs",
  "cacheRetention",
  "transport",
  "sessionId",
  "serviceTier",
  "reasoningEffort",
  "reasoningSummary",
  "textVerbosity",
  "toolChoice",
  "thinkingDisplay",
  "thinkingEnabled",
  "thinkingBudgetTokens",
  "interleavedThinking",
  "effort",
  "thinking",
  "promptMode",
  "azureApiVersion",
  "azureResourceName",
  "azureBaseUrl",
  "azureDeploymentName",
  "project",
  "location",
]);

function splitProviderEntry(provider: string, entry: Record<string, unknown>): { options: JsonObject; payload: JsonObject; modelMetadata: ModelMetadataPatch } {
  let options: JsonObject = {};
  let payload: JsonObject = {};
  const modelMetadata: ModelMetadataPatch = {};

  for (const [key, value] of Object.entries(entry)) {
    if (PROVIDER_METADATA_KEYS.has(key)) continue;

    const metadataKey = MODEL_METADATA_ALIASES[key];
    if (metadataKey) {
      const parsed = readPositiveInteger(value);
      if (parsed !== undefined) modelMetadata[metadataKey] = parsed;
      continue;
    }

    // Codex/OpenAI accepts service tier as provider-facing service_tier, while Pi's
    // cost-aware native option is serviceTier. Users only configure service_tier/serviceTier;
    // the extension routes it to both places.
    if ((provider === "openai" || provider === "openai-codex") && (key === "service_tier" || key === "serviceTier")) {
      const normalized = normalizeCodexStyleServiceTier(value as JsonValue);
      options.serviceTier = normalized;
      payload.service_tier = normalized;
      continue;
    }

    if (NATIVE_OPTION_KEYS.has(key)) {
      options[key] = value as JsonValue;
    } else {
      payload[key] = value as JsonValue;
    }
  }

  return { options, payload, modelMetadata };
}

export function providerEntryToRule(provider: string, value: unknown): ProviderOptionRule | undefined {
  if (!isRecord(value)) return undefined;
  const { options, payload, modelMetadata } = splitProviderEntry(provider, value);
  if (!hasKeys(options) && !hasKeys(payload) && Object.keys(modelMetadata).length === 0) return undefined;
  return {
    name: typeof value._name === "string" && value._name.trim() ? value._name.trim() : provider,
    enabled: typeof value._enabled === "boolean" ? value._enabled : undefined,
    providers: [provider],
    apis: normalizeStringArray(value._apis),
    models: normalizeStringArray(value._models),
    ...(hasKeys(options) ? { options } : {}),
    ...(hasKeys(payload) ? { payload } : {}),
    ...(Object.keys(modelMetadata).length > 0 ? { modelMetadata } : {}),
  };
}

function providerEntriesToRules(value: Record<string, unknown>): ProviderOptionRule[] {
  const rules: ProviderOptionRule[] = [];
  for (const [provider, entry] of Object.entries(value)) {
    if (CONFIG_METADATA_KEYS.has(provider)) continue;
    const rule = providerEntryToRule(provider, entry);
    if (rule) rules.push(rule);
  }
  return rules;
}

export function normalizeConfig(value: unknown, fallback: ProviderOptionsConfig = DEFAULT_CONFIG): Required<Pick<ProviderOptionsConfig, "rules">> {
  const fallbackRecord = isRecord(fallback) ? fallback : DEFAULT_CONFIG;
  const fallbackRules = [
    ...providerEntriesToRules(fallbackRecord),
    ...(Array.isArray(fallbackRecord.rules)
      ? fallbackRecord.rules.map(normalizeRule).filter((rule): rule is ProviderOptionRule => rule !== undefined)
      : []),
  ];
  if (!isRecord(value)) return { rules: fallbackRules };
  const providerRules = providerEntriesToRules(value);
  const explicitRules = Array.isArray(value.rules)
    ? value.rules.map(normalizeRule).filter((rule): rule is ProviderOptionRule => rule !== undefined)
    : [];
  const rules = providerRules.length || explicitRules.length ? [...providerRules, ...explicitRules] : fallbackRules;
  return { rules };
}

export function globalConfigPath(agentDir = getAgentDir(), home = homedir()): string {
  const globalRoot = agentDir || join(home, ".pi", "agent");
  return join(globalRoot, CONFIG_BASENAME);
}

export function configPaths(cwd: string, agentDir = getAgentDir(), home = homedir()): { project: string; global: string } {
  return {
    project: join(cwd, ".pi", CONFIG_BASENAME),
    global: globalConfigPath(agentDir, home),
  };
}

export function parseServiceTierFlag(value: unknown): ServiceTierFlag | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "fast" || normalized === "default" ? normalized : undefined;
}

export function readJson(path: string): unknown | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[${PACKAGE_NAME}] Failed to read ${path}: ${message}`);
    return undefined;
  }
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function ensureConfigFile(projectPath: string, globalPath: string): void {
  if (existsSync(projectPath) || existsSync(globalPath)) return;
  writeJson(globalPath, DEFAULT_CONFIG);
}

export function parseProviderOptionsFlag(flagValue: unknown, cwd: string): { value: unknown; path: string; source: "flag-inline" | "flag-file"; writable: boolean } | undefined {
  if (typeof flagValue !== "string" || !flagValue.trim()) return undefined;
  const raw = flagValue.trim();
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const value = JSON.parse(raw) as unknown;
      if (!isRecord(value)) {
        console.warn(`[${PACKAGE_NAME}] --${FLAG_NAME} inline JSON must be an object`);
        return { value: {}, path: `--${FLAG_NAME}`, source: "flag-inline", writable: false };
      }
      return { value, path: `--${FLAG_NAME}`, source: "flag-inline", writable: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[${PACKAGE_NAME}] Failed to parse --${FLAG_NAME} inline JSON: ${message}`);
      return { value: {}, path: `--${FLAG_NAME}`, source: "flag-inline", writable: false };
    }
  }

  const path = isAbsolute(raw) ? raw : resolve(cwd, raw);
  const value = readJson(path);
  return { value: isRecord(value) ? value : {}, path, source: "flag-file", writable: true };
}

export function resolveConfig(cwd: string, agentDir = getAgentDir(), flagValue?: unknown): ResolvedConfig {
  const flagConfig = parseProviderOptionsFlag(flagValue, cwd);
  if (flagConfig) {
    return {
      path: flagConfig.path,
      rules: normalizeConfig(flagConfig.value, {}).rules,
      writable: flagConfig.writable,
      source: flagConfig.source,
    };
  }

  const paths = configPaths(cwd, agentDir);
  ensureConfigFile(paths.project, paths.global);

  const globalConfig = normalizeConfig(readJson(paths.global), DEFAULT_CONFIG);
  const projectExists = existsSync(paths.project);
  const projectConfig = projectExists ? normalizeConfig(readJson(paths.project), globalConfig) : globalConfig;

  return {
    path: projectExists ? paths.project : paths.global,
    rules: projectConfig.rules,
    writable: true,
    source: "config-file",
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

export function wildcardMatch(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.trim().toLowerCase();
  const normalizedValue = value.trim().toLowerCase();
  if (normalizedPattern === "*") return true;
  const regex = new RegExp(`^${escapeRegExp(normalizedPattern).replace(/\*/g, ".*")}$`, "i");
  return regex.test(normalizedValue);
}

function matchesAny(patterns: readonly string[] | undefined, values: readonly string[]): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((pattern) => values.some((value) => wildcardMatch(pattern, value)));
}

export function matchesRule(rule: ProviderOptionRule, model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined): boolean {
  if (!model) return false;
  if (rule.enabled === false) return false;
  const fullModel = `${model.provider}/${model.id}`;
  return (
    matchesAny(rule.providers, [model.provider]) &&
    matchesAny(rule.apis, [model.api]) &&
    matchesAny(rule.models, [model.id, fullModel])
  );
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (!isRecord(base) || !isRecord(patch) || Array.isArray(base) || Array.isArray(patch)) {
    return patch as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = deepMerge(out[key], value);
  }
  return out as T;
}

function hasKeys(value: JsonObject): boolean {
  return Object.keys(value).length > 0;
}

export function collectPatches(
  config: Pick<ResolvedConfig, "rules">,
  model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
): CollectedPatches {
  if (!model) return { ruleNames: [], options: {}, payload: {}, modelMetadata: {} };
  let options: JsonObject = {};
  let payload: JsonObject = {};
  let modelMetadata: ModelMetadataPatch = {};
  const ruleNames: string[] = [];
  for (const rule of config.rules) {
    if (!matchesRule(rule, model)) continue;
    const nativeOptions = rule.options;
    if (nativeOptions || rule.payload || rule.modelMetadata) ruleNames.push(rule.name);
    if (nativeOptions) options = deepMerge(options, nativeOptions);
    if (rule.payload) payload = deepMerge(payload, rule.payload);
    if (rule.modelMetadata) modelMetadata = { ...modelMetadata, ...rule.modelMetadata };
  }
  return { ruleNames, options, payload, modelMetadata };
}

export function applyPayloadPatch(payload: unknown, patch: JsonObject): unknown {
  if (!hasKeys(patch)) return payload;
  if (!isRecord(payload) || Array.isArray(payload)) return payload;
  return deepMerge(payload as JsonObject, patch);
}

function defaultMaxTokens(model: Pick<Model<Api>, "maxTokens">): number | undefined {
  return model.maxTokens > 0 ? model.maxTokens : undefined;
}

function baseProviderOptions(model: Pick<Model<Api>, "maxTokens">, options: SimpleStreamOptions | undefined): StreamOptions {
  return {
    temperature: options?.temperature,
    maxTokens: options?.maxTokens ?? defaultMaxTokens(model),
    signal: options?.signal,
    apiKey: options?.apiKey,
    transport: options?.transport,
    cacheRetention: options?.cacheRetention,
    sessionId: options?.sessionId,
    onPayload: options?.onPayload,
    onResponse: options?.onResponse,
    headers: options?.headers,
    timeoutMs: options?.timeoutMs,
    maxRetries: options?.maxRetries,
    maxRetryDelayMs: options?.maxRetryDelayMs,
    metadata: options?.metadata,
  };
}

function clampedReasoning(model: Model<Api>, reasoning: ThinkingLevel | undefined): ModelThinkingLevel | undefined {
  return reasoning ? clampThinkingLevel(model, reasoning) : undefined;
}

function reasoningEffort(model: Model<Api>, options: SimpleStreamOptions | undefined): string | undefined {
  const clamped = clampedReasoning(model, options?.reasoning);
  return clamped === "off" ? undefined : clamped;
}

function anthropicEffort(model: Model<Api>, level: ThinkingLevel | undefined): string | undefined {
  if (!level) return undefined;
  const mapped = model.thinkingLevelMap?.[level];
  if (typeof mapped === "string") return mapped;
  switch (level) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "xhigh":
      return model.id.includes("opus-4.6") ? "max" : "xhigh";
    case "high":
    default:
      return "high";
  }
}

export function buildProviderOptions(
  api: Api,
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
  configuredOptions: JsonObject,
): StreamOptions & Record<string, unknown> {
  const base = baseProviderOptions(model, options) as StreamOptions & Record<string, unknown>;
  let native: StreamOptions & Record<string, unknown>;

  switch (api) {
    case "openai-responses":
    case "openai-codex-responses":
    case "azure-openai-responses":
      native = { ...base, reasoningEffort: reasoningEffort(model, options) };
      break;
    case "openai-completions":
      native = { ...base, reasoningEffort: reasoningEffort(model, options), toolChoice: (options as { toolChoice?: unknown } | undefined)?.toolChoice };
      break;
    case "anthropic-messages":
      native = options?.reasoning
        ? { ...base, thinkingEnabled: true, effort: anthropicEffort(model, options.reasoning) }
        : { ...base, thinkingEnabled: false };
      break;
    case "google-generative-ai":
    case "google-vertex": {
      const clamped = clampedReasoning(model, options?.reasoning);
      native = clamped && clamped !== "off"
        ? { ...base, thinking: { enabled: true, level: clamped } }
        : { ...base, thinking: { enabled: false } };
      break;
    }
    case "mistral-conversations": {
      const effort = reasoningEffort(model, options);
      native = {
        ...base,
        promptMode: model.reasoning && effort ? "reasoning" : undefined,
        reasoningEffort: model.reasoning && effort ? (model.thinkingLevelMap?.[effort as ThinkingLevel] ?? "high") : undefined,
      };
      break;
    }
    default:
      native = base;
      break;
  }

  return deepMerge(native, configuredOptions) as StreamOptions & Record<string, unknown>;
}

type NativeStreamer = (model: Model<Api>, context: Context, options?: StreamOptions & Record<string, unknown>) => AssistantMessageEventStream;
type SimpleStreamer = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

interface ApiWrapper {
  api: (typeof SUPPORTED_NATIVE_APIS)[number];
  stream: NativeStreamer;
  streamSimple: SimpleStreamer;
}

const API_WRAPPERS: ApiWrapper[] = [
  { api: "anthropic-messages", stream: streamAnthropic as NativeStreamer, streamSimple: streamSimpleAnthropic as SimpleStreamer },
  { api: "azure-openai-responses", stream: streamAzureOpenAIResponses as NativeStreamer, streamSimple: streamSimpleAzureOpenAIResponses as SimpleStreamer },
  { api: "google-generative-ai", stream: streamGoogle as NativeStreamer, streamSimple: streamSimpleGoogle as SimpleStreamer },
  { api: "google-vertex", stream: streamGoogleVertex as NativeStreamer, streamSimple: streamSimpleGoogleVertex as SimpleStreamer },
  { api: "mistral-conversations", stream: streamMistral as NativeStreamer, streamSimple: streamSimpleMistral as SimpleStreamer },
  { api: "openai-codex-responses", stream: streamOpenAICodexResponses as NativeStreamer, streamSimple: streamSimpleOpenAICodexResponses as SimpleStreamer },
  { api: "openai-completions", stream: streamOpenAICompletions as NativeStreamer, streamSimple: streamSimpleOpenAICompletions as SimpleStreamer },
  { api: "openai-responses", stream: streamOpenAIResponses as NativeStreamer, streamSimple: streamSimpleOpenAIResponses as SimpleStreamer },
];

function modelKey(model: Pick<Model<Api>, "provider" | "id"> | undefined): string {
  return model ? `${model.provider}/${model.id}` : "none";
}

function modelMetadataKey(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

interface OriginalModelMetadata {
  contextWindow: number;
  maxTokens: number;
}

function fastCommandProvider(model: Pick<Model<Api>, "provider"> | undefined): FastCommandProvider | undefined {
  if (!model || !Object.hasOwn(FAST_COMMAND_PROVIDERS, model.provider)) return undefined;
  return model.provider as FastCommandProvider;
}

export function isFastCommandModel(model: Pick<Model<Api>, "provider" | "id"> | undefined): boolean {
  return fastCommandProvider(model) !== undefined;
}

export function isFastModeConfig(raw: unknown, provider: FastCommandProvider = DEFAULT_FAST_COMMAND_PROVIDER): boolean {
  if (!isRecord(raw)) return false;
  const entry = raw[provider];
  if (!isRecord(entry) || entry._enabled === false) return false;
  const tier = entry.service_tier ?? entry.serviceTier;
  return tier === "fast" || tier === "priority";
}

function includeFilterValue(entry: JsonObject, key: "_apis" | "_models", value: string | undefined): void {
  if (!value || !Array.isArray(entry[key])) return;
  const values = normalizeStringArray(entry[key]) ?? [];
  if (!values.some((pattern) => wildcardMatch(pattern, value))) entry[key] = [...values, value];
}

export function updateFastModeConfig(
  raw: unknown,
  enabled: boolean,
  provider: FastCommandProvider = DEFAULT_FAST_COMMAND_PROVIDER,
  modelId?: string,
): JsonObject {
  const next: JsonObject = isRecord(raw) ? { ...(raw as JsonObject) } : {};
  const existing = isRecord(next[provider]) ? { ...(next[provider] as JsonObject) } : undefined;
  const entry = existing ?? { _apis: [FAST_COMMAND_PROVIDERS[provider]] };

  includeFilterValue(entry, "_apis", FAST_COMMAND_PROVIDERS[provider]);
  includeFilterValue(entry, "_models", modelId);
  delete entry.serviceTier;
  next[provider] = {
    ...entry,
    _enabled: true,
    service_tier: enabled ? "fast" : "default",
  };
  return next;
}

export function updateGlobalServiceTier(
  tier: ServiceTierFlag,
  agentDir = getAgentDir(),
  provider: FastCommandProvider = DEFAULT_FAST_COMMAND_PROVIDER,
  modelId?: string,
): string {
  const path = globalConfigPath(agentDir);
  writeJson(path, updateFastModeConfig(readJson(path), tier === "fast", provider, modelId));
  return path;
}

function summarizePatches(patches: CollectedPatches): string {
  const optionKeys = Object.keys(patches.options);
  const payloadKeys = Object.keys(patches.payload);
  const metadataKeys = Object.keys(patches.modelMetadata);
  if (patches.ruleNames.length === 0) return "no matching rules";
  const parts = [`rules=${patches.ruleNames.join(",")}`];
  if (optionKeys.length) parts.push(`options=${optionKeys.join(",")}`);
  if (payloadKeys.length) parts.push(`payload=${payloadKeys.join(",")}`);
  if (metadataKeys.length) parts.push(`model=${metadataKeys.join(",")}`);
  return parts.join(" ");
}

function formatStatusNumber(value: number): string {
  if (value < 1000) return value.toString();
  if (value < 1000000) return `${Math.round(value / 1000)}k`;
  return `${Number.isInteger(value / 1000000) ? value / 1000000 : (value / 1000000).toFixed(1)}M`;
}

function serviceTierStatus(model: Model<Api> | undefined, patches: CollectedPatches): string | undefined {
  if (!fastCommandProvider(model)) return undefined;
  const serviceTier = patches.options.serviceTier ?? patches.options.service_tier ?? patches.payload.service_tier;
  if (serviceTier === "fast" || serviceTier === "priority") return "⚡︎ Fast";
  return typeof serviceTier === "string" && serviceTier ? `tier:${serviceTier}` : undefined;
}

function statusText(config: ResolvedConfig, model: Model<Api> | undefined): string | undefined {
  const patches = collectPatches(config, model);
  if (patches.ruleNames.length === 0) return undefined;
  const parts: string[] = [];
  const tier = serviceTierStatus(model, patches);
  if (tier) parts.push(tier);
  if (patches.modelMetadata.contextWindow !== undefined) parts.push(`ctx:${formatStatusNumber(patches.modelMetadata.contextWindow)}`);
  if (patches.modelMetadata.maxTokens !== undefined) parts.push(`max:${formatStatusNumber(patches.modelMetadata.maxTokens)}`);
  if (parts.length > 0) return parts.join(" ");
  return `opts:${patches.ruleNames.join(",")}`;
}

function commandUsage(): string {
  return "Usage: /provider-options [status|reload|rule <name> on|off]";
}

export default function providerOptionsExtension(pi: ExtensionAPI): void {
  pi.registerFlag(FLAG_NAME, {
    description: "Provider options as an inline JSON object or path to a JSON file",
    type: "string",
  });
  pi.registerFlag(FAST_FLAG_NAME, {
    description: "Start with fast service tier enabled for the selected OpenAI model",
    type: "boolean",
    default: false,
  });
  pi.registerFlag(SERVICE_TIER_FLAG_NAME, {
    description: "Set the selected OpenAI model's service tier to fast or default and persist it globally",
    type: "string",
  });

  function flagValue(): unknown {
    return pi.getFlag(FLAG_NAME);
  }

  let config = resolveConfig(process.cwd(), getAgentDir(), flagValue());
  let fastCommandEligible = false;
  let autocompleteFilterInstalled = false;
  const originalModelMetadata = new Map<string, OriginalModelMetadata>();

  function applyModelMetadataOverrides(ctx: Pick<ExtensionContext, "modelRegistry">): void {
    const models = ctx.modelRegistry.getAll();

    for (const model of models) {
      const original = originalModelMetadata.get(modelMetadataKey(model));
      if (!original) continue;
      model.contextWindow = original.contextWindow;
      model.maxTokens = original.maxTokens;
    }

    for (const model of models) {
      let patch: ModelMetadataPatch = {};
      for (const rule of config.rules) {
        if (!matchesRule(rule, model) || !rule.modelMetadata) continue;
        patch = { ...patch, ...rule.modelMetadata };
      }
      if (patch.contextWindow === undefined && patch.maxTokens === undefined) continue;

      const key = modelMetadataKey(model);
      if (!originalModelMetadata.has(key)) {
        originalModelMetadata.set(key, {
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        });
      }
      if (patch.contextWindow !== undefined) model.contextWindow = patch.contextWindow;
      if (patch.maxTokens !== undefined) model.maxTokens = patch.maxTokens;
    }
  }

  function refresh(ctx?: Pick<ExtensionContext, "cwd">): ResolvedConfig {
    config = resolveConfig(ctx?.cwd ?? process.cwd(), getAgentDir(), flagValue());
    return config;
  }

  function updateStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus(STATUS_KEY, statusText(config, ctx.model) ?? undefined);
  }

  function updateFastCommandEligibility(ctx: Pick<ExtensionContext, "model">): void {
    fastCommandEligible = isFastCommandModel(ctx.model);
  }

  function installFastAutocompleteFilter(ctx: ExtensionContext): void {
    if (autocompleteFilterInstalled || !ctx.hasUI) return;
    autocompleteFilterInstalled = true;
    ctx.ui.addAutocompleteProvider((current: AutocompleteProvider): AutocompleteProvider => ({
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
        if (!suggestions || fastCommandEligible) return suggestions;

        const currentLine = lines[cursorLine] ?? "";
        const beforeCursor = currentLine.slice(0, cursorCol);
        const completingSlashCommand = beforeCursor.startsWith("/") && !beforeCursor.includes(" ");
        if (!completingSlashCommand) return suggestions;

        const items = suggestions.items.filter((item) => item.value !== "fast" && item.label !== "fast");
        return items.length ? { ...suggestions, items } : null;
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      },
      shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
    }));
  }

  function notifyStatus(ctx: ExtensionContext): void {
    const patches = collectPatches(config, ctx.model);
    const nativeSupported = ctx.model ? (SUPPORTED_NATIVE_APIS as readonly string[]).includes(ctx.model.api) : false;
    ctx.ui.notify(
      `Provider options; ${modelKey(ctx.model)} ${ctx.model?.api ?? "no-api"}; ${summarizePatches(patches)}; native=${nativeSupported ? "yes" : "no"}; source=${config.source}; config=${config.path}`,
      patches.ruleNames.length ? "info" : "warning",
    );
  }

  function setFastMode(enabled: boolean, ctx: Pick<ExtensionContext, "cwd" | "model">): boolean {
    const provider = fastCommandProvider(ctx.model);
    if (!provider) return false;
    try {
      updateGlobalServiceTier(enabled ? "fast" : "default", getAgentDir(), provider, ctx.model?.id);
      config = resolveConfig(ctx.cwd, getAgentDir(), flagValue());
      return true;
    } catch {
      return false;
    }
  }

  function setRuleEnabled(name: string, enabled: boolean): boolean {
    if (!config.writable) return false;
    const raw = readJson(config.path);
    if (isRecord(raw) && isRecord(raw[name])) {
      writeJson(config.path, {
        ...raw,
        [name]: { ...raw[name], _enabled: enabled },
      });
      config = resolveConfig(process.cwd(), getAgentDir(), flagValue());
      return true;
    }

    const current = normalizeConfig(raw, config.source === "config-file" ? DEFAULT_CONFIG : {});
    const index = current.rules.findIndex((rule) => rule.name === name);
    if (index === -1) return false;
    const rules = current.rules.map((rule, i) => (i === index ? { ...rule, enabled } : rule));
    writeJson(config.path, { ...(isRecord(raw) ? raw : {}), rules });
    config = resolveConfig(process.cwd(), getAgentDir(), flagValue());
    return true;
  }

  for (const wrapper of API_WRAPPERS) {
    pi.registerProvider(`${PACKAGE_NAME}:${wrapper.api}`, {
      api: wrapper.api,
      streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
        const patches = collectPatches(config, model);
        if (!hasKeys(patches.options)) return wrapper.streamSimple(model, context, options);
        const providerOptions = buildProviderOptions(wrapper.api, model, options, patches.options);
        return wrapper.stream(model, context, providerOptions);
      },
    });
  }

  pi.on("before_provider_request", (event, ctx) => {
    const patches = collectPatches(config, ctx.model);
    return applyPayloadPatch(event.payload, patches.payload);
  });

  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "startup") {
      const rawServiceTier = pi.getFlag(SERVICE_TIER_FLAG_NAME);
      const serviceTier = parseServiceTierFlag(rawServiceTier);
      const startupTier = serviceTier ?? (rawServiceTier === undefined && pi.getFlag(FAST_FLAG_NAME) === true ? "fast" : undefined);
      if (rawServiceTier !== undefined && serviceTier === undefined) {
        ctx.ui.notify(`--${SERVICE_TIER_FLAG_NAME} must be fast or default`, "error");
      } else if (startupTier !== undefined) {
        const provider = fastCommandProvider(ctx.model) ?? DEFAULT_FAST_COMMAND_PROVIDER;
        const modelId = fastCommandProvider(ctx.model) ? ctx.model?.id : undefined;
        try {
          updateGlobalServiceTier(startupTier, getAgentDir(), provider, modelId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Failed to update ${globalConfigPath()}: ${message}`, "error");
        }
      }
    }

    refresh(ctx);
    installFastAutocompleteFilter(ctx);
    updateFastCommandEligibility(ctx);
    applyModelMetadataOverrides(ctx);
    updateStatus(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    updateFastCommandEligibility(ctx);
    applyModelMetadataOverrides(ctx);
    updateStatus(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.registerCommand("fast", {
    description: "Toggle fast service tier for the selected OpenAI model",
    getArgumentCompletions(prefix) {
      return ["on", "off", "status"]
        .filter((item) => item.startsWith(prefix.trim()))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      refresh(ctx);
      updateFastCommandEligibility(ctx);
      const provider = fastCommandProvider(ctx.model);
      if (!provider) {
        ctx.ui.notify(`/fast is only available for openai and openai-codex models; current model is ${modelKey(ctx.model)}`, "warning");
        return;
      }

      const action = args.trim().toLowerCase();
      const fastConfigPath = globalConfigPath();
      const currentlyFast = isFastModeConfig(readJson(fastConfigPath), provider);
      if (action === "status") {
        ctx.ui.notify(`Fast service tier is ${currentlyFast ? "ON" : "OFF"} for ${modelKey(ctx.model)}; config=${fastConfigPath}`, currentlyFast ? "info" : "warning");
        return;
      }
      if (action && action !== "on" && action !== "off") {
        ctx.ui.notify("Usage: /fast [on|off|status]", "error");
        return;
      }

      const nextEnabled = action === "on" ? true : action === "off" ? false : !currentlyFast;
      if (!setFastMode(nextEnabled, ctx)) {
        ctx.ui.notify(`/fast could not update ${fastConfigPath}`, "error");
        return;
      }
      refresh(ctx);
      applyModelMetadataOverrides(ctx);
      updateStatus(ctx);
      ctx.ui.notify(`Fast service tier ${nextEnabled ? "ON" : "OFF"} for ${modelKey(ctx.model)}; config=${fastConfigPath}`, "info");
    },
  });

  pi.registerCommand("provider-options", {
    description: "Manage provider-specific settings",
    getArgumentCompletions(prefix) {
      const parts = prefix.trim().split(/\s+/).filter(Boolean);
      const first = parts[0] ?? "";
      if (parts.length <= 1 && !prefix.endsWith(" ")) {
        return ["status", "reload", "rule"].filter((item) => item.startsWith(first)).map((value) => ({ value, label: value }));
      }
      if (parts[0] === "rule" && parts.length <= 2 && !prefix.endsWith(" ")) {
        const partial = parts[1] ?? "";
        return config.rules.filter((rule) => rule.name.startsWith(partial)).map((rule) => ({ value: rule.name, label: rule.name }));
      }
      if (parts[0] === "rule" && (parts.length <= 3 || prefix.endsWith(" "))) {
        const partial = prefix.endsWith(" ") ? "" : (parts[2] ?? "");
        return ["on", "off"].filter((item) => item.startsWith(partial)).map((value) => ({ value, label: value }));
      }
      return null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = parts[0] ?? "status";
      if (action === "status") {
        refresh(ctx);
        applyModelMetadataOverrides(ctx);
        updateStatus(ctx);
        notifyStatus(ctx);
        return;
      }
      if (action === "reload") {
        refresh(ctx);
        applyModelMetadataOverrides(ctx);
        updateStatus(ctx);
        ctx.ui.notify(`Reloaded provider options from ${config.path}`, "info");
        return;
      }
      if (action === "rule") {
        const name = parts[1];
        const enabled = parts[2];
        if (!name || (enabled !== "on" && enabled !== "off")) {
          ctx.ui.notify(commandUsage(), "error");
          return;
        }
        if (!config.writable) {
          ctx.ui.notify(`/provider-options rule cannot modify inline --${FLAG_NAME} config; pass a file path or edit ${config.path}`, "error");
          return;
        }
        if (!setRuleEnabled(name, enabled === "on")) {
          ctx.ui.notify(`No provider option rule named ${name}`, "error");
          return;
        }
        refresh(ctx);
        applyModelMetadataOverrides(ctx);
        updateStatus(ctx);
        notifyStatus(ctx);
        return;
      }
      ctx.ui.notify(commandUsage(), "error");
    },
  });
}

export const _test = {
  CONFIG_BASENAME,
  DEFAULT_CONFIG,
  SUPPORTED_NATIVE_APIS,
  applyPayloadPatch,
  buildProviderOptions,
  collectPatches,
  configPaths,
  deepMerge,
  globalConfigPath,
  isFastCommandModel,
  isFastModeConfig,
  matchesRule,
  normalizeConfig,
  normalizeRule,
  parseProviderOptionsFlag,
  parseServiceTierFlag,
  providerEntryToRule,
  resolveConfig,
  statusText,
  updateFastModeConfig,
  updateGlobalServiceTier,
  wildcardMatch,
};
