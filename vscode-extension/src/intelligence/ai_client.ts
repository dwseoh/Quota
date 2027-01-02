import type { LanguageModel } from 'ai' with { 'resolution-mode': 'import' };
import * as dotenv from 'dotenv';
import * as path from 'path';

// the extension host's working directory depends on how the editor was started
const ENV_FILE = path.join(__dirname, '../../.env');

interface Provider {
  label: string;
  keyName: string;
  defaultModel: string;
  // baseURL is set on every provider, since the sdk would otherwise take it from the environment and send the key there
  // the sdk only ships as es modules, so this commonjs build has to use import()
  load: (apiKey: string, model: string) => Promise<LanguageModel>;
}

const PROVIDERS: Record<string, Provider> = {
  gemini: {
    label: 'Gemini',
    keyName: 'GEMINI_API_KEY',
    defaultModel: 'gemini-3.5-flash-lite',
    load: async (apiKey, model) => (await import('@ai-sdk/google')).createGoogleGenerativeAI({ apiKey, baseURL: 'https://generativelanguage.googleapis.com/v1beta' })(model),
  },
  anthropic: {
    label: 'Anthropic',
    keyName: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-haiku-5-5',
    load: async (apiKey, model) => (await import('@ai-sdk/anthropic')).createAnthropic({ apiKey, baseURL: 'https://api.anthropic.com/v1' })(model),
  },
  openai: {
    label: 'OpenAI',
    keyName: 'OPENAI_API_KEY',
    defaultModel: 'gpt-6-luna',
    load: async (apiKey, model) => (await import('@ai-sdk/openai')).createOpenAI({ apiKey, baseURL: 'https://api.openai.com/v1' })(model),
  },
  openrouter: {
    label: 'OpenRouter',
    keyName: 'OPENROUTER_API_KEY',
    defaultModel: 'deepseek/deepseek-v4.1-flash-1214',
    load: async (apiKey, model) => (await import('@openrouter/ai-sdk-provider')).createOpenRouter({ apiKey, baseURL: 'https://openrouter.ai/api/v1' })(model),
  },
};

// long enough for 500 units, and below the 5 minutes after which node's fetch gives up by itself
const REQUEST_TIMEOUT_MINUTES = 4;

const shownWarnings = new Set<string>();

export interface AskAi {
  /** provider and model */
  id: string;
  /** Returns the parsed reply, or warns the user and returns `unusable` when `parse` throws and null when the request fails. */
  ask<T>(prompt: string, parse: (reply: string) => T, unusable: T): Promise<T | null>;
}

/** Returns null, after warning the user, when the provider is unknown or has no key. */
export function createAskAi(
  providerName: string,
  modelOverride: string,
  showWarning: (message: string) => void,
): AskAi | null {
  const warnOnce = (kind: string, message: string) => {
    const id = `${providerName} ${kind}`;
    if (!shownWarnings.has(id)) {
      shownWarnings.add(id);
      showWarning(message);
    }
  };

  if (!Object.hasOwn(PROVIDERS, providerName)) {
    warnOnce('unsupported', `Quota: "${providerName}" is not a supported AI provider. Set quota.aiProvider to ${Object.keys(PROVIDERS).join(', ')}.`);
    return null;
  }
  const { label, keyName, defaultModel, load } = PROVIDERS[providerName];

  // an empty processEnv keeps keys out of the child processes that parse python and go
  const envFile = dotenv.config({ path: ENV_FILE, processEnv: {}, quiet: true }).parsed;
  const apiKey = process.env[keyName] || envFile?.[keyName];
  if (!apiKey) {
    warnOnce('no key', `Quota: AI classification is on, but there is no ${label} key. Add ${keyName} to ${ENV_FILE}.`);
    return null;
  }

  // settings.json can hold null or a number here, whatever the declared type
  const model = String(modelOverride ?? '').trim() || defaultModel;
  const ask: AskAi['ask'] = async (prompt, parse, unusable) => {
    let reply: string;
    try {
      const { generateText } = await import('ai');
      reply = (await generateText({
        model: await load(apiKey, model),
        prompt,
        // openai keeps prompts by default, and they can hold secrets from the scanned code
        providerOptions: { openai: { store: false } },
        abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MINUTES * 60_000),
      })).text;
    } catch (error) {
      if ((error as Error).name === 'TimeoutError') {
        warnOnce('failed', `Quota: ${label} took longer than ${REQUEST_TIMEOUT_MINUTES} minutes. Lower quota.enhancedAiMaxUnits or set a faster model in quota.aiModel.`);
        return null;
      }
      // the provider's own message can repeat part of the key, so only the status is shown
      const status = httpStatus(error);
      warnOnce('failed', `Quota: the ${label} request failed${status ? ` (HTTP ${status})` : ''}. Check ${keyName} and the model "${model}".`);
      return null;
    }

    try {
      return parse(reply);
    } catch {
      warnOnce('failed', `Quota: ${label} replied, but not with a usable answer. Try another model in quota.aiModel instead of "${model}".`);
      return unusable;
    }
  };
  return { id: `${providerName} ${model}`, ask };
}

function httpStatus(error: unknown): number | undefined {
  const { statusCode, lastError } = error as { statusCode?: number; lastError?: unknown };
  if (lastError) {
    return httpStatus(lastError);
  }
  // openrouter can report a failure inside a 200 reply
  return statusCode && statusCode >= 400 ? statusCode : undefined;
}
