// Authentication: explicit SPROK_TOKEN or keyless GitHub Actions OIDC exchange.
// Never logs or returns tokens in error messages.

export async function resolveAuth({ url, slug, token, env = process.env, fetchImpl = fetch }) {
  if (token) {
    return { token, source: 'token', grantedMode: null };
  }
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new Error(
      'Missing Sprok credentials. Pass SPROK_TOKEN or grant "permissions: id-token: write" in GitHub Actions for keyless OIDC.',
    );
  }
  const sep = reqUrl.includes('?') ? '&' : '?';
  const oidcUrl = `${reqUrl}${sep}audience=${encodeURIComponent(url)}`;
  const idRes = await fetchImpl(oidcUrl, {
    headers: { Authorization: `Bearer ${reqToken}`, Accept: 'application/json' },
  });
  if (!idRes.ok) {
    throw new Error(`Failed to request GitHub OIDC token (HTTP ${idRes.status}).`);
  }
  const idJson = await idRes.json();
  if (!idJson?.value) {
    throw new Error('GitHub OIDC response did not contain a token value.');
  }
  const exRes = await fetchImpl(`${url}/api/v1/auth/github-oidc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token: idJson.value, artifact: slug }),
  });
  const exText = await exRes.text();
  let exBody = {};
  try {
    exBody = exText ? JSON.parse(exText) : {};
  } catch {
    exBody = {};
  }
  if (!exRes.ok) {
    const msg = exBody?.error?.message || `HTTP ${exRes.status}`;
    throw new Error(`Sprok GitHub OIDC exchange refused: ${msg}`);
  }
  if (!exBody.token) {
    throw new Error('Sprok GitHub OIDC exchange returned no session token.');
  }
  return {
    token: exBody.token,
    source: 'oidc',
    grantedMode: exBody.mode || null,
    artifactId: exBody.artifact_id || null,
    slug: exBody.slug || slug,
    expiresAt: exBody.expires_at || null,
  };
}
