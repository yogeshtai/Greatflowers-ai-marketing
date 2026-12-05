import { hermesDispatcher, hermesSignal } from "./ai.limits.js";

export class HermesOutputError extends Error {
  override name = "HermesOutputError";
}

export class HermesUpstreamError extends Error {
  override name = "HermesUpstreamError";
}

export class HermesAuthenticationError extends HermesUpstreamError {
  override name = "HermesAuthenticationError";
}

export interface HermesJSONOptions {
  // A fresh conversation is useful only after both the original output and
  // its repair were structurally invalid. Upstream/time-out failures are never
  // repeated here.
  freshRetries?: number;
}

function upstreamFailureMessage(output: string): string | null {
  const compact = output.trim().replace(/\s+/g, " ");
  const looksLikeJSON = /^(?:```(?:json)?\s*)?[\[{]/i.test(compact);
  if (looksLikeJSON) return null;
  if (/^api call failed after \d+ retries\b/i.test(compact) ||
      /\b(?:request|operation|upstream)\b.{0,50}\b(?:timed out|timeout)\b/i.test(compact) ||
      /\b(?:gateway timeout|service unavailable|rate limit(?:ed)?)\b/i.test(compact)) {
    return "Hermes upstream generation timed out before producing JSON. Please try again.";
  }
  return null;
}

// One format/schema repair, keeping the original evidence and validating both replies.
// The same deadline covers both calls, so recovery cannot double the request timeout.
async function requestHermesJSONConversation<T>(
  prompt: string,
  validate: (output: string) => T,
  signal?: AbortSignal,
  jsonSchema?: object,
  model = "hermes-agent",
): Promise<T> {
  const apiKey = process.env.HERMES_API_KEY;
  if (!apiKey) throw new Error("HERMES_API_KEY is not configured");
  const requestSignal = hermesSignal(signal);
  const contract = jsonSchema
    ? `\nREQUIRED OUTPUT JSON SCHEMA (exact property names, all required fields):\n${JSON.stringify(jsonSchema)}\nDo not substitute aliases such as productId for selectedProductId. Do not wrap the object in a report or another object.`
    : "";
  const messages = [
    { role: "system", content: "You are responding to a backend API. Return only the complete JSON object specified in the user request, directly in your final response. No Markdown, prose, files or file paths. The API output contract takes precedence over any report-formatting instructions in a skill." + contract },
    { role: "user", content: prompt + contract },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(process.env.HERMES_API_URL || "http://127.0.0.1:8642/v1/chat/completions", {
      method: "POST", signal: requestSignal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, ...(process.env.HERMES_PROVIDER ? { provider: process.env.HERMES_PROVIDER } : {}), messages }),
      dispatcher: hermesDispatcher,
    } as RequestInit);
    if (!response.ok) {
      const responseBody = await response.text();
      if (response.status === 401 || response.status === 403) {
        throw new HermesAuthenticationError("Hermes could not authenticate with its model provider. Check the provider credentials on the Hermes gateway.");
      }
      if (response.status === 408 || response.status === 504) {
        throw new HermesUpstreamError(
          `Hermes upstream generation timed out (HTTP ${response.status}). Please try again.`
        );
      }
      if (response.status === 404 || response.status === 429 || response.status >= 500) {
        throw new HermesUpstreamError(`Hermes API failed (HTTP ${response.status}). Please try again.`);
      }
      throw new Error(`Hermes API failed (${response.status}): ${responseBody}`);
    }
    const data = await response.json() as {
      choices?: Array<{ message?: { content?: unknown } }>;
      error?: string | { message?: unknown };
    };
    if (data.error) {
      const upstreamDetail = typeof data.error === "string" ? data.error : data.error.message;
      throw new HermesUpstreamError(
        typeof upstreamDetail === "string" && upstreamDetail.trim()
          ? `Hermes upstream generation failed: ${upstreamDetail.trim().slice(0, 500)}`
          : "Hermes upstream generation failed before producing JSON. Please try again."
      );
    }
    const output = data.choices?.[0]?.message?.content;
    if (typeof output === "string") {
      if (/^(?:⚠\uFE0F?\s*)?provider authentication failed\b/i.test(output.trim())) {
        throw new HermesAuthenticationError("Hermes could not authenticate with its model provider. Check the provider credentials on the Hermes gateway.");
      }
      const upstreamFailure = upstreamFailureMessage(output);
      if (upstreamFailure) throw new HermesUpstreamError(upstreamFailure);
    }
    try {
      if (typeof output !== "string" || !output.trim()) throw new Error("Hermes returned no message content");
      return validate(output);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (attempt === 1) throw new HermesOutputError(`Hermes output remained invalid after one repair: ${detail.slice(0, 1500)}`);
      requestSignal.throwIfAborted();
      const syntaxFailure = error instanceof SyntaxError
        && typeof output === "string"
        && /^[\s\uFEFF]*(?:```(?:json)?\s*)?[\[{]/i.test(output);
      console.warn(`Hermes output failed validation; requesting one ${syntaxFailure ? "syntax" : "schema/content"} repair:`, detail.slice(0, 500));
      if (syntaxFailure) {
        // Syntax repair needs the exact broken response, but not another copy of
        // the potentially very large original prompt.
        messages.push({ role: "assistant", content: output.slice(0, 24000) });
        messages.push({ role: "user", content: `JSON SYNTAX REPAIR:\nCorrect only the syntax of your immediately preceding JSON response. Preserve every value and field; do not rethink or regenerate the strategy. Ensure commas separate every array item and object property and close every bracket, brace and quote. Return the complete corrected JSON object only.\nValidation error: ${detail.slice(0, 1500)}` });
      } else {
        // A schema/content repair is a regeneration, so the invalid long-form
        // output is not useful context. Replace the original user turn instead
        // of sending the large prompt twice; some Hermes bridges inspect only
        // the latest user message, which still needs all original evidence.
        messages.splice(1, messages.length - 1, { role: "user", content: `${prompt}\n\nJSON CONTRACT REPAIR:\nYour previous response did not satisfy the backend JSON contract. Validation error: ${detail.slice(0, 1500)}\nReturn the COMPLETE required JSON object now, with every required field and every assigned value from the request. Use only the evidence supplied in the original request; your previous response is not evidence. Do not invent facts to fill missing fields. Do not run research, tools or skills again, write files, return validation errors, or produce a report. Correct formatting, schema and selection errors. Return the requested object itself as JSON only.${contract}` });
      }
    }
  }
  throw new HermesOutputError("Hermes returned no valid JSON");
}

