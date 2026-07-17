# pi-provider-options

General provider-specific settings for [pi](https://pi.dev), using a provider-keyed JSON config.

This is the generalized version of the `pi-codex-fast` pattern: for supported built-in APIs, it wraps Pi's native provider streamer and passes provider-specific options before the request is built. That is the reliable path for settings Pi itself understands, such as OpenAI/Codex `serviceTier` cost accounting.

## Install / try

From this checkout:

```bash
pi -e ./pi-provider-options
```

Or copy the directory to `~/.pi/agent/extensions/pi-provider-options` and use `/reload`.

## Config

Global config:

```text
~/.pi/agent/provider-options.json
```

Project override:

```text
<repo>/.pi/provider-options.json
```

CI/one-off provider-options override:

```bash
pi -e ./pi-provider-options --provider-options='{"openai-codex":{"service_tier":"fast"}}' --print "..."
pi -e ./pi-provider-options --provider-options=./ci-provider-options.json --print "..."
```

Persistent service-tier selection at startup:

```bash
pi -e ./pi-provider-options --fast
pi -e ./pi-provider-options --service-tier=fast
pi -e ./pi-provider-options --service-tier=default
```

`--fast` is shorthand for `--service-tier=fast`. `--service-tier` accepts only `fast` or `default`; when both flags are present, `--service-tier` wins. The startup flag updates the selected `openai` or `openai-codex` provider entry in the global `~/.pi/agent/provider-options.json`, enables it, and preserves unrelated settings. A project config can still override the persisted global value.

`--provider-options` takes precedence over project/global config files. Inline JSON is read-only for `/provider-options rule`; passing a file path keeps that selected config writable. `/fast`, `--fast`, and `--service-tier` always persist to the global config.

Default config:

```json
{
  "openai-codex": {
    "_enabled": false,
    "_apis": ["openai-codex-responses"],
    "service_tier": "fast"
  }
}
```

Enable the example with:

```text
/provider-options rule openai-codex on
```

## Provider-keyed shape

Each top-level key is a provider name. Non-underscore fields inside that object are provider settings:

```json
{
  "openai-codex": {
    "service_tier": "fast"
  },
  "anthropic": {
    "thinkingDisplay": "omitted"
  },
  "openrouter": {
    "provider": { "allow_fallbacks": false }
  }
}
```

The extension routes those provider-facing keys internally:

- known Pi-native options go through Pi's native option path;
- unknown keys go to the final provider request payload;
- model metadata keys update Pi's selected model metadata and are not sent to the provider.

Underscore fields are extension metadata:

- `_enabled`: enable/disable this provider entry; default `true`.
- `_apis`: optional API globs, e.g. `openai-codex-responses`, `anthropic-messages`.
- `_models`: optional bare model IDs or `provider/model` globs, e.g. `gpt-5.5`, `openai-codex/*`.
- `_name`: optional rule name used in status/commands.

Glob matching is case-insensitive and supports `*`.

## Model metadata fields

These keys are not sent to the provider. They update Pi's selected model metadata, so the CLI status/context display and context budgeting see the override:

- `model_context_window`, `modelContextWindow`, `context_window`, `contextWindow` → `model.contextWindow`
- `model_max_output_tokens`, `modelMaxOutputTokens`, `model_max_tokens`, `modelMaxTokens`, `max_tokens`, `maxTokens` → `model.maxTokens`

## Codex-style `service_tier`

For `openai` and `openai-codex`, this extension understands the Codex TOML-style key and the camelCase `serviceTier` spelling:

```json
{
  "openai-codex": {
    "service_tier": "fast"
  }
}
```

It maps that to Pi's native cost-aware option:

```ts
{ serviceTier: "priority" }
```

and mirrors the final request payload field as:

```json
{ "service_tier": "priority" }
```

You can also use Pi's native spelling directly, including `"fast"` as an alias:

```json
{
  "openai-codex": {
    "serviceTier": "fast"
  }
}
```

## Supported native option wrappers

Native provider options are supported for:

- `anthropic-messages`
- `azure-openai-responses`
- `google-generative-ai`
- `google-vertex`
- `mistral-conversations`
- `openai-codex-responses`
- `openai-completions`
- `openai-responses`

If no native option rule matches, the wrapper falls through to Pi's native simple streamer unchanged.

When `openai-codex.service_tier` is `fast`, the extension also shows `⚡︎ Fast` in Pi's extension status area using a text-style lightning character.

## Commands

```text
/fast
/fast on
/fast off
/fast status
/provider-options status
/provider-options reload
/provider-options rule <provider-or-rule-name> on
/provider-options rule <provider-or-rule-name> off
```

In the interactive TUI, `/fast` reads the selected `openai` or `openai-codex` provider's global `service_tier` value and toggles it between `"fast"` and `"default"`. `/fast on` and `/fast off` set those values explicitly, while `/fast status` reports the persisted state. The command supports current OpenAI models, including GPT-5.6 variants, and preserves unrelated global settings.

The command is hidden from interactive slash-command autocomplete only when the selected model is not provided by `openai` or `openai-codex`.

## Examples

### Codex priority / fast tier

```json
{
  "openai-codex": {
    "_apis": ["openai-codex-responses"],
    "_models": ["gpt-5.5"],
    "service_tier": "fast",
    "model_context_window": 272000
  }
}
```

### Anthropic thinking display

```json
{
  "anthropic": {
    "_apis": ["anthropic-messages"],
    "_models": ["claude-*"],
    "thinkingDisplay": "omitted"
  }
}
```

### OpenRouter routing

```json
{
  "openrouter": {
    "provider": { "allow_fallbacks": false }
  }
}
```

## Compatibility notes

This extension overrides Pi's API stream handlers for the supported native APIs above. If another extension also overrides one of those API handlers, whichever extension loads last wins.
