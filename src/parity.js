/**
 * src/parity.js — OpenAI/OpenRouter parity helpers.
 *
 * Request normalization:
 *  - max_completion_tokens -> max_tokens (OpenAI renamed it; older upstreams reject the new name)
 *  - stream_options.include_usage = true (so streaming responses carry usage)
 *  - response_format normalization (json_schema requires name+schema)
 *  - tool_choice / parallel_tool_calls passthrough (left untouched)
 *
 * Response decoration:
 *  - provider + cost fields (OpenRouter parity)
 *  - usage fallback when upstream omits it
 *  - reasoning_tokens details when upstream reports them
 *  - tool_calls shape normalization (arguments must be a string)
 *  - finish_reason normalization (tool_calls when tools present but finish missing)
 */

/** Normalize an incoming chat/completions body in place. */
export function normalizeRequestBody(body) {
  if (!body || typeof body !== 'object') return body;

  // OpenAI renamed max_tokens -> max_completion_tokens. Accept both, forward the classic one.
  if (body.max_completion_tokens != null && body.max_tokens == null) {
    body.max_tokens = body.max_completion_tokens;
  }
  delete body.max_completion_tokens;

  // Always ask upstream for usage on streams.
  if (body.stream === true) {
    body.stream_options = { ...(body.stream_options || {}), include_usage: true };
  }

  // response_format: keep as-is when valid, otherwise drop to avoid upstream 400s.
  if (body.response_format && typeof body.response_format === 'object') {
    const rf = body.response_format;
    if (rf.type === 'json_schema') {
      const js = rf.json_schema;
      if (!js || typeof js !== 'object' || !js.schema) {
        // Invalid json_schema — degrade to json_object instead of failing the request.
        body.response_format = { type: 'json_object' };
      }
    } else if (rf.type !== 'json_object' && rf.type !== 'text') {
      delete body.response_format;
    }
  }

  return body;
}

/** Extract reasoning token count from any of the shapes providers use. */
function reasoningTokens(usage) {
  return (
    usage?.completion_tokens_details?.reasoning_tokens ??
    usage?.output_tokens_details?.reasoning_tokens ??
    usage?.reasoning_tokens ??
    0
  );
}

/** Normalize tool_calls on a message: arguments must be a JSON string. */
export function normalizeToolCalls(message) {
  if (!message || typeof message !== 'object') return message;

  // Legacy function_call -> tool_calls
  if (!message.tool_calls && message.function_call) {
    const fc = message.function_call;
    message.tool_calls = [{
      id: 'call_' + Math.random().toString(36).slice(2, 10),
      type: 'function',
      function: { name: fc.name, arguments: typeof fc.arguments === 'string' ? fc.arguments : JSON.stringify(fc.arguments ?? {}) },
    }];
    delete message.function_call;
  }

  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      if (!tc.id) tc.id = 'call_' + Math.random().toString(36).slice(2, 10);
      if (!tc.type) tc.type = 'function';
      if (tc.function && typeof tc.function.arguments !== 'string') {
        tc.function.arguments = JSON.stringify(tc.function.arguments ?? {});
      }
    }
  }
  return message;
}

/** Normalize finish_reason when the upstream omitted it or used a provider-specific value. */
export function normalizeFinishReason(choice) {
  if (!choice) return choice;
  const hasTools = Array.isArray(choice.message?.tool_calls) && choice.message.tool_calls.length > 0;
  const fr = choice.finish_reason;
  if (!fr) choice.finish_reason = hasTools ? 'tool_calls' : 'stop';
  else if (hasTools && fr === 'stop') choice.finish_reason = 'tool_calls';
  else if (fr === 'end_turn') choice.finish_reason = 'stop';
  else if (fr === 'max_tokens') choice.finish_reason = 'length';
  return choice;
}

/**
 * Decorate a non-stream chat completion response (mutates + returns).
 * Adds OpenRouter-style provider/cost and guarantees a usage object.
 */
export function decorateResponse(json, { model, provider, cost, requestId } = {}) {
  if (!json || typeof json !== 'object') return json;

  if (model) json.model = model;
  if (!json.id) json.id = 'chatcmpl-' + (requestId || Math.random().toString(36).slice(2));
  if (!json.object) json.object = 'chat.completion';
  if (!json.created) json.created = Math.floor(Date.now() / 1000);

  const choices = Array.isArray(json.choices) ? json.choices : [];
  for (const ch of choices) {
    if (ch?.message) normalizeToolCalls(ch.message);
    normalizeFinishReason(ch);
  }

  // usage fallback
  if (!json.usage || typeof json.usage !== 'object') {
    const completionChars = choices.reduce((n, ch) => n + String(ch?.message?.content ?? '').length, 0);
    json.usage = {
      prompt_tokens: 0,
      completion_tokens: Math.max(1, Math.ceil(completionChars / 3.5)),
      total_tokens: Math.max(1, Math.ceil(completionChars / 3.5)),
    };
  }
  const rt = reasoningTokens(json.usage);
  if (rt) {
    json.usage.completion_tokens_details = { ...(json.usage.completion_tokens_details || {}), reasoning_tokens: rt };
  }

  // OpenRouter parity fields
  if (provider) json.provider = provider;
  if (typeof cost === 'number') json.usage.cost = cost;

  return json;
}

/** Build an SSE error frame (OpenRouter sends these mid-stream). */
export function sseErrorFrame(message, code = 'upstream_error') {
  return `data: ${JSON.stringify({ error: { message, type: 'upstream_error', code } })}\n\n`;
}

/** CORS middleware for the public /v1 surface. */
export function corsMiddleware(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key, x-safetyPolicy, x-safetyPolicy_injection, x-privacy, x-identity-token');
  res.set('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}