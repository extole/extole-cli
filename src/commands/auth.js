import { Command, Option } from 'commander';
import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import { spawn } from 'child_process';
import { loadConfig, saveConfig, setProfile, getProfile, getDefaultAccount, setDefaultAccount, AUTH_BASE, API_BASE, IDP_BASE } from '../config.js';
import { apiJson } from '../api.js';

const IDP_CLIENT_ID = 'extole-cli';
const CALLBACK_PATH = '/oauth/callback';
const BROWSER_LOGIN_TIMEOUT_MS = 300_000;

function callbackPage({ success, heading, detail, account }) {
  const statusLine = success ? `Signed in${account ? ` as ${account}` : ''}.` : 'Sign-in did not complete.';
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Extole CLI</title>
<link rel="icon" type="image/png" href="https://idp.extole.com/favicon.png" />
<link rel="icon" type="image/ico" href="https://idp.extole.com/favicon.ico" />
<style>
html, body { margin: 0; padding: 0; width: 100%; min-height: 100%; }
body {
  font-family: Helvetica, Roboto, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.6;
  font-weight: 400;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  background: #f5f5f5;
  color: #777777;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
}
.container {
  max-width: 420px;
  width: calc(100% - 32px);
  background-color: #ffffff;
  padding: 32px;
  border-radius: 12px;
  box-shadow: 0 12px 24px rgba(0, 0, 0, 0.08);
  text-align: center;
  box-sizing: border-box;
}
.logo { width: clamp(140px, 30vw, 180px); height: auto; margin-bottom: 20px; }
h1 { font-size: 22px; margin: 0 0 12px; color: #111827; }
p.lede { margin: 8px 0; color: #333333; }
.status-message {
  margin: 16px 0 0;
  padding: 8px 10px;
  border-radius: 4px;
  font-size: 0.92rem;
  border: 1px solid ${success ? '#bbf7d0' : '#fecaca'};
  background: ${success ? '#f0fdf4' : '#fef2f2'};
  color: ${success ? '#15803d' : '#b91c1c'};
}
.details {
  background-color: #fafafa;
  border-radius: 8px;
  padding: 14px 16px;
  margin: 16px 0 0;
  font-size: 13px;
  color: #777777;
}
</style>
</head>
<body>
<div class="container">
  <img class="logo" src="https://idp.extole.com/images/extole-logo.svg" alt="Extole" />
  <h1>${heading}</h1>
  <p class="lede">${detail}</p>
  <div class="status-message">${statusLine}</div>
  <div class="details">You can close this tab and return to the terminal.</div>
</div>
</body>
</html>`;
}

function openBrowser(url) {
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd.exe' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).unref();
  } catch { /* the printed URL is still available to open manually */ }
}

function waitForCallback(server, expectedState) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error(`Timed out after ${BROWSER_LOGIN_TIMEOUT_MS / 1000}s waiting for the browser sign-in to complete.`));
    }, BROWSER_LOGIN_TIMEOUT_MS);

    server.on('request', (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname !== CALLBACK_PATH) {
        response.writeHead(404).end();
        return;
      }
      clearTimeout(timer);

      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      const page = error
        ? callbackPage({ success: false, heading: 'Sign-in failed', detail: `Error: ${error}` })
        : callbackPage({ success: true, heading: "You're signed in", detail: 'Extole CLI received your credentials.' });
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(page);
      server.close();

      if (error) { reject(new Error(`Identity provider returned an error: ${error}`)); return; }
      if (state !== expectedState) { reject(new Error('State mismatch — this callback did not match the sign-in that started it.')); return; }
      if (!code) { reject(new Error('Identity provider did not return an authorization code.')); return; }
      resolve(code);
    });
  });
}

async function browserLogin({ interactive = false } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  const params = {
    response_type: 'code',
    client_id: IDP_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  if (interactive) params.select_client = 'true';

  const loginUrl = new URL('/oauth2/authorize', IDP_BASE);
  loginUrl.search = new URLSearchParams(params).toString();

  console.log(`Opening your browser to sign in...\nIf it doesn't open, visit:\n  ${loginUrl}\n`);
  openBrowser(loginUrl.toString());

  const code = await waitForCallback(server, state);

  const tokenResponse = await fetch(new URL('/oauth2/token', IDP_BASE), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: IDP_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  if (!tokenResponse.ok) {
    const text = await tokenResponse.text();
    throw new Error(`Identity provider token exchange failed (${tokenResponse.status}): ${text}`);
  }
  const tokenBody = await tokenResponse.json();
  if (!tokenBody.access_token) throw new Error('Identity provider returned no access token.');
  return tokenBody.access_token;
}

async function resolveClientIdByShortName(accountName, idpToken, verbose) {
  const clients = await apiJson('/v4/clients', idpToken, { verbose, baseUrl: API_BASE });
  const match = clients.find(client => (client.short_name || '').toLowerCase() === accountName.toLowerCase());
  if (!match) {
    throw new Error(`no client found with short name "${accountName}".`);
  }
  return match.client_id;
}

async function mintClientToken(idpToken, clientId, verbose) {
  const minted = await apiJson('/v4/tokens', idpToken, {
    method: 'POST',
    body: JSON.stringify(clientId ? { client_id: clientId } : {}),
    verbose,
    baseUrl: AUTH_BASE,
  });
  if (!minted.access_token) throw new Error('token mint returned no access_token.');
  return minted.access_token;
}

async function resolveAccountLabel(token, verbose) {
  try {
    const tokenInfo = await apiJson('/v4/tokens', token, { baseUrl: AUTH_BASE, verbose });
    const clientId = tokenInfo?.client_id;
    if (!clientId) return null;
    const clientInfo = await apiJson(`/v4/clients/${clientId}`, token, { baseUrl: API_BASE, verbose });
    return clientInfo?.short_name || clientId;
  } catch {
    return null;
  }
}

export function authCommand() {
  const auth = new Command('auth')
    .description('Manage Extole credentials');

  auth
    .command('login')
    .description('Save a token for an account')
    .allowExcessArguments(false)
    .option('--account <name>', 'Account to use. With --token: local label to save it under (defaults to "default"). With a browser sign-in (default): which account to sign in to by short name — skips the browser\'s account picker when given')
    .option('--token <token>', 'Extole bearer token — skips the browser sign-in')
    .option('--browser', 'Sign in via your browser (default behavior — pass explicitly for clarity in scripts)')
    .option('--set-default', 'Set this account as the default')
    .addHelpText('after', `
Examples:
  extole auth login                                  # sign in via your browser (default)
  extole auth login --account acme                   # sign in directly to a known account by short name
  extole auth login --token TOKEN
  extole auth login --token TOKEN --account acme --set-default
  extole auth login --token TOKEN --account staging`)
    .action(async function() {
      const opts = this.opts();
      if (opts.token && opts.browser) {
        console.error('Error: pass either --token or --browser, not both.');
        process.exit(2);
      }

      let trimmedToken;
      let account = opts.account;
      if (opts.browser || !opts.token) {
        try {
          const idpToken = await browserLogin({ interactive: !opts.account });
          const chosenClientId = opts.account
            ? await resolveClientIdByShortName(opts.account, idpToken, opts.verbose)
            : undefined;
          trimmedToken = await mintClientToken(idpToken, chosenClientId, opts.verbose);
          account = opts.account || (await resolveAccountLabel(trimmedToken, opts.verbose)) || 'default';
        } catch (error) {
          console.error(`Error: ${error.message}`);
          process.exit(1);
        }
      } else {
        trimmedToken = opts.token.trim();
        if (!trimmedToken || trimmedToken.length < 10) {
          console.error('Error: token appears invalid (too short).');
          process.exit(2);
        }
        if (!account) {
          account = (await resolveAccountLabel(trimmedToken, opts.verbose)) || 'default';
        }
      }

      const config = loadConfig();
      const isFirst = Object.keys(config).filter(k => !k.startsWith('_')).length === 0;
      const isDefault = opts.setDefault || isFirst;
      setProfile(account, { token: trimmedToken });
      if (isDefault) {
        setDefaultAccount(account);
        console.log(`Token saved to account "${account}" (default).`);
      } else {
        console.log(`Token saved to account "${account}".`);
      }
    });

  auth
    .command('logout')
    .description('Remove saved token for an account')
    .allowExcessArguments(false)
    .addOption(
      new Option('--account <name>', 'Account to log out')
        .default(getDefaultAccount())
        .env('EXTOLE_ACCOUNT')
    )
    .addHelpText('after', `
Examples:
  extole auth logout --account acme
  extole auth logout`)
    .action(function() {
      const { account } = this.opts();
      if (!account) {
        console.error('Error: --account NAME is required (no default account set).');
        process.exit(2);
      }
      const config = loadConfig();
      if (config[account]) {
        delete config[account];
        if (config._default === account) delete config._default;
        saveConfig(config);
        console.log(`Account "${account}" removed.`);
      } else {
        console.log(`No account "${account}" found.`);
      }
    });

  auth
    .command('default')
    .description('Set the default account')
    .allowExcessArguments(false)
    .argument('<account>', 'Account name to set as default')
    .addHelpText('after', `
Examples:
  extole auth default acme`)
    .action((account) => {
      const config = loadConfig();
      if (!config[account]) {
        console.error(`No account "${account}" found. Run \`extole auth list\` to see saved accounts.`);
        process.exit(2);
      }
      setDefaultAccount(account);
      console.log(`Default account set to "${account}".`);
    });

  auth
    .command('list')
    .description('List all saved accounts')
    .allowExcessArguments(false)
    .addHelpText('after', `
Examples:
  extole auth list`)
    .action(() => {
      const config = loadConfig();
      const defaultAccount = getDefaultAccount();
      const accounts = Object.keys(config).filter(k => !k.startsWith('_'));
      if (accounts.length === 0) {
        console.log('No accounts saved. Run `extole auth login --token TOKEN --account NAME` to add one.');
        return;
      }
      for (const name of accounts) {
        const token = config[name]?.token;
        const masked = token
          ? (token.length > 12 ? token.slice(0, 8) + '...' + token.slice(-4) : '***')
          : '(no token)';
        const marker = name === defaultAccount ? '  (default)' : '';
        console.log(`${name.padEnd(20)}  ${masked}${marker}`);
      }
    });

  auth
    .command('token')
    .description('Print the raw token for an account (for piping into other tools)')
    .allowExcessArguments(false)
    .addOption(
      new Option('--account <name>', 'Account to read token from')
        .default(getDefaultAccount())
        .env('EXTOLE_ACCOUNT')
    )
    .addHelpText('after', `
Examples:
  extole auth token
  extole auth token --account acme
  extole auth token | pbcopy
  some-tool --token $(extole auth token)`)
    .action(function() {
      const { account } = this.opts();
      if (!account) {
        console.error('Error: --account NAME is required (no default account set).');
        process.exit(2);
      }
      const profile = getProfile(account);
      const token = profile?.token;
      if (!token) {
        console.error(`No token for account "${account}". Run \`extole auth login --token TOKEN --account NAME\`.`);
        process.exit(2);
      }
      process.stderr.write('# treat this token as a credential — do not log or share\n');
      process.stdout.write(token + '\n');
    });

  auth
    .command('status')
    .description('Show token and verify connectivity')
    .allowExcessArguments(false)
    .addOption(
      new Option('--account <name>', 'Account to check')
        .default(getDefaultAccount())
        .env('EXTOLE_ACCOUNT')
    )
    .addHelpText('after', `
Examples:
  extole auth status
  extole auth status --account acme`)
    .action(async function() {
      const { account } = this.opts();
      if (!account) {
        console.error('Error: --account NAME is required (no default account set).');
        process.exit(2);
      }
      const profile = getProfile(account);
      const token = profile?.token;
      if (!token) {
        console.error(`No token for account "${account}". Run \`extole auth login --token TOKEN --account NAME\`.`);
        process.exit(2);
      }
      const masked = token.length > 12 ? token.slice(0, 8) + '...' + token.slice(-4) : '***';
      console.log(`Account: ${account}`);
      console.log(`Token:   ${masked}`);
      try {
        const start = Date.now();
        await apiJson('/v6/report-types?limit=1', token);
        const ms = Date.now() - start;
        console.log(`Ping:    ${ms}ms — OK`);
      } catch (e) {
        console.error(`Ping failed: ${e.message}`);
        process.exit(1);
      }
    });

  return auth;
}
