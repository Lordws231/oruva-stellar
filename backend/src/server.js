// HTTP server for the Oruva Intents Tester API.
//
// Serves the testnet sandbox API plus the developer dashboard and
// docs pages, so one public subdomain can host everything external
// developers need. Testnet only: the tester surface rejects live
// keys and moves no real funds.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTesterApi } from './testerApi.js';

const DEFAULT_DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../dashboard');
const MAX_BODY_BYTES = 65536;

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-api-key, idempotency-key',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  response.end(payload);
}

function sendHtml(response, html) {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'access-control-allow-origin': '*',
  });
  response.end(html);
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const groqModelProvider = process.env.GROQ_API_KEY ? async ({ message, groundedAnswer }) => {
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: 'You are David, the Oruva Intents AI assistant. Answer only from the grounded Oruva information provided. Never invent quotes, statuses, fees or outcomes. Keep answers short.' },
        { role: 'user', content: `Question: ${message}\nGrounded Oruva information: ${groundedAnswer}` },
      ],
      max_tokens: 300,
    }),
  });
  if (!response.ok) throw new Error('model provider unavailable');
  const data = await response.json();
  return data.choices?.[0]?.message?.content ?? groundedAnswer;
} : null;

export function createTesterHttpServer({
  api = createTesterApi({
    persistFile: process.env.ORUVA_DATA_FILE || (process.env.ORUVA_PERSIST === '1' ? 'data/oruva-intents-state.json' : null),
    adminIds: (process.env.ORUVA_ADMIN_IDS || '').split(',').map((v) => v.trim()).filter(Boolean),
    modelProvider: groqModelProvider,
  }),
  dashboardDir = DEFAULT_DASHBOARD_DIR,
} = {}) {
  const captchaChallenges = new Map();

  const turnstileSiteKey = process.env.TURNSTILE_SITE_KEY ?? '';
  const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY ?? '';
  const turnstileEnabled = Boolean(turnstileSiteKey && turnstileSecretKey);

  function issueCaptcha() {
    if (turnstileEnabled) return { provider: 'turnstile', siteKey: turnstileSiteKey };
    const a = 2 + Math.floor(Math.random() * 8);
    const b = 2 + Math.floor(Math.random() * 8);
    const challengeId = `captcha-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    captchaChallenges.set(challengeId, { answer: String(a + b), expiresAt: Date.now() + 5 * 60000 });
    return { provider: 'math', challengeId, question: `What is ${a} + ${b}?` };
  }

  async function verifyCaptcha(body = {}) {
    if (turnstileEnabled) {
      if (!body.captchaToken) return false;
      try {
        const form = new URLSearchParams({ secret: turnstileSecretKey, response: String(body.captchaToken) });
        const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form,
        }).then((r) => r.json());
        return result.success === true;
      } catch {
        return false;
      }
    }
    const challenge = captchaChallenges.get(body.captchaId);
    if (!challenge) return false;
    captchaChallenges.delete(body.captchaId);
    if (challenge.expiresAt < Date.now()) return false;
    return String(body.captchaAnswer ?? '').trim() === challenge.answer;
  }
  function openApiSpec() {
    const op = (summary) => ({ summary, security: [{ apiKey: [] }], responses: { 200: { description: 'Success' }, 400: { description: 'Validation or authorization error' } } });
    return {
      openapi: '3.0.3',
      info: { title: 'Oruva Intents Tester API', version: '1.0.0', description: 'Testnet sandbox API. No live money. Users pay all fees including the 10% Oruva platform fee. Ramp minimum $0.5, $5 on routes whose fixed costs require it.' },
      servers: [{ url: 'https://intents.oruva.com.ng/tester/v1' }],
      components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' }, sessionToken: { type: 'apiKey', in: 'header', name: 'x-session-token' } } },
      paths: {
        '/health': { get: op('Service health') },
        '/tokens': { get: op('List supported assets and networks') },
        '/swap/quote': { post: op('Request a dry or committed swap quote') },
        '/swap/deposit/submit': { post: op('Submit a sandbox deposit for a committed quote') },
        '/swap/status': { get: op('Retrieve swap status by deposit memo or swap id') },
        '/swap/orders': { get: op('List limit orders'), post: op('Create a limit order') },
        '/intents/quote': { post: op('Request a tester intent quote') },
        '/intents/submit': { post: op('Submit a quoted intent with an idempotency key') },
        '/account/applications': { get: op('List applications'), post: op('Create an application') },
        '/account/keys': { get: op('List API keys'), post: op('Create a scoped expiring key') },
        '/account/webhooks': { get: op('List webhook endpoints'), post: op('Create a webhook endpoint') },
        '/account/logs': { get: op('API request logs') },
        '/account/usage': { get: op('Usage and analytics from actual sandbox records') },
        '/register': { post: op('Register with Master ID and Master Key') },
        '/signin': { post: op('Sign in with Master ID and Master Key') },
        '/auth/email/register': { post: op('Register with email and password, returns authenticator setup') },
        '/auth/email/verify-totp': { post: op('Verify authenticator code and finish email registration') },
        '/auth/email/signin': { post: op('Sign in with email, password and authenticator code') },
        '/auth/wallet/challenge': { post: op('Request a wallet signature challenge') },
        '/auth/wallet/verify': { post: op('Verify a wallet signature to sign in or sign up') },
        '/auth/passkey/register/options': { post: op('Passkey registration options') },
        '/auth/passkey/register/verify': { post: op('Verify passkey registration') },
        '/auth/passkey/options': { post: op('Passkey sign-in options') },
        '/auth/passkey/verify': { post: op('Verify passkey sign-in') },
        '/account/auth/methods': { get: op('List sign-in methods for the account') },
        '/account/auth/totp/setup': { post: op('Start authenticator setup') },
        '/account/auth/totp/verify': { post: op('Verify and enable the authenticator') },
        '/account/auth/email/link': { post: op('Link email and password to the account') },
        '/account/auth/wallet/link': { post: op('Link a wallet to the account') },
        '/account/auth/passkey/link': { post: op('Link a passkey to the account') },
        '/ai/intent': { post: op('AI assistant: turn a natural language request into a prepared quote. Execution always requires user confirmation') },
        '/ai/consumer/chat': { post: op('Consumer AI: intent understanding, explanations and guidance') },
        '/ai/consumer/explain-status': { post: op('Consumer AI: explain the recorded transaction status and next action') },
        '/ai/developer/chat': { post: op('Developer AI Copilot: documentation answers and code examples') },
        '/ai/developer/playground': { post: op('Developer AI: validate a playground request structure and generate code') },
        '/ai/developer/debug': { post: op('Developer AI: diagnose an API error') },
        '/account/ai/audit': { get: op('AI usage audit for the account') },
        '/ai/conversations': { post: op('Create an AI conversation'), get: op('List AI conversations') },
        '/ai/developer/generate-code': { post: op('Generate a code draft from the API contract') },
        '/ai/developer/build-integration': { post: op('Generate an integration plan') },
        '/ai/admin/overview': { get: op('AI overview metrics from actual records') },
        '/ai/admin/knowledge': { get: op('AI knowledge source registry') },
        '/ai/admin/evaluations/run': { post: op('Run the AI evaluation suite') },
      },
    };
  }

  async function servePage(response, fileName) {
    const html = await readFile(join(dashboardDir, fileName), 'utf8');
    sendHtml(response, html);
  }

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname.replace(/\/$/, '') || '/';
      const method = request.method ?? 'GET';
      const startedAt = Date.now();
      if (path.startsWith('/tester/v1/') && request.headers['x-api-key']) {
        response.on('finish', () => {
          if (method === 'POST') api.persist();
          api.recordRequestLog({
            headers: request.headers,
            entry: {
              endpoint: `${method} ${path}`,
              httpStatus: response.statusCode,
              durationMs: Date.now() - startedAt,
              at: new Date().toISOString(),
            },
          });
        });
      }

      if (method === 'OPTIONS') {
        sendJson(response, 204, {});
        return;
      }
      if (method === 'GET' && path === '/') {
        await servePage(response, 'landing.html');
        return;
      }
      if (method === 'GET' && path === '/index.html') {
        await servePage(response, 'index.html');
        return;
      }
      if (method === 'GET' && path === '/docs.html') {
        await servePage(response, 'docs.html');
        return;
      }
      if (method === 'GET' && path === '/wallet') {
        await servePage(response, 'wallet.html');
        return;
      }
      if (method === 'GET' && (path === '/dev' || path === '/register' || path === '/signin')) {
        await servePage(response, 'index.html');
        return;
      }
      if (method === 'GET' && (path === '/developers' || path === '/developers/playground' || path === '/developers/dashboard' || path === '/developers/sign-in')) {
        await servePage(response, 'index.html');
        return;
      }
      if (method === 'GET' && (path === '/developers/docs' || path === '/developers/api-reference' || path === '/developers/sdks')) {
        await servePage(response, 'docs.html');
        return;
      }
      if (method === 'GET' && path === '/developers/status') {
        await servePage(response, 'status.html');
        return;
      }
      if (method === 'GET' && path === '/status') {
        await servePage(response, 'status.html');
        return;
      }
      if (method === 'GET' && path === '/terms.html') {
        await servePage(response, 'terms.html');
        return;
      }
      if (method === 'GET' && path === '/tester/v1/health') {
        sendJson(response, 200, api.health());
        return;
      }
      if (method === 'GET' && path === '/tester/v1/captcha') {
        sendJson(response, 200, issueCaptcha());
        return;
      }
      if (method === 'POST' && path === '/tester/v1/register') {
        const body = await readJsonBody(request);
        if (!(await verifyCaptcha(body))) {
          sendJson(response, 400, { error: 'captcha verification failed' });
          return;
        }
        sendJson(response, 201, api.register({ body }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/signin') {
        const body = await readJsonBody(request);
        if (!(await verifyCaptcha(body))) {
          sendJson(response, 400, { error: 'captcha verification failed' });
          return;
        }
        sendJson(response, 200, api.signIn({ body }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/keys') {
        sendJson(response, 201, api.createSubKey({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/keys') {
        sendJson(response, 200, api.listKeys({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/keys/delete') {
        sendJson(response, 200, api.deleteSubKey({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      const revokeMatch = path.match(/^\/tester\/v1\/account\/keys\/([^/]+)\/revoke$/);
      if (method === 'POST' && revokeMatch) {
        sendJson(response, 200, api.revokeSubKey({
          headers: request.headers,
          params: { keyId: decodeURIComponent(revokeMatch[1]) },
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/applications') {
        sendJson(response, 201, api.createApplication({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/applications') {
        sendJson(response, 200, api.listApplications({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/logs') {
        sendJson(response, 200, api.listLogs({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/usage') {
        sendJson(response, 200, api.usage({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/webhooks') {
        sendJson(response, 201, api.createWebhook({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/webhooks') {
        sendJson(response, 200, api.listWebhooks({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/webhooks/deliveries') {
        sendJson(response, 200, api.listWebhookDeliveries({ headers: request.headers }));
        return;
      }
      const webhookTestMatch = path.match(/^\/tester\/v1\/account\/webhooks\/([^/]+)\/test$/);
      if (method === 'POST' && webhookTestMatch) {
        sendJson(response, 200, await api.testWebhook({ headers: request.headers, params: { webhookId: decodeURIComponent(webhookTestMatch[1]) } }));
        return;
      }
      const webhookDisableMatch = path.match(/^\/tester\/v1\/account\/webhooks\/([^/]+)\/disable$/);
      if (method === 'POST' && webhookDisableMatch) {
        sendJson(response, 200, api.disableWebhook({ headers: request.headers, params: { webhookId: decodeURIComponent(webhookDisableMatch[1]) } }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/production-access') {
        sendJson(response, 201, api.requestProductionAccess({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/openapi.json') {
        sendJson(response, 200, openApiSpec());
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/email/register') {
        const body = await readJsonBody(request);
        if (!(await verifyCaptcha(body))) { sendJson(response, 400, { error: 'captcha verification failed' }); return; }
        sendJson(response, 201, api.emailRegister({ body }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/email/verify-totp') {
        sendJson(response, 201, api.emailVerifyTotp({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/email/signin') {
        sendJson(response, 200, api.emailSignIn({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/wallet/challenge') {
        sendJson(response, 200, api.walletChallenge({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/wallet/verify') {
        sendJson(response, 200, api.walletVerify({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/passkey/register/options') {
        sendJson(response, 200, api.passkeyRegisterOptions({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/passkey/register/verify') {
        sendJson(response, 201, api.passkeyRegisterVerify({ body: await readJsonBody(request), host: String(request.headers.host ?? '').split(':')[0] }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/passkey/options') {
        sendJson(response, 200, api.passkeyOptions({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/auth/passkey/verify') {
        sendJson(response, 200, api.passkeyVerify({ body: await readJsonBody(request), host: String(request.headers.host ?? '').split(':')[0] }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/auth/methods') {
        sendJson(response, 200, api.authMethods({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/auth/totp/setup') {
        sendJson(response, 200, api.totpSetup({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/auth/totp/verify') {
        sendJson(response, 200, api.totpVerifySetup({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/auth/email/link') {
        sendJson(response, 200, api.linkEmail({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/auth/wallet/link') {
        sendJson(response, 200, api.linkWallet({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/account/auth/passkey/link') {
        sendJson(response, 200, api.linkPasskey({ headers: request.headers, body: await readJsonBody(request), host: String(request.headers.host ?? '').split(':')[0] }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/intent') {
        sendJson(response, 200, await api.aiIntent({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/consumer/chat') {
        sendJson(response, 200, await api.aiConsumerChat({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/consumer/explain-status') {
        sendJson(response, 200, api.aiExplainStatus({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/developer/chat') {
        sendJson(response, 200, await api.aiDeveloperChat({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/developer/playground') {
        sendJson(response, 200, api.aiPlaygroundAssist({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/developer/debug') {
        sendJson(response, 200, api.aiDebug({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/conversations') {
        sendJson(response, 201, api.aiCreateConversation({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/ai/conversations') {
        sendJson(response, 200, api.aiListConversations({ headers: request.headers }));
        return;
      }
      const aiMessageMatch = path.match(/^\/tester\/v1\/ai\/conversations\/([^/]+)\/messages$/);
      if (method === 'POST' && aiMessageMatch) {
        sendJson(response, 200, await api.aiConversationMessage({ headers: request.headers, params: { conversationId: aiMessageMatch[1] }, body: await readJsonBody(request) }));
        return;
      }
      const aiFeedbackMatch = path.match(/^\/tester\/v1\/ai\/conversations\/([^/]+)\/feedback$/);
      if (method === 'POST' && aiFeedbackMatch) {
        sendJson(response, 200, api.aiConversationFeedback({ headers: request.headers, params: { conversationId: aiFeedbackMatch[1] }, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/developer/generate-code') {
        sendJson(response, 200, api.aiGenerateCode({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/developer/build-integration') {
        sendJson(response, 200, api.aiBuildIntegration({ headers: request.headers, body: await readJsonBody(request) }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/ai/admin/overview') {
        sendJson(response, 200, api.aiAdminOverview({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/ai/admin/knowledge') {
        sendJson(response, 200, api.aiAdminKnowledge({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/ai/admin/evaluations/run') {
        sendJson(response, 200, await api.aiRunEvaluations({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/account/ai/audit') {
        sendJson(response, 200, api.aiAudit({ headers: request.headers }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/keys') {
        sendJson(response, 201, api.issueTesterKey({ body: await readJsonBody(request) }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/intents/quote') {
        sendJson(response, 200, await api.quote({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/intents/submit') {
        sendJson(response, 200, await api.submit({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/tokens') {
        sendJson(response, 200, api.tokens());
        return;
      }
      if (method === 'POST' && path === '/tester/v1/swap/quote') {
        sendJson(response, 200, await api.swapQuote({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/swap/deposit/submit') {
        sendJson(response, 200, api.swapDepositSubmit({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/swap/status') {
        sendJson(response, 200, api.swapStatus({
          headers: request.headers,
          query: { depositMemo: url.searchParams.get('depositMemo') },
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/swap/generate-intent') {
        sendJson(response, 200, api.swapGenerateIntent({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/swap/submit-intent') {
        sendJson(response, 200, api.swapSubmitIntent({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'POST' && path === '/tester/v1/swap/orders') {
        sendJson(response, 201, api.createOrder({
          headers: request.headers,
          body: await readJsonBody(request),
        }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/swap/orders') {
        sendJson(response, 200, api.listOrders({ headers: request.headers }));
        return;
      }
      if (method === 'GET' && path === '/tester/v1/swap/balances') {
        sendJson(response, 200, api.swapBalances({ headers: request.headers }));
        return;
      }
      const orderMatch = path.match(/^\/tester\/v1\/swap\/orders\/([^/]+)(?:\/(fund|simulate-fill|cancel))?$/);
      if (orderMatch) {
        const orderId = decodeURIComponent(orderMatch[1]);
        const action = orderMatch[2];
        if (method === 'GET' && !action) {
          sendJson(response, 200, api.getOrder({ headers: request.headers, params: { orderId } }));
          return;
        }
        if (method === 'POST' && action === 'fund') {
          sendJson(response, 200, api.fundOrder({
            headers: request.headers,
            params: { orderId },
            body: await readJsonBody(request),
          }));
          return;
        }
        if (method === 'POST' && action === 'simulate-fill') {
          sendJson(response, 200, api.simulateFillOrder({
            headers: request.headers,
            params: { orderId },
            body: await readJsonBody(request),
          }));
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          sendJson(response, 200, api.cancelOrder({ headers: request.headers, params: { orderId } }));
          return;
        }
      }
      if (method === 'POST' && path === '/tester/v1/reset') {
        sendJson(response, 200, api.reset({ headers: request.headers }));
        return;
      }
      const intentMatch = path.match(/^\/tester\/v1\/intents\/([^/]+)(?:\/(refund|simulate-fill))?$/);
      if (intentMatch) {
        const params = { intentId: decodeURIComponent(intentMatch[1]) };
        const action = intentMatch[2];
        if (method === 'GET' && !action) {
          sendJson(response, 200, api.status({ headers: request.headers, params }));
          return;
        }
        if (method === 'POST' && action === 'refund') {
          sendJson(response, 200, api.refund({ headers: request.headers, params }));
          return;
        }
        if (method === 'POST' && action === 'simulate-fill') {
          sendJson(response, 200, api.simulateFill({ headers: request.headers, params }));
          return;
        }
      }
      sendJson(response, 404, { error: 'route not found' });
    } catch (error) {
      sendJson(response, 400, {
        error: String(error && error.message ? error.message : error),
      });
    }
  });
}

const isMain = process.argv[1]
  && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  createTesterHttpServer().listen(port, () => {
    console.log(`Oruva Intents tester server listening on port ${port}`);
  });
}
