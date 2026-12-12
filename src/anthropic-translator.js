/**
 * src/anthropic-translator.js — Anthropic Messages <-> OpenAI Chat translator.
 * Pure + minimal IO; reuse reuse di v1.js sehingga /v1/messages
 * menambah JALUR TIPIS di atas rantai /v1/chat/completions yang sudah ada
 * (auth, rate-limit, model alias, failover, billing, usage — TIDAK diduplikasi).
 * Effisiensi: mapping field O(n) tanpa buffer penuh; stream per-frame (event-by-event).
 */

// --- helpers ---
function anthropicSystemToString(system) {
  if (!system) return null;
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    // [{type:'text', text:'...', cache_control?}] -> join
    return system.map(b => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
  }
  return null;
}

function anthropicContentToOpenAI(content) {
  // Anthropic message.content can be string or array of blocks
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  // array of {type:'text', text} | {type:'image', source} | {type:'tool_use'} | {type:'tool_result'}
  // For user/assistant text we concat text blocks; tool blocks handled separately
  const texts = [];
  for (const b of content) {
    if (b?.type === 'text' && typeof b.text === 'string') texts.push(b.text);
  }
  return texts.join('');
}

function anthropicMessagesToOpenAI(anthMessages, systemText) {
  const out = [];
  if (systemText) out.push({ role: 'system', content: systemText });
  for (const m of (anthMessages ?? [])) {
    const role = m?.role;
    const content = m?.content;
    if (role === 'user' || role === 'assistant') {
      if (typeof content === 'string') {
        out.push({ role, content });
      } else if (Array.isArray(content)) {
        // Check for tool blocks
        const hasToolUse = content.some(b => b?.type === 'tool_use');
        const hasToolResult = content.some(b => b?.type === 'tool_result');
        if (hasToolResult) {
          // Anthropic user message with tool_result -> OpenAI tool result(s)
          // Each tool_result becomes a separate role:tool message.
          // Prepend any text part as user text first.
          const textPart = content.filter(b => b?.type === 'text').map(b => b.text).join('');
          if (textPart) out.push({ role: 'user', content: textPart });
          for (const b of content) {
            if (b?.type === 'tool_result') {
              const cid = b.tool_use_id ?? b.tool_call_id ?? 'unknown';
              let c = b.content;
              if (Array.isArray(c)) c = c.map(x => typeof x?.text === 'string' ? x.text : String(x?.text ?? '')).join('');
              if (typeof c !== 'string') c = String(c ?? '');
              out.push({ role: 'tool', tool_call_id: cid, content: c });
            }
          }
        } else if (hasToolUse && role === 'assistant') {
          // assistant with tool_use -> OpenAI assistant with tool_calls
          const textPart = content.filter(b => b?.type === 'text').map(b => b.text).join('');
          const toolCalls = content.filter(b => b?.type === 'tool_use').map(b => ({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) }
          }));
          const msg = { role: 'assistant', content: textPart || null };
          if (toolCalls.length) msg.tool_calls = toolCalls;
          out.push(msg);
        } else {
          // plain text blocks
          const txt = anthropicContentToOpenAI(content);
          out.push({ role, content: txt });
        }
      } else {
        out.push({ role, content: String(content ?? '') });
      }
    }
  }
  return out;
}

function anthropicToolsToOpenAI(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map(t => {
    // Anthropic: {name, description, input_schema}  OpenAI: {type:'function', function:{name, description, parameters}}
    if (t?.type && t.type !== 'function' && t.function) return t; // already OpenAI
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description ?? '',
        parameters: t.input_schema ?? t.parameters ?? { type: 'object', properties: {} }
      }
    };
  });
}

function anthropicToolChoiceToOpenAI(tc) {
  if (!tc) return undefined;
  if (typeof tc === 'string') return tc;
  const t = tc.type;
  if (t === 'auto') return 'auto';
  if (t === 'any') return 'required';
  if (t === 'tool') return { type: 'function', function: { name: tc.name } };
  if (t === 'none') return 'none';
  return undefined;
}

export function anthropicToOpenAI(anthBody = {}) {
  const systemText = anthropicSystemToString(anthBody.system);
  const messages = anthropicMessagesToOpenAI(anthBody.messages ?? [], systemText);
  const tools = anthropicToolsToOpenAI(anthBody.tools);
  const tool_choice = anthropicToolChoiceToOpenAI(anthBody.tool_choice);

  const out = {
    model: anthBody.model,
    messages,
    stream: anthBody.stream === true ? true : undefined,
    temperature: anthBody.temperature,
    top_p: anthBody.top_p,
    max_tokens: anthBody.max_tokens,
    stop: anthBody.stop_sequences,
  };
  // passthrough reasoning controls (user setting)
  if (anthBody.reasoning_effort != null) out.reasoning_effort = anthBody.reasoning_effort;
  else if (anthBody.reasoning?.effort != null) out.reasoning_effort = anthBody.reasoning.effort;
  if (anthBody.thinking != null) {
    out.thinking = anthBody.thinking;
    // Anthropic thinking requires budget_tokens; map to reasoning_effort if OpenAI-style
    if (anthBody.thinking.type === 'enabled' && anthBody.thinking.budget_tokens != null && out.reasoning_effort == null) {
      const b = anthBody.thinking.budget_tokens;
      out.reasoning_effort = b <= 1024 ? 'low' : b <= 8192 ? 'medium' : 'high';
    }
  }
  if (tools) out.tools = tools;
  if (tool_choice) out.tool_choice = tool_choice;
  // clean undefined
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}

export function openAIContentToAnthropicBlocks(content, toolCalls) {
  const blocks = [];
  if (typeof content === 'string' && content) blocks.push({ type: 'text', text: content });
  else if (content) blocks.push({ type: 'text', text: String(content) });
  for (const tc of (toolCalls ?? [])) {
    let args = {};
    try { args = JSON.parse(tc.function?.arguments ?? '{}'); } catch { args = {}; }
    blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name ?? 'unknown', input: args });
  }
  if (!blocks.length) blocks.push({ type: 'text', text: '' });
  return blocks;
}

export function openAIResponseToAnthropic(openAIJson, model) {
  const choice = openAIJson?.choices?.[0];
  const msg = choice?.message ?? {};
  const content = openAIContentToAnthropicBlocks(msg.content, msg.tool_calls);
  const finish = choice?.finish_reason ?? 'end_turn';
  // Map OpenAI finish_reason to Anthropic stop_reason
  const stopMap = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'stop_sequence', function_call: 'tool_use' };
  const stop_reason = stopMap[finish] ?? 'end_turn';
  const usage = openAIJson?.usage ?? {};
  // Normalize: OpenAI prompt_tokens -> input_tokens, completion_tokens -> output_tokens
  const input_tokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const output_tokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    id: `msg_${openAIJson?.id?.replace(/^chatcmpl-/, '') || Math.random().toString(36).slice(2,12)}`,
    type: 'message',
    role: 'assistant',
    model: model ?? openAIJson?.model ?? 'unknown',
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens, output_tokens }
  };
}

// SSE translation helpers (called by v1.js forward path, not standalone)
export function sseAnthropicEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
