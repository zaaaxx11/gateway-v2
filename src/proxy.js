/**
 * src/proxy.js — upstream forwarder (kontrak tests/helpers.js §proxy, PLAN §2/§6/§10).
 *  - forwardJson: non-stream; timeout AbortSignal; return {status, ok, json, usage(normalized)}.
 *  - forwardSse : pipe SSE per-frame TANPA buffer penuh; kumpulin delta chars; deteksi chunk
 *                 usage (stream_options.include_usage) & [DONE]. Header client ditulis HANYA
 *                 saat upstream 2xx -> sebelum itu route masih boleh failover provider lain.
 *  - normalisasi alias usage OpenAI (prompt/completion_tokens) vs Anthropic (input/output_tokens).
 */

import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { appendFileSync } from 'node:fs';
import { sseErrorFrame } from './parity.js';

const DEBUG_LOG = '/tmp/gateway-debug.log';
const DEBUG_SSE = String(process.env.GATEWAY_DEBUG_SSE ?? '').toLowerCase() === 'true';
function debugLog(msg) {
  if (!DEBUG_SSE) return; // opt-in: hindari sync write di hot path
  try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`); } catch {}
}

/** Dedicated upstream dispatcher — bypass Node's built-in 5-connection pool.
 *  Each origin gets up to 50 concurrent connections.
 *  bodyTimeout: dikonfigurasi via env SSE_BODY_TIMEOUT_MS (default 600s utk SSE stream panjang).
 *  headersTimeout 60s: koneksi mati sebelum kirim header = gagal cepat.
 *
 *  HOT-RELOAD: setBodyTimeout(ms) bisa dipanggil dari admin API tanpa restart.
 *  fetchUpstream() selalu pakai dispatcher terkini via getDispatcher(). */
let _upstreamDispatcher = null;
let _bodyTimeoutMs = 600_000; // default 10 menit — aman untuk tool call generation lambat

export function getDispatcher() {
  if (!_upstreamDispatcher) {
    _upstreamDispatcher = new Agent({ connections: 50, headersTimeout: 60_000, bodyTimeout: _bodyTimeoutMs, connectTimeout: 15_000 });
  }
  return _upstreamDispatcher;
}

/** Hot-reload: ubah bodyTimeout tanpa restart. Dipanggil dari admin settings. */
export function setBodyTimeout(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  _bodyTimeoutMs = n;
  // Tutup dispatcher lama, biarkan yang baru dibuat saat request berikutnya
  if (_upstreamDispatcher) {
    try { _upstreamDispatcher.close(); } catch {}
    _upstreamDispatcher = null;
  }
}

/** usage upstream -> {prompt_tokens, completion_tokens, total_tokens, cached_tokens} | null */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const pt = u.prompt_tokens ?? u.input_tokens;
  const ct = u.completion_tokens ?? u.output_tokens;
  if (pt == null && ct == null) return null;
  const p = Number(pt) || 0;
  const c = Number(ct) || 0;
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0;
  return {
    prompt_tokens: p,
    completion_tokens: c,
    total_tokens: Number(u.total_tokens) || p + c,
    cached_tokens: Number(cached) || 0,
  };
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function fetchUpstream(url, headers, body, timeoutMs, extraSignal, proxyUrl) {
  const signals = [];
  // timeoutMs null/0 => tanpa absolute timeout (dipakai SSE streaming — jangan potong
  // stream yang masih aktif ngalir; undici headersTimeout tetap jaga koneksi mati).
  if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
  if (extraSignal) signals.push(extraSignal);
  const h = { 'content-type': 'application/json', 'user-agent': DEFAULT_UA, ...headers };
  if (!h['user-agent'] && !h['User-Agent'] && headers && (headers['user-agent'] || headers['User-Agent'])) {
    h['user-agent'] = headers['user-agent'] ?? headers['User-Agent'];
  }

  // Parse proxy if configured (format: host:port:user:pass or http://user:pass@host:port)
  // Header internal x-gateway-proxy (dari v1.js per-provider routing) menang.
  const effectiveProxy = h['x-gateway-proxy'] || proxyUrl;
  if (h['x-gateway-proxy']) delete h['x-gateway-proxy'];
  let dispatcher = getDispatcher();
  if (effectiveProxy) {
    const proxy = parseProxyUrl(effectiveProxy);
    if (proxy) {
      try { dispatcher = new ProxyAgent(proxy); } catch { /* fallback ke dispatcher default */ }
    }
  }
  return undiciFetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.any(signals), dispatcher });
}

/** Parse proxy URL: host:port:user:pass → http://user:pass@host:port */
function parseProxyUrl(raw) {
  try {
    // Already a full URL
    if (raw.includes('://')) return raw;
    // Format: host:port:user:pass
    const parts = raw.split(':');
    if (parts.length === 4) {
      const [host, port, user, pass] = parts;
      return `http://${user}:${pass}@${host}:${port}`;
    }
    // Format: host:port
    if (parts.length === 2) return `http://${parts[0]}:${parts[1]}`;
    return null;
  } catch { return null; }
}

