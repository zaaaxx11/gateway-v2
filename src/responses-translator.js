/**
 * src/responses-translator.js — OpenAI Responses API <-> OpenAI Chat translator.
 *
 * Thin layer: POST /v1/responses → chat format internally → reuse chain/failover.
 *
 * Mapping:
 *   responses.input        → chat.messages (string → single user msg; array → passthrough)
 *   responses.instructions → chat.system (string only for now)
 *   chat.choices[0].msg    → responses.output [{type:'message', role, content}]
 */

/**
 * Convert Responses API request body to OpenAI Chat body.
 * Fields handled: model, input, instructions, temperature, max_output_tokens, stream.
 */
export function responsesToChat(respBody = {}) {
  const { model, input, instructions, temperature, max_output_tokens, stream, ...rest } = respBody;

  const messages = [];
  // Build system message from instructions
  if (typeof instructions === 'string' && instructions.trim()) {
    messages.push({ role: 'system', content: instructions.trim() });
  }
  // Build user/assistant messages from input
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (item?.type === 'message' && item?.role) {
        const content = item.content;
        if (typeof content === 'string') {
          messages.push({ role: item.role, content });
        } else if (Array.isArray(content)) {
          // Content blocks: concat text blocks, keep tool_use/tool_result
          const texts = content.filter(c => c?.type === 'input_text').map(c => c.text).join('');
          if (texts) messages.push({ role: item.role, content: texts });
        }
      }
    }
  }

  const out = {
    model,
    messages,
    temperature,
    max_tokens: max_output_tokens,
    stream: stream === true ? true : undefined,
  };
  // passthrough reasoning controls (user setting)
  if (respBody.reasoning != null) {
    out.reasoning = respBody.reasoning;
    if (respBody.reasoning.effort != null) out.reasoning_effort = respBody.reasoning.effort;
  }
  if (respBody.reasoning_effort != null) out.reasoning_effort = respBody.reasoning_effort;
  if (respBody.text?.format != null) out.response_format = respBody.text.format;
  // clean undefined
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}

/**
 * Convert OpenAI Chat response back to Responses API response.
 */
export function chatToResponses(chatJson, model) {
  const choice = chatJson?.choices?.[0];
  const msg = choice?.message ?? {};
  const finish = choice?.finish_reason ?? 'stop';

  // Map finish_reason to Responses status
  const statusMap = { stop: 'completed', length: 'incomplete', tool_calls: 'requires_action', content_filter: 'incomplete' };
  const status = statusMap[finish] ?? 'completed';

  // Build output array
  const output = [];
  if (typeof msg.content === 'string' && msg.content) {
    output.push({
      type: 'message',
      id: chatJson?.id ?? `msg_${Date.now()}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: msg.content }],
    });
  }
  // If tool_calls exist, add them as function_call output items
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      output.push({
        type: 'function_call',
        id: tc.id,
        call_id: tc.id,
        name: tc.function?.name ?? 'unknown',
        arguments: tc.function?.arguments ?? '{}',
        status: 'completed',
      });
    }
  }

  const usage = chatJson?.usage ?? {};
  return {
    id: chatJson?.id ?? `resp_${Date.now()}`,
    object: 'response',
    created_at: chatJson?.created ?? Math.floor(Date.now() / 1000),
    status,
    model: model ?? chatJson?.model ?? 'unknown',
    output,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? 0,
    },
  };
}