const prices = {
  openai: {
    "gpt-6-luna": { input: 0.10, cached: 0.01, output: 0.50 },
    "gpt-6-sol": { input: 2, cached: 0.20, output: 10 },
    "gpt-6.1-sol": { input: 2, cached: 0.10, output: 10 },
    "gpt-6.2-sol": { input: 2, cached: 0.20, output: 10 },
  },
  xai: { "grok-4.7": { input: 2, cached: 0.50, output: 6 } },
};

export function estimateCloudEquivalentUsd(inputTokens, outputTokens) {
  const rate = prices.openai["gpt-6-luna"];
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}

function tokenCount(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number >= 0) return number;
  }
  return null;
}

export function normalizeUsage(provider, model, usage) {
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = tokenCount(usage.input_tokens, usage.prompt_tokens, usage.prompt_eval_count);
  const outputTokens = tokenCount(usage.output_tokens, usage.completion_tokens, usage.eval_count);
  if (inputTokens === null || outputTokens === null) return null;
  const cachedInputTokens = Math.min(inputTokens, tokenCount(
    usage.input_tokens_details?.cached_tokens, usage.prompt_tokens_details?.cached_tokens,
  ) ?? 0);
  const rate = prices[provider]?.[model.toLowerCase()];
  const estimatedCostUsd = rate
    ? ((inputTokens - cachedInputTokens) * rate.input + cachedInputTokens * rate.cached + outputTokens * rate.output) / 1_000_000
    : null;
  return { inputTokens, cachedInputTokens, outputTokens, estimatedCostUsd };
}

export function knownAiPrices() {
  return Object.fromEntries(Object.entries(prices).map(([provider, models]) => [provider, Object.keys(models)]));
}
