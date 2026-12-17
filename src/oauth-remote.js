// The return path for a sign-in that was started on the phone: the service sends the phone's browser back to an https address on the
// signalling Worker, and this Mac collects the one-time code from there. Null when the phone is not paired over the Worker.
export function createRemoteReturn({ credentials, fetch: send = fetch, pollMs = 2000 }) {
  return async () => {
    const found = await credentials();
    if (!found?.signalUrl || !found.pairId || !found.token) return null;
    const base = String(found.signalUrl).replace(/\/+$/, "");
    return {
      redirectUri: `${base}/v1/o/${found.pairId}/callback`,
      pollMs,
      // Announce the state first: the Worker takes a return only for a state the Mac registered.
      async expect(state) {
        const response = await send(`${base}/v1/o/${found.pairId}/expect?state=${encodeURIComponent(state)}`, { headers: { authorization: `Bearer ${found.token}` }, signal: AbortSignal.timeout(10_000) });
        return response.ok;
      },
      async takeCode(state) {
        const response = await send(`${base}/v1/o/${found.pairId}/take?state=${encodeURIComponent(state)}`, { headers: { authorization: `Bearer ${found.token}` }, signal: AbortSignal.timeout(10_000) });
        return response.ok ? (await response.json())?.code ?? null : null;
      },
    };
  };
}
