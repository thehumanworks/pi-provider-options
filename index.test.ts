import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AuthStorage, createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  _test,
  default as providerOptionsExtension,
  applyPayloadPatch,
  buildProviderOptions,
  collectPatches,
  deepMerge,
  matchesRule,
  isFastCommandModel,
  isFastModeConfig,
  normalizeConfig,
  parseProviderOptionsFlag,
  parseServiceTierFlag,
  providerEntryToRule,
  readJson,
  resolveConfig,
  updateFastModeConfig,
  updateGlobalServiceTier,
  wildcardMatch,
  type ProviderOptionsConfig,
} from "./index.js";

function model(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "gpt-5.5",
    name: "GPT 5.5",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://example.test",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    contextWindow: 128000,
    maxTokens: 64000,
    ...overrides,
  };
}

describe("matching", () => {
  test("wildcardMatch supports exact and star patterns case-insensitively", () => {
    expect(wildcardMatch("openai-*", "openai-codex")).toBe(true);
    expect(wildcardMatch("OPENAI-CODEX", "openai-codex")).toBe(true);
    expect(wildcardMatch("anthropic", "openai-codex")).toBe(false);
  });

  test("matches provider, api, bare model, and provider-qualified model", () => {
    const m = model();
    expect(matchesRule({ name: "r", providers: ["openai-*"], apis: ["*-responses"], models: ["gpt-5.*"] }, m)).toBe(true);
    expect(matchesRule({ name: "r", models: ["openai-codex/gpt-5.5"] }, m)).toBe(true);
    expect(matchesRule({ name: "r", enabled: false, models: ["*"] }, m)).toBe(false);
    expect(matchesRule({ name: "r", providers: ["anthropic"] }, m)).toBe(false);
  });

  test("isFastCommandModel allows all openai and openai-codex models", () => {
    expect(isFastCommandModel(model({ id: "gpt-5.5" }))).toBe(true);
    expect(isFastCommandModel(model({ id: "gpt-5.6-sol" }))).toBe(true);
    expect(isFastCommandModel(model({ provider: "openai", api: "openai-responses", id: "gpt-5.6" }))).toBe(true);
    expect(isFastCommandModel(model({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-6" }))).toBe(false);
  });
});

describe("config and patches", () => {
  test("parseProviderOptionsFlag accepts inline JSON objects and file paths", () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-flag-"));
    try {
      const file = join(tmp, "ci-provider-options.json");
      writeFileSync(file, JSON.stringify({ anthropic: { thinkingDisplay: "omitted" } }), "utf8");

      expect(parseProviderOptionsFlag('{"openai-codex":{"service_tier":"fast"}}', tmp)).toMatchObject({
        path: "--provider-options",
        source: "flag-inline",
        writable: false,
        value: { "openai-codex": { service_tier: "fast" } },
      });
      expect(parseProviderOptionsFlag("ci-provider-options.json", tmp)).toMatchObject({
        path: file,
        source: "flag-file",
        writable: true,
        value: { anthropic: { thinkingDisplay: "omitted" } },
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveConfig gives --provider-options precedence over project and global config files", () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-precedence-"));
    try {
      const cwd = join(tmp, "repo");
      const agentDir = join(tmp, "agent");
      mkdirSync(join(cwd, ".pi"), { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "provider-options.json"), JSON.stringify({ anthropic: { thinkingDisplay: "omitted" } }), { encoding: "utf8", flag: "w" });
      writeFileSync(join(cwd, ".pi", "provider-options.json"), JSON.stringify({ openrouter: { provider: { allow_fallbacks: false } } }), { encoding: "utf8", flag: "w" });

      const resolved = resolveConfig(cwd, agentDir, '{"openai-codex":{"service_tier":"fast"}}');
      expect(resolved.source).toBe("flag-inline");
      expect(resolved.writable).toBe(false);
      expect(resolved.path).toBe("--provider-options");
      expect(resolved.rules.map((rule) => rule.name)).toEqual(["openai-codex"]);
      expect(collectPatches(resolved, model()).options).toMatchObject({ serviceTier: "priority" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveConfig reads --provider-options file and does not fall back to defaults for empty CI config", () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-file-"));
    try {
      const emptyFile = join(tmp, "empty.json");
      writeFileSync(emptyFile, "{}", "utf8");
      const empty = resolveConfig(tmp, join(tmp, "agent"), emptyFile);
      expect(empty).toMatchObject({ path: emptyFile, source: "flag-file", writable: true, rules: [] });

      const configFile = join(tmp, "ci.json");
      writeFileSync(configFile, JSON.stringify({ "openai-codex": { service_tier: "fast" } }), "utf8");
      const resolved = resolveConfig(tmp, join(tmp, "agent"), configFile);
      expect(resolved.source).toBe("flag-file");
      expect(resolved.writable).toBe(true);
      expect(collectPatches(resolved, model()).payload).toEqual({ service_tier: "priority" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("normalizeConfig supports provider-keyed config and legacy rules", () => {
    const cfg = normalizeConfig({
      "openai-codex": { _models: ["gpt-5.5"], service_tier: "fast" },
      rules: [
        { name: "", options: { a: 1 } },
        { name: "ok", options: { serviceTier: "priority" }, payload: { service_tier: "priority" } },
      ],
    });
    expect(cfg.rules.map((rule: { name: string }) => rule.name)).toEqual(["openai-codex", "ok"]);
    expect(cfg.rules[0]?.options).toMatchObject({ serviceTier: "priority" });
    expect(cfg.rules[0]?.payload).toEqual({ service_tier: "priority" });
  });

  test("deepMerge recursively merges objects and replaces arrays", () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, arr: [1] }, { a: { b: 3 }, arr: [2, 3] })).toEqual({
      a: { b: 3, c: 2 },
      arr: [2, 3],
    });
  });

  test("collectPatches merges matching rule options and payloads in order", () => {
    const cfg: ProviderOptionsConfig = {
      rules: [
        { name: "base", providers: ["openai-codex"], options: { headers: { "x-a": "1" } }, payload: { service_tier: "priority" } },
        { name: "override", models: ["gpt-5.5"], options: { headers: { "x-b": "2" }, serviceTier: "priority" } },
        { name: "disabled", enabled: false, options: { serviceTier: "default" } },
      ],
    };
    const patches = collectPatches({ rules: cfg.rules! }, model());
    expect(patches.ruleNames).toEqual(["base", "override"]);
    expect(patches.options).toEqual({ headers: { "x-a": "1", "x-b": "2" }, serviceTier: "priority" });
    expect(patches.payload).toEqual({ service_tier: "priority" });
    expect(patches.modelMetadata).toEqual({});
  });

  test("applyPayloadPatch merges object payloads only", () => {
    expect(applyPayloadPatch({ model: "x", nested: { a: 1 } }, { nested: { b: 2 } })).toEqual({
      model: "x",
      nested: { a: 1, b: 2 },
    });
    expect(applyPayloadPatch("not-object", { a: 1 })).toBe("not-object");
  });

  test("service-tier flag parser accepts only fast and default", () => {
    expect(parseServiceTierFlag("fast")).toBe("fast");
    expect(parseServiceTierFlag(" DEFAULT ")).toBe("default");
    expect(parseServiceTierFlag("priority")).toBeUndefined();
    expect(parseServiceTierFlag(true)).toBeUndefined();
  });

  test("updateFastModeConfig toggles the Codex service tier between fast and default", () => {
    expect(updateFastModeConfig(undefined, true)).toEqual({
      "openai-codex": {
        _apis: ["openai-codex-responses"],
        _enabled: true,
        service_tier: "fast",
      },
    });

    expect(updateFastModeConfig({
      "openai-codex": { _enabled: false, model_context_window: 272000, serviceTier: "priority" },
    }, true)).toEqual({
      "openai-codex": { _enabled: true, model_context_window: 272000, service_tier: "fast" },
    });

    expect(updateFastModeConfig({
      "openai-codex": { _enabled: true, model_context_window: 272000, service_tier: "fast" },
    }, false)).toEqual({
      "openai-codex": { _enabled: true, model_context_window: 272000, service_tier: "default" },
    });

    expect(updateFastModeConfig({
      "openai-codex": { _enabled: true, _models: ["gpt-5.5"], service_tier: "fast" },
      anthropic: { thinkingDisplay: "omitted" },
    }, false, "openai-codex", "gpt-5.6-sol")).toEqual({
      "openai-codex": { _enabled: true, _models: ["gpt-5.5", "gpt-5.6-sol"], service_tier: "default" },
      anthropic: { thinkingDisplay: "omitted" },
    });

    expect(updateFastModeConfig({}, true, "openai", "gpt-5.6")).toEqual({
      openai: {
        _apis: ["openai-responses"],
        _enabled: true,
        service_tier: "fast",
      },
    });
  });

  test("updateGlobalServiceTier preserves unrelated global settings", () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-global-tier-"));
    try {
      writeFileSync(join(tmp, "provider-options.json"), JSON.stringify({
        "openai-codex": { _models: ["gpt-5.5"], service_tier: "fast", model_context_window: 272000 },
        anthropic: { thinkingDisplay: "omitted" },
      }), "utf8");

      const path = updateGlobalServiceTier("default", tmp);
      expect(path).toBe(join(tmp, "provider-options.json"));
      expect(readJson(path)).toEqual({
        "openai-codex": { _models: ["gpt-5.5"], service_tier: "default", model_context_window: 272000, _enabled: true },
        anthropic: { thinkingDisplay: "omitted" },
      });
      expect(isFastModeConfig(readJson(path))).toBe(false);

      updateGlobalServiceTier("fast", tmp);
      expect(isFastModeConfig(readJson(path))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("extension runtime integration", () => {
  async function createSessionWithFlags(
    flags: Map<string, boolean | string>,
    cwd: string,
    agentDir: string,
    selectedModel: Model<Api> = model(),
  ) {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      authStorage: AuthStorage.inMemory(),
      extensionFlagValues: flags,
      resourceLoaderOptions: {
        extensionFactories: [providerOptionsExtension],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    expect(services.diagnostics).toEqual([]);
    const created = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(cwd),
      model: selectedModel,
      thinkingLevel: "medium",
      noTools: "all",
    });
    await created.session.bindExtensions({});
    return created.session;
  }

  test("end-to-end runtime applies inline --provider-options JSON before provider requests", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-e2e-inline-"));
    try {
      const payload = { model: "gpt-5.5", input: "hello" };
      const session = await createSessionWithFlags(new Map([["provider-options", '{"openai-codex":{"service_tier":"fast"}}']]), tmp, join(tmp, "agent"));
      const patched = await session.extensionRunner.emitBeforeProviderRequest(payload);
      expect(patched).toEqual({ model: "gpt-5.5", input: "hello", service_tier: "priority" });
      expect(session.extensionRunner.getFlags().get("provider-options")?.type).toBe("string");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("end-to-end runtime applies file --provider-options JSON before provider requests", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-e2e-file-"));
    try {
      const configFile = join(tmp, "ci-provider-options.json");
      writeFileSync(configFile, JSON.stringify({ "openai-codex": { service_tier: "fast" } }), "utf8");
      const session = await createSessionWithFlags(new Map([["provider-options", configFile]]), tmp, join(tmp, "agent"));
      const patched = await session.extensionRunner.emitBeforeProviderRequest({ model: "gpt-5.5" });
      expect(patched).toEqual({ model: "gpt-5.5", service_tier: "priority" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("--service-tier persists the requested startup tier in the global config", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-e2e-service-tier-"));
    const agentDir = join(tmp, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "provider-options.json"), JSON.stringify({
        "openai-codex": { service_tier: "fast", model_context_window: 272000 },
        anthropic: { thinkingDisplay: "omitted" },
      }), "utf8");

      const session = await createSessionWithFlags(new Map([["service-tier", "default"]]), tmp, agentDir);
      expect(session.extensionRunner.getFlags().get("service-tier")?.type).toBe("string");
      expect(readJson(join(agentDir, "provider-options.json"))).toEqual({
        "openai-codex": { service_tier: "default", model_context_window: 272000, _enabled: true },
        anthropic: { thinkingDisplay: "omitted" },
      });
      expect(await session.extensionRunner.emitBeforeProviderRequest({ model: "gpt-5.5" })).toEqual({
        model: "gpt-5.5",
        service_tier: "default",
      });
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("--fast enables fast tier at startup for the selected OpenAI model", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-e2e-fast-flag-"));
    const agentDir = join(tmp, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const selectedModel = model({ id: "gpt-5.6-sol" });
      const session = await createSessionWithFlags(new Map([["fast", true]]), tmp, agentDir, selectedModel);
      expect(session.extensionRunner.getFlags().get("fast")?.type).toBe("boolean");
      expect(isFastModeConfig(readJson(join(agentDir, "provider-options.json")))).toBe(true);
      expect(await session.extensionRunner.emitBeforeProviderRequest({ model: "gpt-5.6-sol" })).toMatchObject({
        service_tier: "priority",
      });
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("/fast toggles GPT-5.6 between fast and default in the global config", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "provider-options-e2e-fast-command-"));
    const agentDir = join(tmp, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "provider-options.json"), JSON.stringify({
        "openai-codex": {
          _apis: ["openai-codex-responses"],
          _models: ["gpt-5.4", "gpt-5.5"],
          _enabled: true,
          service_tier: "default",
        },
      }), "utf8");
      const selectedModel = model({ id: "gpt-5.6-sol" });
      const session = await createSessionWithFlags(new Map(), tmp, agentDir, selectedModel);
      const command = session.extensionRunner.getCommand("fast");
      expect(command).toBeDefined();

      await command!.handler("", session.extensionRunner.createCommandContext());
      expect(readJson(join(agentDir, "provider-options.json"))).toMatchObject({
        "openai-codex": {
          _models: ["gpt-5.4", "gpt-5.5", "gpt-5.6-sol"],
          service_tier: "fast",
        },
      });

      await command!.handler("", session.extensionRunner.createCommandContext());
      expect(readJson(join(agentDir, "provider-options.json"))).toMatchObject({
        "openai-codex": { _enabled: true, service_tier: "default" },
      });
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("native provider options", () => {
  test("buildProviderOptions preserves simple options and adds codex serviceTier", () => {
    const signal = new AbortController().signal;
    const opts: SimpleStreamOptions = {
      temperature: 0.2,
      maxTokens: 123,
      signal,
      reasoning: "high",
      headers: { existing: "1" },
    };
    const built = buildProviderOptions("openai-codex-responses", model(), opts, {
      serviceTier: "priority",
      headers: { added: "2" },
    });
    expect(built.temperature).toBe(0.2);
    expect(built.maxTokens).toBe(123);
    expect(built.signal).toBe(signal);
    expect(built.reasoningEffort).toBe("high");
    expect(built.serviceTier).toBe("priority");
    expect(built.headers).toEqual({ existing: "1", added: "2" });
  });

  test("providerEntryToRule maps Codex TOML-style service_tier fast to Pi priority option", () => {
    const rule = providerEntryToRule("openai-codex", {
      _enabled: false,
      _models: ["gpt-5.5"],
      service_tier: "fast",
    });
    expect(rule?.enabled).toBe(false);
    expect(rule?.providers).toEqual(["openai-codex"]);
    expect(rule?.options).toMatchObject({ serviceTier: "priority" });
    expect(rule?.payload).toEqual({ service_tier: "priority" });
  });

  test("providerEntryToRule maps model_context_window to model metadata, not provider options", () => {
    const rule = providerEntryToRule("openai-codex", {
      _models: ["gpt-5.5"],
      model_context_window: 272000,
      modelContextWindow: 300000,
      service_tier: "fast",
    });
    expect(rule?.modelMetadata).toEqual({ contextWindow: 300000 });
    expect(rule?.options).not.toHaveProperty("model_context_window");
    expect(rule?.options).not.toHaveProperty("modelContextWindow");
  });

  test("statusText displays text-style lightning Fast for configured openai-codex fast tier", () => {
    const cfg = normalizeConfig({
      "openai-codex": { _models: ["gpt-5.5"], service_tier: "fast" },
    });
    expect(_test.statusText({ path: "test", writable: true, source: "config-file", ...cfg }, model())).toBe("⚡︎ Fast");

    const camel = providerEntryToRule("openai-codex", { serviceTier: "fast" });
    expect(camel?.options?.serviceTier).toBe("priority");
    expect(camel?.payload).toEqual({ service_tier: "priority" });
  });

  test("statusText includes active model metadata customisations alongside Fast", () => {
    const cfg = normalizeConfig({
      "openai-codex": {
        _models: ["gpt-5.5"],
        service_tier: "fast",
        model_context_window: 272000,
        model_max_tokens: 96000,
      },
    });
    expect(_test.statusText({ path: "test", writable: true, source: "config-file", ...cfg }, model())).toBe("⚡︎ Fast ctx:272k max:96k");
  });

  test("statusText displays non-fast openai-codex service tiers explicitly", () => {
    const cfg = normalizeConfig({
      "openai-codex": { _models: ["gpt-5.5"], service_tier: "flex" },
    });
    expect(_test.statusText({ path: "test", writable: true, source: "config-file", ...cfg }, model())).toBe("tier:flex");
  });

  test("default config ships a disabled provider-keyed codex example", () => {
    const cfg = normalizeConfig(_test.DEFAULT_CONFIG);
    expect(cfg.rules[0]?.name).toBe("openai-codex");
    expect(cfg.rules[0]?.enabled).toBe(false);
    expect(cfg.rules[0]?.options).toMatchObject({ serviceTier: "priority" });
  });
});
