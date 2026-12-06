/**
 * A fetch-compatible function driven by a handler. The handler returns
 * either a Response, or a plain object that becomes a JSON response:
 * `{ status, body, headers }`. Returning nothing means "unstubbed request",
 * which fails with the offending URL.
 */
export function fakeFetch(handler) {
  return async (input, init = {}) => {
    const request = {
      url: String(input),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: lowerHeaders(init.headers),
      body: init.body,
    };
    const response = await handler(request);
    if (response == null) {
      throw new Error(`Unstubbed fetch: ${request.method} ${request.url}`);
    }
    if (response instanceof Response) return response;
    return new Response(JSON.stringify(response.body ?? null), {
      status: response.status ?? 200,
      headers: response.headers ?? { 'content-type': 'application/json' },
    });
  };
}

/** Replace globalThis.fetch for one test; call the result to restore. */
export function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(handler);
  return () => {
    globalThis.fetch = original;
  };
}

function lowerHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

export function header(request, name) {
  return request.headers[name.toLowerCase()];
}

/** Counting wrapper so tests can assert "called exactly N times". */
export function counter(handler) {
  const calls = [];
  const wrapped = async (request) => {
    calls.push(request);
    return handler(request);
  };
  wrapped.calls = calls;
  return wrapped;
}
