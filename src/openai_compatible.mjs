const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function apiHeaders(config) {
  const apiKey = config.api_key_env ? process.env[config.api_key_env]?.trim() : '';
  if (config.api_key_env && !apiKey) {
    throw new Error('Authentication required. Set the configured API key environment variable and restart the daemon.');
  }
  if (apiKey && !/^[!-~]+$/.test(apiKey)) throw new Error('The configured API key is not a valid bearer token.');
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

export async function testOpenAICompatible(config) {
  let headers;
  try { headers = apiHeaders(config); } catch (err) { return { ok: false, message: err.message }; }
  const baseUrl = config.base_url.replace(/\/chat\/completions$/, '');
  try {
    const response = await fetch(`${baseUrl}/models`, {
      headers, redirect: 'manual', signal: AbortSignal.timeout(6000),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return { ok: true, message: 'The models endpoint responded. No completion was requested.' };
    return { ok: false, message: `The models endpoint returned HTTP ${response.status}. Some compatible servers only expose chat completions.` };
  } catch {
    return { ok: false, message: 'The models endpoint could not be reached.' };
  }
}

export async function runOpenAICompatible(config, { prompt, signal, onChunk }) {
  const fail = (error) => ({ ok: false, rc: 1, error });
  let headers;
  try { headers = apiHeaders(config); } catch (err) { return fail(err.message); }
  const suffix = config.base_url.endsWith('/chat/completions') ? '' : '/chat/completions';
  let response;
  try {
    response = await fetch(`${config.base_url}${suffix}`, {
      method: 'POST', headers, signal, redirect: 'manual',
      body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: prompt }], stream: false }),
    });
  } catch {
    return fail('OpenAI-compatible endpoint network request failed.');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const code = response.status;
    if (code >= 300 && code < 400) return fail('OpenAI-compatible endpoint returned a redirect. Configure the final URL.');
    return fail(`OpenAI-compatible endpoint rejected the request (HTTP ${code}).`);
  }

  const chunks = [];
  let size = 0;
  let result;
  try {
    if (!response.body) return fail('OpenAI-compatible endpoint returned no response body.');
    for await (const chunk of response.body) {
      onChunk?.();
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) return fail('OpenAI-compatible response exceeded 4 MiB.');
      chunks.push(chunk);
    }
    result = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    return fail('OpenAI-compatible endpoint returned an invalid or incomplete JSON response.');
  }
  if (result?.error) return fail('OpenAI-compatible endpoint reported a completion error.');
  const content = result?.choices?.[0]?.message?.content;
  const text = Array.isArray(content)
    ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
    : typeof content === 'string' ? content : '';
  const usage = result?.usage || {};
  const input = count(usage.prompt_tokens);
  return {
    ok: true, rc: 0, turns: 1, text: text.trim(),
    tokens: {
      input,
      cache_read: Math.min(input, count(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens)),
      output: count(usage.completion_tokens),
    },
  };
}
