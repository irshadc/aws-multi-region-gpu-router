// Custom sign-in page against the existing Cognito user pool (USER_PASSWORD_AUTH, no hosted UI).
// The ID token is handed to the router once, which keeps it in an HttpOnly session cookie.
const $ = id => document.getElementById(id);
const REFRESH_KEY = 'router.refresh';
const REFRESH_BEFORE_S = 300;

class CognitoError extends Error {}

async function cognitoCall(region, target, body) {
  const response = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AWSCognitoIdentityProviderService.${target}` },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new CognitoError(data.message ?? data.__type ?? `Cognito HTTP ${response.status}`);
  return data;
}

async function startSession(idToken) {
  const response = await fetch('/v1/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id_token: idToken }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
  return body.data;
}

export async function signIn() {
  const cfg = (await (await fetch('/v1/auth/config')).json()).data;
  const call = (target, body) => cognitoCall(cfg.region, target, { ClientId: cfg.client_id, ...body });

  // Renew the ID token shortly before it expires so telemetry and playback keep working.
  const scheduleRefresh = expiresAt => {
    const delayMs = Math.max(10_000, (expiresAt - REFRESH_BEFORE_S) * 1000 - Date.now());
    setTimeout(async () => {
      const refreshToken = sessionStorage.getItem(REFRESH_KEY);
      if (!refreshToken) return;
      try {
        const out = await call('InitiateAuth', { AuthFlow: 'REFRESH_TOKEN_AUTH', AuthParameters: { REFRESH_TOKEN: refreshToken } });
        scheduleRefresh((await startSession(out.AuthenticationResult.IdToken)).expires_at);
      } catch {
        sessionStorage.removeItem(REFRESH_KEY);
        location.reload(); // back to the sign-in page
      }
    }, delayMs);
  };

  const showSignedIn = user => {
    $('login').hidden = true;
    $('dashboard').hidden = false;
    $('signed-in-user').textContent = user ?? '';
    $('sign-out').hidden = false;
  };

  $('sign-out').addEventListener('click', async () => {
    sessionStorage.removeItem(REFRESH_KEY);
    await fetch('/v1/session', { method: 'DELETE' });
    location.reload();
  });

  const existing = await fetch('/v1/session');
  if (existing.ok) {
    const who = (await existing.json()).data;
    showSignedIn(who.email ?? who.username);
    if (who.expires_at) scheduleRefresh(who.expires_at);
    return;
  }

  $('login').hidden = false;
  $('login-user').focus();
  await new Promise(resolve => {
    let challenge = null;
    $('login-form').addEventListener('submit', async event => {
      event.preventDefault();
      $('login-error').textContent = '';
      $('login-submit').disabled = true;
      const username = $('login-user').value.trim();
      try {
        let out;
        if (challenge) {
          out = await call('RespondToAuthChallenge', {
            ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: challenge,
            ChallengeResponses: { USERNAME: username, NEW_PASSWORD: $('login-new-password').value },
          });
        } else {
          out = await call('InitiateAuth', {
            AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: username, PASSWORD: $('login-password').value },
          });
        }
        if (out.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
          challenge = out.Session;
          $('new-password-field').hidden = false;
          $('login-new-password').focus();
          $('login-error').textContent = 'Set a new password to finish signing in.';
          return;
        }
        if (!out.AuthenticationResult) throw new Error(`Unsupported sign-in step: ${out.ChallengeName}`);
        const session = await startSession(out.AuthenticationResult.IdToken);
        sessionStorage.setItem(REFRESH_KEY, out.AuthenticationResult.RefreshToken);
        $('login-password').value = '';
        showSignedIn(session.email ?? username);
        scheduleRefresh(session.expires_at);
        resolve();
      } catch (error) {
        $('login-error').textContent = error.message;
      } finally {
        $('login-submit').disabled = false;
      }
    });
  });
}