export async function forwardJson({ url, headers, body, timeoutMs = 60_000, proxyUrl } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetchUpstream(url, headers, body, timeoutMs, undefined, proxyUrl);
    const text = await r.text().catch(() => '');
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text.slice(0, 2000) };
      }
    }
    return {
      status: r.status,
      ok: r.ok,
      json: r.ok ? json : null,
      usage: r.ok ? normalizeUsage(json?.usage) : null,
      latency_ms: Date.now() - t0,
    };
  } catch (err) {
    return {
      status: 0,
      ok: false,
      json: null,
      usage: null,
      error: err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unavailable',
      latency_ms: Date.now() - t0,
    };
  }
}

/**
 * forwardSseCollect — consume upstream SSE, collect content/reasoning/usage,
 * and return them WITHOUT writing to the client response.
 * Used by the safetyPolicy auto-retry path: inspect the answer, retry if it is a
 * refusal, then emit a single response to the client.
 *
 * Returns { ok, status, content, reasoning, finish, usage, error, latency_ms }.
 */
export async function forwardSseCollect({ url, headers, body, timeoutMs = 0, proxyUrl } = {}) {
  const t0 = Date.now();
  let upstream;
  try {
    upstream = await fetchUpstream(url, headers, body, timeoutMs, undefined, proxyUrl);
  } catch (err) {
    return {
      ok: false, status: 0, content: '', reasoning: '', finish: null, usage: null,
      error: err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unavailable',
      latency_ms: Date.now() - t0,
    };
  }
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    let errJson = null;
    try { errJson = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return {
      ok: false, status: upstream.status, content: '', reasoning: '', finish: null, usage: null,
      error: 'upstream_status', upstreamError: errJson, latency_ms: Date.now() - t0,
    };
  }

  let content = '';
  let reasoning = '';
  let finish = null;
  let usage = null;
  let buf = '';
  const consume = (frame) => {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      let j;
      try { j = JSON.parse(d); } catch { continue; }
      if (j.usage) usage = j.usage;
      const ch = (j.choices || [])[0];
      if (!ch) continue;
      const dl = ch.delta || {};
      if (typeof dl.content === 'string') content += dl.content;
      if (typeof dl.reasoning_content === 'string') reasoning += dl.reasoning_content;
      else if (typeof dl.reasoning === 'string') reasoning += dl.reasoning;
      if (ch.finish_reason) finish = ch.finish_reason;
    }
  };
  try {
    for await (const chunk of upstream.body) {
      buf += Buffer.from(chunk).toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        consume(frame);
      }
    }
    if (buf.trim()) consume(buf);
  } catch (err) {
    return {
      ok: false, status: 200, content, reasoning, finish, usage,
      error: err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_aborted',
      latency_ms: Date.now() - t0,
    };
  }
  return { ok: true, status: 200, content, reasoning, finish, usage, error: null, latency_ms: Date.now() - t0 };
}

/**
 * forwardSse — hasil:
 *  { started, status, completed, usage|null, completionChars, error|null, latency_ms }
 *  completed=false saat upstream putus / [DONE] tak terlihat / client abort ->
 *  route WAJIB tetap tulis usage (status='disconnect', KEPUTUSAN I).
 */