export async function requestHermesJSON<T>(
  prompt: string,
  validate: (output: string) => T,
  signal?: AbortSignal,
  jsonSchema?: object,
  options: HermesJSONOptions = {},
): Promise<T> {
  const freshRetries = Math.max(0, Math.min(2, options.freshRetries ?? 0));
  const models = [...new Set([
    process.env.HERMES_MODEL?.trim() || "hermes-agent",
    ...(process.env.HERMES_FALLBACK_MODELS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  ])];
  const deadline = hermesSignal(signal);
  for (const [index, model] of models.entries()) {
    const modelSignal = models.length > 1
      ? AbortSignal.any([deadline, AbortSignal.timeout(Number(process.env.HERMES_MODEL_TIMEOUT_MS) || 240_000)])
      : deadline;
    try {
      for (let freshAttempt = 0; ; freshAttempt++) {
        try {
          return await requestHermesJSONConversation(prompt, validate, modelSignal, jsonSchema, model);
        } catch (error) {
          if (!(error instanceof HermesOutputError) || freshAttempt >= freshRetries) throw error;
          modelSignal.throwIfAborted();
          console.warn(`Hermes output stayed invalid; starting fresh generation attempt ${freshAttempt + 2}/${freshRetries + 1}.`);
        }
      }
    } catch (error) {
      deadline.throwIfAborted();
      const retryable = error instanceof HermesOutputError || error instanceof HermesUpstreamError
        || error instanceof TypeError || modelSignal.aborted;
      if (error instanceof HermesAuthenticationError || !retryable || index === models.length - 1) throw error;
      console.warn(`Hermes model ${model} failed; trying fallback ${models[index + 1]}.`);
    }
  }
  throw new HermesUpstreamError("No Hermes model is configured");
}