export async function forwardSse({ url, headers, body, res, timeoutMs = 0, keepaliveMs = 15_000, idleMs = 120_000, proxyUrl, modelOverride = null } = {}) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const onClose = () => ctrl.abort();
  let upstream;
  try {
    res.on('close', onClose);
    upstream = await fetchUpstream(url, headers, body, timeoutMs, ctrl.signal, proxyUrl);
  } catch (err) {
    res.off('close', onClose);
    return {
      started: false,
      status: 0,
      completed: false,
      usage: null,
      completionChars: 0,
      error: err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unavailable',
      latency_ms: Date.now() - t0,
    };
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    let errJson = null;
    try {
      errJson = text ? JSON.parse(text) : null;
    } catch {
      /* bukan JSON */
    }
    res.off('close', onClose);
    return { started: false, status: upstream.status, completed: false, usage: null, completionChars: 0, error: 'upstream_status', upstreamError: errJson, latency_ms: Date.now() - t0 };
  }

  // upstream 2xx -> mulai menulis ke client
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let usage = null;
  let completionChars = 0;
  let done = false;
  let buf = '';
  let _dbgFrames = 0;
  let _dbgToolFrames = 0;
  let _dbgDoneSeen = false;
  let _dbgLastContent = '';
  // Client memakai route.model (mis. harness) — frame SSE harus bawa model yang DIMINTA,
  // bukan id upstream (provider-x-01/stepfun/stepfun-5-preview).
  const fixModel = (s) => (modelOverride ? s.replace(/"model"\s*:\s*"[^"]*"/g, `"model":${JSON.stringify(modelOverride)}`) : s);
  let _lastFinishReason = null;   // track finish_reason for incomplete tool call detection
  // opt-in: klien yang hanya baca `content` (tidak baca reasoning_content) bisa minta reasoning
  // di-emit sebagai content per-frame. Default OFF — cegah konten duplikat yang merusak tool call.
  const _injectReasoningAsContent = String(process.env.SSE_REASONING_AS_CONTENT ?? '').toLowerCase() === 'true';

  // TIDAK ada 'event: ping / data: {}' di stream OpenAI-compatible.
  // Frame `data: {}` bukan bagian spec OpenAI dan bikin parser strict (termasuk perakit
  // tool_call) menerima chunk kosong di tengah stream. Keepalive cukup silent comment
  // (`: keepalive`) di bawah — komentar diabaikan semua parser SSE.
  const pingInterval = { unref() {} }; // no-op, dipertahankan utk clearInterval di finally

  // keepalive setiap keepaliveMs (default 15s) — silent comment untuk proxy/CDN
  const ka = setInterval(() => {
    if (!done && !res.writableEnded) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        /* socket mati */
      }
    }
  }, keepaliveMs);
  ka.unref?.();

  const consumeFrame = (frame) => {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        done = true;
        _dbgDoneSeen = true;
        continue;
      }
      let obj = null;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      _dbgFrames++;
      // track tool calls
      const hasToolCall = obj?.choices?.some?.(c => c?.delta?.tool_calls?.length > 0);
      if (hasToolCall) { _dbgToolFrames++; _dbgLastContent = payload.slice(0, 300); }
      else { _dbgLastContent = payload.slice(0, 120); }
      // provider-x nyata: chunk usage TETAP bawa choices=[{delta:{}}] — jangan syaratkan
      // choices kosong; cukup: obj.usage ada & ternormalisasi.
      if (obj.usage) {
        const nu = normalizeUsage(obj.usage);
        if (nu) usage = nu;
      }
      for (const c of obj.choices ?? []) {
        const d = c.delta ?? c.message ?? {};
        // Track finish_reason untuk deteksi incomplete tool call
        if (c.finish_reason) _lastFinishReason = c.finish_reason;
        completionChars +=
          (typeof d.content === 'string' ? d.content.length : 0) +
          (typeof d.reasoning_content === 'string' ? d.reasoning_content.length : 0) +
          (typeof d.reasoning === 'string' ? d.reasoning.length : 0);
        // REASONING->CONTENT INJECTION — default OFF.
        // Kenapa: model yang emit reasoning_content LALU content (GLM/DeepSeek) akan punya
        // teks reasoning terkirim DUA KALI (sekali sbg reasoning_content, sekali sbg content).
        // Klien yang baca keduanya (Hermes) jadi menerima konten duplikat -> XML tool-call
        // yang dirakit dari text stream pecah di tengah jalan.
        // Opt-in via env SSE_REASONING_AS_CONTENT=true utk klien yang HANYA baca content.
        // Fallback aman: kalau stream selesai TANPA satu pun content asli, reasoning
        // dikirim sbg SATU frame content di akhir (lihat blok end-of-stream).
        if (_injectReasoningAsContent && typeof d.reasoning_content === 'string' && d.reasoning_content) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: d.reasoning_content } }] })}\n\n`);
        }
        for (const t of d.tool_calls ?? []) {
          completionChars += t?.function?.arguments?.length ?? 0;
        }
      }
    }
  };

  let idleTimer = null;
  const bumpIdle = () => {
    if (!idleMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { ctrl.abort(); } catch {} }, idleMs);
    idleTimer.unref?.();
  };
  bumpIdle();

  try {
    for await (const chunk of upstream.body) {
      bumpIdle();
      buf += Buffer.from(chunk).toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        res.write(fixModel(frame) + '\n\n');
        consumeFrame(frame);
      }
      if (done) break;
    }
    // stream upstream selesai tanpa frame terminator (sisa buf) — flush apa adanya
    if (!done && buf.trim()) {
      res.write(fixModel(buf.endsWith('\n') ? buf : buf + '\n\n'));
      consumeFrame(buf);
    }
    // Upstream stream ended naturally (no [DONE] sent — common with provider-x/GLM reasoning models).
    // DETECT INCOMPLETE TOOL CALL: if tool call frames were seen but no [DONE] and no finish_reason,
    // the stream was likely cut mid-tool-call by bodyTimeout. Mark incomplete so v1.js records 'disconnect'.
    if (!done) {
      const wasToolStream = _dbgToolFrames > 0;
      const noProperEnd = !_dbgDoneSeen && !_lastFinishReason;
      if (wasToolStream && noProperEnd) {
        // Tool call started but stream ended without finish_reason or [DONE] — incomplete
        done = false;
      } else {
        done = true;
      }
    }
    // CATATAN: TIDAK ada fallback reasoning->content di sini.
    // Reasoning sudah dikirim apa adanya sebagai `reasoning_content` di frame upstream (raw frame
    // di-forward verbatim). Klien yang butuh reasoning sbg content harus opt-in lewat
    // SSE_REASONING_AS_CONTENT=true. Fallback end-of-stream dihapus karena:
    //   (1) frame-nya keluar SETELAH `[DONE]` (urutan SSE invalid),
    //   (2) pada stream tool-call, reasoning jadi teks nyasar yang mengotori hasil.
  } catch (err) {
    // Serve a protocol-valid error frame if the stream died mid-way (OpenRouter-style).
    // Previously the client just saw the stream stop with no explanation.
    if (!done && res.headersSent && !res.writableEnded) {
      try { res.write(sseErrorFrame('upstream stream interrupted', 'stream_interrupt')); } catch {}
    }
  } finally {
    clearTimeout(idleTimer);
    clearInterval(pingInterval);
    clearInterval(ka);
    res.off('close', onClose);
  }

  if (!res.writableEnded) {
    try {
      res.end();
    } catch {
      /* sudah mati */
    }
  }
  debugLog(`SSE-END frames=${_dbgFrames} toolFrames=${_dbgToolFrames} doneSeen=${_dbgDoneSeen} finishReason=${_lastFinishReason} completed=${done} lastContent=${_dbgLastContent}`);
  return { started: true, status: 200, completed: done, usage, completionChars, error: null, latency_ms: Date.now() - t0 };
}

/**
 * forwardAnthropicSse — SSE translator paling efisien:
 * Upstream masih OpenAI SSE (choices.delta), downstream Anthropic SSE
 * (message_start -> content_block_delta -> message_delta -> message_stop).
 * FIX: stream tool_use correctly — OpenAI delta.tool_calls -> Anthropic
 * content_block_start/tool_use + input_json_delta per-frame. Pipe tanpa buffer penuh.
 */
export async function forwardAnthropicSse({ url, headers, body, res, timeoutMs = 0, keepaliveMs = 15_000, idleMs = 120_000, anthModel, proxyUrl } = {}) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const onClose = () => ctrl.abort();
  let upstream;
  try {
    res.on('close', onClose);
    upstream = await fetchUpstream(url, headers, body, timeoutMs, ctrl.signal, proxyUrl);
  } catch (err) {
    res.off('close', onClose);
    return { started: false, status: 0, completed: false, usage: null, completionChars: 0, error: err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unavailable', latency_ms: Date.now() - t0 };
  }
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    let errJson = null; try { errJson = text ? JSON.parse(text) : null; } catch {}
    // JANGAN tulis headers/error event di sini — caller v1.js masih bisa failover
    // ke provider lain. Headers hanya ditulis setelah upstream 2xx (line 324).
    res.off('close', onClose);
    return { started: false, status: upstream.status, completed: false, usage: null, completionChars: 0, error: 'upstream_status', upstreamError: errJson, latency_ms: Date.now() - t0 };
  }
  // Anthropic streaming headers — harus kompatibel dgn Claude Code
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const msgId = `msg_${Math.random().toString(36).slice(2,12)}`;
  // P2 (5-Why): message_start.usage.input_tokens always 0 because no estimate exists.
  // Why-1: The upstream hasn't returned yet — no usage object available at message_start time.
  // Why-2: Anthropic protocol requires input_tokens in message_start for accurate billing display.
  // Why-3: A hard-coded 0 misleads clients (Claude Code, etc.) that show usage per-turn.
  // Why-4: Prompt character length is available synchronously from body.messages before streaming.
  // Why-5: No pre-stream estimation logic exists despite body being available at call time.
  // Root cause: input_tokens hard-coded to 0 with no pre-stream prompt-length heuristic.
  // Fix: estimate from total character length of all message content using ~3.5 chars/token ratio.
  const estimatedInputTokens = (() => {
    if (!body?.messages) return 0;
    let chars = 0;
    for (const m of body.messages) {
      const c = m.content;
      if (typeof c === 'string') chars += c.length;
      else if (Array.isArray(c)) {
        for (const p of c) {
          if (typeof p === 'string') chars += p.length;
          else if (p?.text) chars += p.text.length;
          else if (p?.content) chars += String(p.content).length;
        }
      }
    }
    return Math.max(1, Math.round(chars / 3.5));
  })();
  // message_start
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: anthModel ?? body.model ?? 'unknown', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: estimatedInputTokens, output_tokens: 0 } } })}\n\n`);
  res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
  let usage = null;
  let completionChars = 0;
  let done = false;
  let buf = '';
  let textBlockClosed = false;
  let stopReason = null;  // null while stream active; resolved at message_delta
  let _anthSawContent = false;
  let _anthReasoningBuf = '';
  const toolMap = new Map(); // openai_index -> { anthIndex, id, name, started }
  let nextAnthIndex = 1;
  // Anthropic SSE ping event every 5s (Anthropic SDK clients require 'event: ping')
  const aping = setInterval(() => { if (!done && !res.writableEnded) try { res.write('event: ping\ndata: {}\n\n'); } catch {} }, 5000);
  aping.unref?.();

  // silent keepalive for proxy/CDN (longer interval)
  const ka = setInterval(() => { if (!done && !res.writableEnded) try { res.write(': keepalive\n\n'); } catch {} }, keepaliveMs);
  ka.unref?.();
  const emitTextDelta = (text) => {
    if (!text) return;
    completionChars += text.length;
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`);
  };
  const ensureTextClosed = () => {
    if (!textBlockClosed) {
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      textBlockClosed = true;
    }
  };
  let idleTimer = null;
  const bumpIdle = () => {
    if (!idleMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { ctrl.abort(); } catch {} }, idleMs);
    idleTimer.unref?.();
  };
  bumpIdle();
  try {
    for await (const chunk of upstream.body) {
      bumpIdle();
      buf += Buffer.from(chunk).toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { done = true; continue; }
          let obj = null; try { obj = JSON.parse(payload); } catch { continue; }
          if (obj.usage) { const nu = normalizeUsage(obj.usage); if (nu) usage = nu; }
          for (const c of obj.choices ?? []) {
            const d = c.delta ?? {};
            if (c.finish_reason === 'tool_calls') stopReason = 'tool_use';
            else if (c.finish_reason === 'length') stopReason = 'max_tokens';
            else if (c.finish_reason && c.finish_reason !== 'stop') stopReason = c.finish_reason === 'stop' ? 'end_turn' : c.finish_reason;
            if (typeof d.content === 'string' && d.content) { _anthSawContent = true; emitTextDelta(d.content); }
            // Reasoning TIDAK langsung di-emit sbg text (cegah duplikat utk model reasoning+content).
            // Di-buffer; hanya dipakai sbg fallback kalau stream tak punya content asli sama sekali.
            if (typeof d.reasoning_content === 'string' && d.reasoning_content) { if (_anthReasoningBuf.length < 1_000_000) _anthReasoningBuf += d.reasoning_content; }
            else if (typeof d.reasoning === 'string' && d.reasoning) { if (_anthReasoningBuf.length < 1_000_000) _anthReasoningBuf += d.reasoning; }
            for (const tc of d.tool_calls ?? []) {
              const oi = tc.index ?? 0;
              let entry = toolMap.get(oi);
              if (!entry) {
                entry = { anthIndex: nextAnthIndex++, id: tc.id ?? '', name: tc.function?.name ?? '', started: false, argsLen: 0, pendingArgs: '' };
                toolMap.set(oi, entry);
              }
              if (tc.id && !entry.id) entry.id = tc.id;
              if (tc.function?.name && !entry.name) entry.name = tc.function.name;
              const rawArgs = tc.function?.arguments ?? '';
              // beberapa upstream (NVIDIA NIM) kirim arguments sebagai OBJECT, bukan string —
              // stringify sekali supaya input_json_delta tetap valid.
              const argsFrag = typeof rawArgs === 'string' ? rawArgs : rawArgs ? JSON.stringify(rawArgs) : '';
              if (argsFrag) {
                completionChars += argsFrag.length;
                entry.argsLen += argsFrag.length;
                if (entry.started) {
                  res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: entry.anthIndex, delta: { type: 'input_json_delta', partial_json: argsFrag } })}\n\n`);
                } else {
                  entry.pendingArgs += argsFrag;
                }
              }
              // start tool block once we have id+name (after buffering args)
              if (!entry.started && entry.id && entry.name) {
                ensureTextClosed();
                res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: entry.anthIndex, content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } })}\n\n`);
                entry.started = true;
                stopReason = 'tool_use';
                if (entry.pendingArgs) {
                  res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: entry.anthIndex, delta: { type: 'input_json_delta', partial_json: entry.pendingArgs } })}\n\n`);
                  entry.pendingArgs = '';
                }
              }
            }
          }
        }
        if (done) break;
      }
      if (done) break;
    }
    if (!done && buf.trim()) {
      for (const line of buf.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let obj = null; try { obj = JSON.parse(payload); } catch { continue; }
        if (obj.usage) { const nu = normalizeUsage(obj.usage); if (nu) usage = nu; }
        for (const c of obj.choices ?? []) {
          const d = c.delta ?? {};
          if (c.finish_reason === 'tool_calls') stopReason = 'tool_use';
          if (typeof d.content === 'string' && d.content) emitTextDelta(d.content);
          for (const tc of d.tool_calls ?? []) {
            const oi = tc.index ?? 0;
            let entry = toolMap.get(oi);
            if (!entry) {
              entry = { anthIndex: nextAnthIndex++, id: tc.id ?? '', name: tc.function?.name ?? '', started: false, argsLen: 0, pendingArgs: '' };
              toolMap.set(oi, entry);
            }
            if (tc.id && !entry.id) entry.id = tc.id;
            if (tc.function?.name && !entry.name) entry.name = tc.function.name;
            const argsFrag = tc.function?.arguments ?? '';
            if (argsFrag) {
              completionChars += argsFrag.length;
              entry.argsLen += argsFrag.length;
              if (entry.started) {
                res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: entry.anthIndex, delta: { type: 'input_json_delta', partial_json: argsFrag } })}\n\n`);
              } else {
                entry.pendingArgs += argsFrag;
              }
            }
            if (!entry.started && entry.id && entry.name) {
              ensureTextClosed();
              res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: entry.anthIndex, content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } })}\n\n`);
              entry.started = true;
              stopReason = 'tool_use';
              if (entry.pendingArgs) {
                res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: entry.anthIndex, delta: { type: 'input_json_delta', partial_json: entry.pendingArgs } })}\n\n`);
                entry.pendingArgs = '';
              }
            }
          }
        }
      }
    }
  } catch {}
  finally { clearTimeout(idleTimer); clearInterval(aping); clearInterval(ka); res.off('close', onClose); }
  // P0 (5-Why): res.write() throws ERR_STREAM_WRITE_AFTER_END when client disconnects
  // during streaming — socket is closed but final event writes are still attempted.
  // Why-1: Writes crash because res.writableEnded not checked.
  // Why-2: Checking writableEnded is racy — client can disconnect between check and write.
  // Why-3: Node http.ServerResponse.write() throws synchronously on a dead socket.
  // Why-4: The finally{} block only cleans up timers/listeners; closing writes happen after.
  // Why-5: No defensive try/catch wrapping around the post-stream closing event block.
  // Root cause: unguarded res.write() calls in the closing block (lines 423-439).
  // Fix: wrap ALL closing writes in a single try/catch — catch is a no-op because
  // the socket is already gone and there's nothing meaningful to do.
  try {
  // FALLBACK reasoning-only (Anthropic path): hanya kalau stream TIDAK punya content asli DAN
  // tidak ada tool_use. Kalau ada tool call, reasoning tidak boleh jadi teks (mengotori hasil).
  if (!_anthSawContent && _anthReasoningBuf && !textBlockClosed && toolMap.size === 0) {
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: _anthReasoningBuf } })}\n\n`);
    _anthSawContent = true;
  }
  // close blocks
  if (!textBlockClosed) {
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
  }
  for (const entry of toolMap.values()) {
    if (entry.started) {
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: entry.anthIndex })}\n\n`);
    } else if (entry.id && entry.name) {
      // edge: tool never started because args never arrived but we have id/name — emit empty block
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: entry.anthIndex, content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: entry.anthIndex })}\n\n`);
    }
  }
  if (toolMap.size > 0) stopReason = 'tool_use';
  res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason || 'end_turn', stop_sequence: null }, usage: { output_tokens: usage?.completion_tokens ?? (completionChars ? Math.max(1, Math.round(completionChars/3.5)) : 0) } })}\n\n`);
  res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  } catch { /* client disconnected mid-close — socket gone, nothing to recover */ }
  // Hoisted: inputTok/outputTok dipakai di return di bawah — const di dalam try{} tidak terlihat di sana
  const inputTok = usage?.prompt_tokens ?? 0;
  const outputTok = usage?.completion_tokens ?? (completionChars ? Math.max(1, Math.round(completionChars/3.5)) : 0);
  if (!res.writableEnded) try { res.end(); } catch {}
  return { started: true, status: 200, completed: done || true, usage: usage ?? { prompt_tokens: inputTok, completion_tokens: outputTok, total_tokens: inputTok+outputTok, cached_tokens: 0 }, completionChars, error: null, latency_ms: Date.now() - t0 };
}

/** Collector delta utk pemakaian eksternal (kontrak stub; route v1 tak butuh — forwardSse internal). */
export function createDeltaCollector() {
  let completionChars = 0;
  return {
    addText(n = 0) {
      completionChars += Number(n) || 0;
    },
    chars() {
      return completionChars;
    },
  };
}
