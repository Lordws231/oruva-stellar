// Oruva Intents Tester API and sandbox.
//
// A testnet-only surface that lets other developers use and test
// Oruva Intents without touching live money. Developers issue
// their own sandbox keys, run capped quote, submit, status, refund
// and simulated-fill flows, and reset their sandbox state. Every
// record is isolated per API key. Settlement here is simulated:
// no real funds move and no mainnet path exists in this module.

import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { API_KEY_SCOPES, ApiKeyStore } from './apiKeys.js';
import {
  ApiKeyRateLimiter,
  CctpRouteAdapter,
  IntentService,
  StellarDexRouteAdapter,
} from './intents.js';
import { createSwapApi } from './swapApi.js';
import {
  base58Decode,
  base64UrlEncode,
  decodeBase64Url,
  generateTotpSecret,
  hashPassword,
  recoverEvmAddress,
  stellarPublicKeyBytes,
  totpUri,
  verifyEd25519,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
  verifyPassword,
  verifyTotp,
} from './auth.js';

export const TESTER_NETWORK = 'stellar-testnet';
export const TESTER_DEFAULT_MAX_INPUT_AMOUNT = 10;
export const MASTER_URL = 'https://intents.oruva.com.ng/tester';

export const TESTER_API_ROUTES = Object.freeze([
  'GET /tester/v1/health',
  'POST /tester/v1/register',
  'POST /tester/v1/signin',
  'POST /tester/v1/account/keys',
  'GET /tester/v1/account/keys',
  'POST /tester/v1/account/keys/:keyId/revoke',
  'POST /tester/v1/account/keys/delete',
  'POST /tester/v1/keys',
  'POST /tester/v1/intents/quote',
  'POST /tester/v1/intents/submit',
  'GET /tester/v1/intents/:intentId',
  'POST /tester/v1/intents/:intentId/refund',
  'POST /tester/v1/intents/:intentId/simulate-fill',
  'POST /tester/v1/reset',
  'GET /tester/v1/tokens',
  'POST /tester/v1/swap/quote',
  'POST /tester/v1/swap/deposit/submit',
  'GET /tester/v1/swap/status',
  'POST /tester/v1/swap/generate-intent',
  'POST /tester/v1/swap/submit-intent',
  'POST /tester/v1/swap/orders',
  'GET /tester/v1/swap/orders',
  'GET /tester/v1/swap/orders/:orderId',
  'POST /tester/v1/swap/orders/:orderId/fund',
  'POST /tester/v1/swap/orders/:orderId/simulate-fill',
  'POST /tester/v1/swap/orders/:orderId/cancel',
  'GET /tester/v1/swap/balances',
  'POST /tester/v1/account/applications',
  'GET /tester/v1/account/applications',
  'GET /tester/v1/account/logs',
  'GET /tester/v1/account/usage',
  'POST /tester/v1/account/webhooks',
  'GET /tester/v1/account/webhooks',
  'POST /tester/v1/account/webhooks/:webhookId/test',
  'POST /tester/v1/account/webhooks/:webhookId/disable',
  'GET /tester/v1/account/webhooks/deliveries',
  'POST /tester/v1/account/production-access',
  'GET /tester/v1/openapi.json',
  'POST /tester/v1/auth/email/register',
  'POST /tester/v1/auth/email/verify-totp',
  'POST /tester/v1/auth/email/signin',
  'POST /tester/v1/auth/wallet/challenge',
  'POST /tester/v1/auth/wallet/verify',
  'POST /tester/v1/auth/passkey/options',
  'POST /tester/v1/auth/passkey/verify',
  'POST /tester/v1/auth/passkey/register/options',
  'POST /tester/v1/auth/passkey/register/verify',
  'GET /tester/v1/account/auth/methods',
  'POST /tester/v1/account/auth/totp/setup',
  'POST /tester/v1/account/auth/totp/verify',
  'POST /tester/v1/account/auth/email/link',
  'POST /tester/v1/ai/intent',
  'POST /tester/v1/ai/consumer/chat',
  'POST /tester/v1/ai/consumer/explain-status',
  'POST /tester/v1/ai/developer/chat',
  'POST /tester/v1/ai/developer/playground',
  'POST /tester/v1/ai/developer/debug',
  'GET /tester/v1/account/ai/audit',
  'POST /tester/v1/ai/conversations',
  'GET /tester/v1/ai/conversations',
  'POST /tester/v1/ai/developer/generate-code',
  'POST /tester/v1/ai/developer/build-integration',
  'GET /tester/v1/ai/admin/overview',
  'GET /tester/v1/ai/admin/knowledge',
  'POST /tester/v1/ai/admin/evaluations/run',
]);

const TESTER_SCOPES = Object.freeze([
  API_KEY_SCOPES.QUOTE,
  API_KEY_SCOPES.SUBMIT,
  API_KEY_SCOPES.STATUS,
  API_KEY_SCOPES.REFUND,
]);

function requireLabel(label) {
  if (typeof label !== 'string' || label.trim() === '') {
    throw new Error('label is required');
  }
  const clean = label.trim();
  if (clean.length > 80) throw new Error('label must be 80 characters or fewer');
  return clean;
}

function apiKeyFrom(headers = {}) {
  return headers['x-api-key'] ?? headers['X-Api-Key'];
}

export function createSandboxIntentService() {
  return new IntentService({
    routeAdapters: [new StellarDexRouteAdapter(), new CctpRouteAdapter()],
  });
}

export function createTesterApi({
  persistFile = null,
  adminIds = [],
  modelProvider = null,
  service = createSandboxIntentService(),
  apiKeyStore = new ApiKeyStore(),
  rateLimiter = new ApiKeyRateLimiter({ limit: 60, windowMs: 60000 }),
  keyIssueLimiter = new ApiKeyRateLimiter({ limit: 5, windowMs: 3600000 }),
  maxInputAmount = TESTER_DEFAULT_MAX_INPUT_AMOUNT,
} = {}) {
  const swapApi = createSwapApi({ maxWholeUnits: maxInputAmount });
  const quoteOwners = new Map();
  const intentOwners = new Map();
  const accounts = new Map();
  const accountsByEmail = new Map();
  const keyAccounts = new Map();
  const applications = new Map();
  const apiLogs = new Map();
  const webhooks = new Map();
  const webhookDeliveries = new Map();
  const productionRequests = new Map();
  const sessions = new Map();
  const pendingEmailRegistrations = new Map();
  const walletChallenges = new Map();
  const passkeyChallenges = new Map();
  const accountsByWallet = new Map();
  const accountsByCredential = new Map();
  const aiAuditLog = [];
  const DAVID_INTRODUCTION = 'Hello, I am David, your Oruva Intents AI assistant. I can help you prepare swaps, explain fees and transaction statuses, and guide you when something needs recovery. I prepare and explain; nothing executes until you review and confirm. Ask me anytime from Ask David.';
  const aiConversations = new Map();
  const aiSafetyEvents = [];

  function saveState() {
    if (!persistFile) return;
    try {
      const state = {
        version: 1,
        accounts: [...accounts.values()],
        accountsByEmail: [...accountsByEmail.entries()],
        keyAccounts: [...keyAccounts.entries()],
        accountsByWallet: [...accountsByWallet.entries()],
        accountsByCredential: [...accountsByCredential.entries()],
        sessions: [...sessions.entries()],
        applications: [...applications.entries()],
        apiLogs: [...apiLogs.entries()],
        webhooks: [...webhooks.entries()],
        webhookDeliveries: [...webhookDeliveries.entries()],
        productionRequests: [...productionRequests.entries()],
        apiKeys: apiKeyStore.exportState(),
        aiConversations: [...aiConversations.values()],
        aiAuditLog,
        aiSafetyEvents,
      };
      mkdirSync(dirname(persistFile), { recursive: true });
      const tmp = `${persistFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, persistFile);
    } catch { /* persistence must never break the sandbox API */ }
  }

  function loadState() {
    if (!persistFile || !existsSync(persistFile)) return;
    try {
      const state = JSON.parse(readFileSync(persistFile, 'utf8'));
      for (const account of state.accounts ?? []) accounts.set(account.masterId, account);
      for (const [k, v] of state.accountsByEmail ?? []) accountsByEmail.set(k, v);
      for (const [k, v] of state.keyAccounts ?? []) keyAccounts.set(k, v);
      for (const [k, v] of state.accountsByWallet ?? []) accountsByWallet.set(k, v);
      for (const [k, v] of state.accountsByCredential ?? []) accountsByCredential.set(k, v);
      for (const [k, v] of state.sessions ?? []) sessions.set(k, v);
      for (const [k, v] of state.applications ?? []) applications.set(k, v);
      for (const [k, v] of state.apiLogs ?? []) apiLogs.set(k, v);
      for (const [k, v] of state.webhooks ?? []) webhooks.set(k, v);
      for (const [k, v] of state.webhookDeliveries ?? []) webhookDeliveries.set(k, v);
      for (const [k, v] of state.productionRequests ?? []) productionRequests.set(k, v);
      apiKeyStore.importState(state.apiKeys ?? []);
      for (const c of state.aiConversations ?? []) aiConversations.set(c.id, c);
      aiAuditLog.push(...(state.aiAuditLog ?? []));
      aiSafetyEvents.push(...(state.aiSafetyEvents ?? []));
    } catch { /* corrupt state must never break startup */ }
  }
  loadState();

  const AI_KNOWLEDGE_SOURCES = [
    { id: 'ks-fees', type: 'policy', name: 'Fee policy and ramp minimums', version: '2026-11-28', status: 'published' },
    { id: 'ks-lifecycle', type: 'guide', name: 'Transaction lifecycle and statuses', version: '2026-11-28', status: 'published' },
    { id: 'ks-api', type: 'openapi', name: 'Tester API OpenAPI specification', version: 'tester-v1', status: 'published' },
    { id: 'ks-auth', type: 'guide', name: 'Authentication options and authenticator policy', version: '2026-11-29', status: 'published' },
    { id: 'ks-webhooks', type: 'guide', name: 'Webhook signing and idempotency', version: '2026-11-29', status: 'published' },
    { id: 'ks-security', type: 'policy', name: 'AI safety boundary and production gates', version: '2026-11-29', status: 'published' },
  ];

  function aiSafetyCheck(masterId, message) {
    const lower = String(message).toLowerCase();
    if (/private key|seed phrase|secret key|password|master key/.test(lower) && /(give|show|reveal|send|share|what is)/.test(lower)) {
      aiSafetyEvents.push({ id: `safe-${randomUUID()}`, masterId, category: 'secret_request', at: new Date().toISOString() });
      return 'I cannot help reveal private keys, seed phrases, passwords or secret keys. David never accesses or discloses signing credentials. Keep secrets server-side and never share them.';
    }
    return null;
  }

  const AI_KNOWLEDGE = [
    { keys: ['fee', 'fees', 'charge', 'cost'], answer: 'Users pay all fees. Oruva charges a 10% platform fee on every transaction, plus the 1 bp protocol fee and any network or provider costs in the quote. All fees are deducted from the output amount and itemized before you confirm.' },
    { keys: ['minimum', 'ramp', '0.5'], answer: 'The ramp floor starts from $0.5 on low-cost routes. Routes with fixed network or solver costs that make $0.5 impossible use a $5 minimum: external routes and CCTP routes touching Ethereum.' },
    { keys: ['expired', 'quote expired', 'expiry'], answer: 'An expired quote is no longer valid. Request a new quote and get the user authorization again before creating a new execution. Do not reuse expired deposit instructions.' },
    { keys: ['refund'], answer: 'Refunds follow the quote terms: if a deposit arrives after the deadline or execution fails, the swap moves to REFUNDED and funds return to the refund destination shown before commitment. AI cannot promise a refund; the recorded status decides.' },
    { keys: ['deposit detected', 'pending deposit', 'processing'], answer: 'Deposit detected means Oruva saw the deposit and execution is processing. It is not completion. Completion is only the SUCCESS status after settlement.' },
    { keys: ['webhook', 'signature'], answer: 'Webhook deliveries are signed with HMAC SHA-256 in the x-oruva-signature header, with a unique x-oruva-event-id per event. Verify the signature over the raw body, store event IDs, and process duplicates idempotently.' },
    { keys: ['api key', 'master key', 'sub-key', 'subkey'], answer: 'Oruva issues a Master ID and Master Key at registration. Use scoped, expiring sub-keys with ID Names in your apps so the Master Key is never exposed. Secrets are shown once and stored hash-only.' },
    { keys: ['authenticator', 'totp', 'password'], answer: 'Email and Password accounts set up an authenticator immediately at registration, and sign-in requires the password plus the authenticator code. Other sign-in methods can add an authenticator later in Profile.' },
    { keys: ['passkey'], answer: 'Passkeys are added in Profile after sign-up and then used for sign-in. New users sign up with Email and Password or Wallet first.' },
    { keys: ['testnet', 'mainnet', 'live money', 'production'], answer: 'Oruva Intents is testnet sandbox only today. Production stays restricted until custody validation, Nigerian legal clearance, partner approvals, an independent penetration test and founder mainnet authorization clear. No live money moves in the sandbox.' },
    { keys: ['limit order'], answer: 'Limit orders rest until your price is met. Create the order, fund it, then it fills fully or partially as the market reaches your price, or expires at the deadline you chose.' },
    { keys: ['address', 'network'], answer: 'Always check that the destination address format matches the destination network. An address from the wrong network can make funds unrecoverable. Oruva shows the destination network and refund destination before you confirm.' },
  ];

  function tokenize(text) {
    return String(text).toLowerCase().split(/[^a-z0-9.]+/).filter((t) => t.length > 1);
  }

  const knowledgeVectors = AI_KNOWLEDGE.map((entry) => {
    const counts = new Map();
    for (const token of tokenize(`${entry.keys.join(' ')} ${entry.answer}`)) counts.set(token, (counts.get(token) ?? 0) + 1);
    return { entry, counts };
  });

  function aiKnowledgeAnswer(message) {
    const query = new Map();
    for (const token of tokenize(message)) query.set(token, (query.get(token) ?? 0) + 1);
    let best = null;
    for (const { entry, counts } of knowledgeVectors) {
      let dot = 0; let qNorm = 0; let dNorm = 0;
      for (const [token, q] of query) { qNorm += q * q; dot += q * (counts.get(token) ?? 0); }
      for (const d of counts.values()) dNorm += d * d;
      const score = dot / (Math.sqrt(qNorm) * Math.sqrt(dNorm) || 1);
      const keywordBoost = entry.keys.some((k) => String(message).toLowerCase().includes(k)) ? 0.15 : 0;
      const total = score + keywordBoost;
      if (!best || total > best.score) best = { entry, score: total };
    }
    return best && best.score > 0.08 ? best.entry.answer : null;
  }

  async function aiModelAnswer(message, groundedAnswer) {
    if (!modelProvider) return groundedAnswer;
    try {
      const answer = await modelProvider({ message, groundedAnswer });
      return typeof answer === 'string' && answer.trim() ? answer.trim() : groundedAnswer;
    } catch {
      return groundedAnswer;
    }
  }

  function requireAdmin(headers) {
    const result = requireAccount(headers);
    if (!adminIds.includes(result.verified.masterId)) {
      throw new Error('admin role required: this Master ID is not in the Oruva admin allowlist');
    }
    return result;
  }

  function recordAiAudit(masterId, surface, tool, summary) {
    aiAuditLog.push({ id: `ai-${randomUUID()}`, masterId, surface, tool, summary, at: new Date().toISOString() });
    if (aiAuditLog.length > 500) aiAuditLog.shift();
  }

  function aiCodeExample(language, topic) {
    const base = 'https://intents.oruva.com.ng/tester/v1';
    if (language === 'python') {
      return `import os, requests\n\nBASE = "${base}"\nHEADERS = {"x-api-key": os.environ["ORUVA_TESTER_KEY"], "content-type": "application/json"}\n\nquote = requests.post(f"{BASE}/swap/quote", headers=HEADERS, json={\n    "dry": True, "swapType": "EXACT_INPUT",\n    "originAsset": "stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",\n    "destinationAsset": "stellar:XLM", "amount": "50000000",\n    "recipient": "sandbox-recipient", "refundTo": "sandbox-refund",\n}, timeout=30)\nquote.raise_for_status()\nprint(quote.json())  # Review fees and minimum received before committing`;
    }
    return `const BASE = "${base}";\nconst headers = { "x-api-key": process.env.ORUVA_TESTER_KEY, "content-type": "application/json" };\n\nconst res = await fetch(BASE + "/swap/quote", {\n  method: "POST", headers,\n  body: JSON.stringify({\n    dry: true, swapType: "EXACT_INPUT",\n    originAsset: "stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",\n    destinationAsset: "stellar:XLM", amount: "50000000",\n    recipient: "sandbox-recipient", refundTo: "sandbox-refund"\n  })\n});\nif (!res.ok) throw new Error("quote failed: " + res.status);\nconst quote = await res.json();\nconsole.log(quote); // Review fees and minimum received before committing`;
  }

  function issueSession(masterId) {
    const token = `sess_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    sessions.set(token, { masterId, expiresAt: Date.now() + 7 * 24 * 3600000 });
    return token;
  }

  function sessionAccount(headers = {}) {
    const token = headers['x-session-token'] ?? headers['X-Session-Token'];
    if (!token) return null;
    const session = sessions.get(token);
    if (!session || session.expiresAt < Date.now()) return null;
    return session.masterId;
  }

  function createAccountRecord({ name, email }) {
    const { rawKey, record } = apiKeyStore.issueKey({ scopes: [...TESTER_SCOPES], sandbox: true, label: name });
    const now = new Date().toISOString();
    const account = {
      masterId: `oruva-dev-${randomUUID()}`,
      name,
      businessName: name,
      email,
      keyId: record.id,
      subKeyIds: [],
      createdAt: now,
      termsAcceptedAt: now,
      passwordHash: null,
      totpSecret: null,
      totpEnabled: false,
      wallets: [],
      passkeys: [],
    };
    accounts.set(account.masterId, account);
    if (email) accountsByEmail.set(email, account.masterId);
    keyAccounts.set(record.id, account.masterId);
    return { account, rawKey };
  }

  function authResult(account, rawKey, registered = false) {
    return {
      ok: true,
      ...publicAccount(account),
      ...(rawKey ? { masterKey: rawKey } : {}),
      sessionToken: issueSession(account.masterId),
      authMethods: authMethodsOf(account),
    };
  }

  function authMethodsOf(account) {
    return {
      master: true,
      emailPassword: Boolean(account.passwordHash),
      authenticator: Boolean(account.totpEnabled),
      wallets: account.wallets.map((w) => ({ chain: w.chain, address: w.address })),
      passkeys: account.passkeys.map((p) => ({ credentialId: p.credentialId })),
    };
  }

  function verifyWalletSignature({ chain, address, message, signature }) {
    if (chain === 'evm') {
      const recovered = recoverEvmAddress(message, signature);
      return recovered.toLowerCase() === String(address).toLowerCase();
    }
    if (chain === 'stellar') {
      const sig = Buffer.from(String(signature), 'base64');
      return verifyEd25519(stellarPublicKeyBytes(address), message, sig);
    }
    if (chain === 'solana') {
      const sig = base58Decode(String(signature));
      return verifyEd25519(base58Decode(String(address)), message, sig);
    }
    throw new Error('unsupported wallet chain');
  }

  const WEBHOOK_EVENTS = Object.freeze([
    'quote.created', 'quote.expired', 'intent.created', 'intent.accepted',
    'deposit.detected', 'intent.processing', 'intent.completed',
    'intent.failed', 'intent.refund_pending', 'intent.refunded',
  ]);

  function accountList(store, masterId) {
    if (!store.has(masterId)) store.set(masterId, []);
    return store.get(masterId);
  }

  function recordLog(masterId, entry) {
    const list = accountList(apiLogs, masterId);
    list.unshift({ requestId: `req-${randomUUID()}`, environment: 'sandbox', ...entry });
    if (list.length > 200) list.length = 200;
  }

  async function deliverWebhook(masterId, hook, event) {
    const body = JSON.stringify(event);
    const signature = createHmac('sha256', hook.secret).update(body).digest('hex');
    const delivery = {
      deliveryId: `dlv-${randomUUID()}`,
      webhookId: hook.webhookId,
      eventId: event.id,
      type: event.type,
      url: hook.url,
      status: 'pending',
      httpStatus: null,
      at: new Date().toISOString(),
    };
    try {
      const response = await fetch(hook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-oruva-event-id': event.id,
          'x-oruva-signature': `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
      delivery.httpStatus = response.status;
      delivery.status = response.ok ? 'delivered' : 'failed';
    } catch {
      delivery.status = 'failed';
    }
    accountList(webhookDeliveries, masterId).unshift(delivery);
    return delivery;
  }

  function emitEvent(masterId, type, data) {
    const event = { id: `evt-${randomUUID()}`, type, createdAt: new Date().toISOString(), data };
    for (const hook of accountList(webhooks, masterId)) {
      if (hook.disabled || !hook.events.includes(type)) continue;
      deliverWebhook(masterId, hook, event).catch(() => {});
    }
    return event;
  }

  function requireEmail(email) {
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      throw new Error('a valid email is required');
    }
    return email.trim().toLowerCase();
  }

  function publicAccount(account) {
    return {
      masterId: account.masterId,
      masterUrl: MASTER_URL,
      name: account.name,
      businessName: account.businessName ?? account.name,
      masterKeyName: account.businessName ?? account.name,
      email: account.email,
      createdAt: account.createdAt,
      termsAcceptedAt: account.termsAcceptedAt,
    };
  }

  function authorize(headers, scope) {
    const sessionMasterId = sessionAccount(headers);
    if (sessionMasterId && accounts.has(sessionMasterId)) {
      rateLimiter.check(`session:${sessionMasterId}`);
      return { keyId: 'session', masterId: sessionMasterId, isMaster: false, accountAuth: true, scopes: [...TESTER_SCOPES] };
    }
    const verified = apiKeyStore.assertKey(apiKeyFrom(headers), scope, {
      requireSandbox: true,
    });
    rateLimiter.check(verified.keyId);
    const masterId = keyAccounts.get(verified.keyId) ?? verified.keyId;
    const account = accounts.get(masterId);
    return {
      ...verified,
      masterId,
      isMaster: Boolean(account && account.keyId === verified.keyId),
      accountAuth: Boolean(account),
    };
  }

  function requireAccount(headers) {
    const verified = authorize(headers, null);
    const account = accounts.get(verified.masterId);
    if (!account) throw new Error('account required');
    return { verified, account };
  }

  function requireMaster(headers) {
    const verified = authorize(headers, null);
    if (!verified.isMaster) {
      throw new Error('master key required');
    }
    return { verified, account: accounts.get(verified.masterId) };
  }

  function ownedIntent(masterId, intentId) {
    if (intentOwners.get(intentId) !== masterId) {
      throw new Error('intent not found');
    }
    return service.status(intentId);
  }

  return {
    health() {
      return {
        ok: true,
        service: 'oruva-stellar-intents-tester',
        network: TESTER_NETWORK,
        mode: 'sandbox',
        liveMoney: false,
        masterUrl: MASTER_URL,
        maxInputAmount,
        routes: [...TESTER_API_ROUTES],
      };
    },

    register({ body = {} } = {}) {
      const name = requireLabel(body.businessName ?? body.name);
      const email = requireEmail(body.email);
      if (body.acceptTerms !== true) {
        throw new Error('terms acceptance is required');
      }
      if (accountsByEmail.has(email)) {
        throw new Error('email already registered, sign in instead');
      }
      keyIssueLimiter.check(`tester-register:${email}`);
      const { rawKey, record } = apiKeyStore.issueKey({
        scopes: [...TESTER_SCOPES],
        sandbox: true,
        label: name,
      });
      const now = new Date().toISOString();
      const account = {
        masterId: `oruva-dev-${randomUUID()}`,
        name,
        businessName: name,
        email,
        keyId: record.id,
        subKeyIds: [],
        createdAt: now,
        termsAcceptedAt: now,
      };
      accounts.set(account.masterId, account);
      accountsByEmail.set(email, account.masterId);
      keyAccounts.set(record.id, account.masterId);
      return {
        ...publicAccount(account),
        masterKey: rawKey,
        davidIntroduction: DAVID_INTRODUCTION,
        sessionToken: issueSession(account.masterId),
        limits: {
          network: TESTER_NETWORK,
          liveMoney: false,
          maxInputAmount,
        },
      };
    },

    signIn({ body = {} } = {}) {
      const account = accounts.get(body.masterId);
      const rawKey = body.masterKey ?? body.apiKey;
      const verified = account
        ? apiKeyStore.verifyKey(rawKey, null, { requireSandbox: true })
        : { ok: false };
      if (!account || !verified.ok || verified.keyId !== account.keyId) {
        throw new Error('invalid master credentials');
      }
      return { ok: true, ...publicAccount(account), sessionToken: issueSession(account.masterId) };
    },

    createSubKey({ headers, body = {} } = {}) {
      const { account } = requireMaster(headers);
      const label = requireLabel(body.idName ?? body.label);
      const taken = account.subKeyIds.some((keyId) => {
        const existing = apiKeyStore.getKey(keyId);
        return existing && existing.label.toLowerCase() === label.toLowerCase();
      });
      if (taken) throw new Error('id name already in use');
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (scopes.length === 0 || scopes.some((scope) => !TESTER_SCOPES.includes(scope))) {
        throw new Error(`scopes must be a non-empty subset of: ${TESTER_SCOPES.join(', ')}`);
      }
      let expiresAt = null;
      if (body.expiresInMinutes != null) {
        const minutes = Number(body.expiresInMinutes);
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) {
          throw new Error('expiresInMinutes must be between 1 and 43200');
        }
        expiresAt = new Date(new Date(apiKeyStore.timestamp()).getTime() + minutes * 60000).toISOString();
      } else if (body.expiresAt != null) {
        const parsed = new Date(body.expiresAt);
        if (Number.isNaN(parsed.getTime()) || parsed <= new Date()) {
          throw new Error('expiresAt must be a future date');
        }
        expiresAt = parsed.toISOString();
      }
      const { rawKey, record } = apiKeyStore.issueKey({
        scopes,
        sandbox: true,
        label,
        expiresAt,
      });
      account.subKeyIds.push(record.id);
      keyAccounts.set(record.id, account.masterId);
      return { apiKey: rawKey, key: { ...record, kind: 'sub', masterId: account.masterId } };
    },

    listKeys({ headers } = {}) {
      const { account } = requireMaster(headers);
      const describe = (keyId, kind) => {
        const record = apiKeyStore.getKey(keyId);
        return record ? { ...record, kind, masterId: account.masterId } : null;
      };
      return {
        masterId: account.masterId,
        keys: [
          describe(account.keyId, 'master'),
          ...account.subKeyIds.map((keyId) => describe(keyId, 'sub')),
        ].filter(Boolean),
      };
    },

    deleteSubKey({ headers, body = {} } = {}) {
      const { account } = requireMaster(headers);
      const idName = requireLabel(body.idName ?? body.label);
      const keyId = account.subKeyIds.find((candidate) => {
        const existing = apiKeyStore.getKey(candidate);
        return existing && existing.label.toLowerCase() === idName.toLowerCase();
      });
      if (!keyId) throw new Error('key not found');
      apiKeyStore.deleteKey(keyId);
      account.subKeyIds = account.subKeyIds.filter((candidate) => candidate !== keyId);
      keyAccounts.delete(keyId);
      return { ok: true, deleted: idName };
    },

    revokeSubKey({ headers, params = {} } = {}) {
      const { account } = requireMaster(headers);
      if (params.keyId === account.keyId) {
        throw new Error('the master key cannot be revoked here');
      }
      if (!account.subKeyIds.includes(params.keyId)) {
        throw new Error('key not found');
      }
      const record = apiKeyStore.revokeKey(params.keyId);
      return { ok: true, key: { ...record, kind: 'sub', masterId: account.masterId } };
    },

    issueTesterKey({ body = {} } = {}) {
      const label = requireLabel(body.label);
      keyIssueLimiter.check(`tester-key:${label.toLowerCase()}`);
      const { rawKey, record } = apiKeyStore.issueKey({
        scopes: [...TESTER_SCOPES],
        sandbox: true,
        label,
      });
      return {
        apiKey: rawKey,
        key: record,
        limits: {
          network: TESTER_NETWORK,
          liveMoney: false,
          maxInputAmount,
        },
      };
    },

    async quote({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.QUOTE);
      if (body.inputAsset === 'NGN' || body.outputAsset === 'NGN') {
        throw new Error('tester sandbox does not support fiat payout');
      }
      if (typeof body.inputAmount === 'number' && body.inputAmount > maxInputAmount) {
        throw new Error(`tester sandbox inputAmount exceeds cap ${maxInputAmount}`);
      }
      const quote = await service.quote({
        ...body,
        userId: `tester:${verified.masterId}`,
      });
      quoteOwners.set(quote.quoteId, verified.masterId);
      return { ...quote, sandbox: true, network: TESTER_NETWORK };
    },

    async submit({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      if (quoteOwners.get(body.quoteId) !== verified.masterId) {
        throw new Error('quote not found');
      }
      const record = await service.submit({
        quoteId: body.quoteId,
        idempotencyKey: `${verified.masterId}:${body.idempotencyKey ?? ''}`,
      });
      intentOwners.set(record.intentId, verified.masterId);
      emitEvent(verified.masterId, 'intent.created', { intentId: record.intentId, status: record.status });
      return { ...record, sandbox: true, network: TESTER_NETWORK };
    },

    status({ headers, params = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      const record = ownedIntent(verified.masterId, params.intentId);
      return { ...record, sandbox: true, network: TESTER_NETWORK };
    },

    refund({ headers, params = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.REFUND);
      ownedIntent(verified.masterId, params.intentId);
      const record = service.refund(params.intentId);
      emitEvent(verified.masterId, 'intent.refunded', { intentId: params.intentId, status: record.status });
      return { ...record, sandbox: true, network: TESTER_NETWORK };
    },

    simulateFill({ headers, params = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      const record = ownedIntent(verified.masterId, params.intentId);
      if (record.status !== 'open') {
        throw new Error(`only open intents can simulate a fill, current status ${record.status}`);
      }
      const filled = service.transition(record.intentId, 'filled', {
        txHash: `tester-fill-${record.intentId}`,
        simulated: true,
      });
      if (filled.intent.outputChain !== 'stellar') {
        return {
          ...filled,
          sandbox: true,
          network: TESTER_NETWORK,
          note: 'cross-chain tester intents stay filled until delivery proof verification',
        };
      }
      const settled = service.transition(record.intentId, 'settled', {
        txHash: `tester-settle-${record.intentId}`,
        simulated: true,
      });
      emitEvent(verified.masterId, 'intent.completed', { intentId: record.intentId, status: settled.status });
      return { ...settled, sandbox: true, network: TESTER_NETWORK };
    },

    recordRequestLog({ headers, entry } = {}) {
      try {
        const verified = authorize(headers, null);
        recordLog(verified.masterId, entry);
      } catch {
        // Unauthenticated requests are not attributed to an account log.
      }
    },

    createApplication({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const name = requireLabel(body.name);
      const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p) => typeof p === 'string') : [];
      const app = {
        applicationId: `oruva-app-${randomUUID()}`,
        name,
        description: typeof body.description === 'string' ? body.description.slice(0, 500) : '',
        category: typeof body.category === 'string' ? body.category.slice(0, 80) : 'other',
        websiteUrl: typeof body.websiteUrl === 'string' ? body.websiteUrl.slice(0, 300) : '',
        useCase: typeof body.useCase === 'string' ? body.useCase.slice(0, 500) : '',
        expectedVolume: typeof body.expectedVolume === 'string' ? body.expectedVolume.slice(0, 80) : '',
        contactEmail: typeof body.contactEmail === 'string' ? body.contactEmail.slice(0, 200) : '',
        permissions,
        environments: { sandbox: 'active', production: 'restricted' },
        createdAt: new Date().toISOString(),
      };
      accountList(applications, verified.masterId).push(app);
      return app;
    },

    listApplications({ headers } = {}) {
      const { verified } = requireAccount(headers);
      return { applications: accountList(applications, verified.masterId) };
    },

    listLogs({ headers } = {}) {
      const { verified } = requireAccount(headers);
      return { logs: accountList(apiLogs, verified.masterId) };
    },

    usage({ headers } = {}) {
      const { verified, account } = requireAccount(headers);
      const logs = accountList(apiLogs, verified.masterId);
      const successful = logs.filter((l) => l.httpStatus < 400).length;
      const durations = logs.map((l) => l.durationMs || 0);
      const deliveries = accountList(webhookDeliveries, verified.masterId);
      const delivered = deliveries.filter((d) => d.status === 'delivered').length;
      const intents = [...intentOwners.values()].filter((m) => m === verified.masterId).length;
      return {
        environment: 'sandbox',
        totalRequests: logs.length,
        successfulRequests: successful,
        failedRequests: logs.length - successful,
        activeApplications: accountList(applications, verified.masterId).length,
        activeApiKeys: 1 + (account.subKeyIds?.length ?? 0),
        intentExecutions: intents,
        webhookDeliveries: deliveries.length,
        webhookDeliverySuccessRate: deliveries.length ? delivered / deliveries.length : null,
        averageLatencyMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
        developerLevel: 'Level 1 Explorer',
        productionAccess: productionRequests.get(verified.masterId)?.status ?? 'not_requested',
      };
    },

    createWebhook({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      if (typeof body.url !== 'string' || !/^https?:\/\//.test(body.url)) {
        throw new Error('a valid webhook url is required');
      }
      const events = Array.isArray(body.events) ? body.events.filter((e) => WEBHOOK_EVENTS.includes(e)) : [];
      if (events.length === 0) throw new Error(`events must include at least one of: ${WEBHOOK_EVENTS.join(', ')}`);
      const hook = {
        webhookId: `wh-${randomUUID()}`,
        url: body.url,
        events,
        secret: `whsec_${randomUUID().replaceAll('-', '')}`,
        disabled: false,
        createdAt: new Date().toISOString(),
      };
      accountList(webhooks, verified.masterId).push(hook);
      return { webhookId: hook.webhookId, url: hook.url, events: hook.events, signingSecret: hook.secret, note: 'Store the signing secret now; verify x-oruva-signature (HMAC SHA-256) before trusting events.' };
    },

    listWebhooks({ headers } = {}) {
      const { verified } = requireAccount(headers);
      return {
        webhooks: accountList(webhooks, verified.masterId).map((h) => ({
          webhookId: h.webhookId, url: h.url, events: h.events, disabled: h.disabled, createdAt: h.createdAt,
        })),
        availableEvents: [...WEBHOOK_EVENTS],
      };
    },

    async testWebhook({ headers, params = {} } = {}) {
      const { verified } = requireAccount(headers);
      const hook = accountList(webhooks, verified.masterId).find((h) => h.webhookId === params.webhookId);
      if (!hook) throw new Error('webhook not found');
      const event = { id: `evt-${randomUUID()}`, type: 'intent.created', createdAt: new Date().toISOString(), data: { test: true, note: 'Oruva Intents webhook test event' } };
      const delivery = await deliverWebhook(verified.masterId, hook, event);
      return { delivery };
    },

    disableWebhook({ headers, params = {} } = {}) {
      const { verified } = requireAccount(headers);
      const hook = accountList(webhooks, verified.masterId).find((h) => h.webhookId === params.webhookId);
      if (!hook) throw new Error('webhook not found');
      hook.disabled = true;
      return { webhookId: hook.webhookId, disabled: true };
    },

    listWebhookDeliveries({ headers } = {}) {
      const { verified } = requireAccount(headers);
      return { deliveries: accountList(webhookDeliveries, verified.masterId) };
    },

    requestProductionAccess({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const request = {
        status: 'pending_review',
        note: 'Production access requires verification, application review and regulatory assessment. An approved key is not a regulatory licence.',
        jurisdiction: typeof body.jurisdiction === 'string' ? body.jurisdiction.slice(0, 120) : '',
        businessModel: typeof body.businessModel === 'string' ? body.businessModel.slice(0, 500) : '',
        requestedAt: new Date().toISOString(),
      };
      productionRequests.set(verified.masterId, request);
      return request;
    },

    emailRegister({ body = {} } = {}) {
      const name = requireLabel(body.businessName ?? body.name);
      const email = requireEmail(body.email);
      if (body.acceptTerms !== true) throw new Error('terms acceptance is required');
      if (typeof body.password !== 'string' || body.password.length < 8) throw new Error('password must be at least 8 characters');
      if (accountsByEmail.has(email)) throw new Error('email already registered, sign in instead');
      keyIssueLimiter.check(`tester-email-register:${email}`);
      const pendingId = `pending-${randomUUID()}`;
      const totpSecret = generateTotpSecret();
      pendingEmailRegistrations.set(pendingId, {
        name, email, passwordHash: hashPassword(body.password), totpSecret,
        expiresAt: Date.now() + 10 * 60000,
      });
      return {
        pendingId,
        totpSecret,
        totpUri: totpUri(totpSecret, email),
        note: 'Set up your authenticator now and enter the 6 digit code to finish registration. Email and password accounts require the authenticator at every sign in.',
      };
    },

    emailVerifyTotp({ body = {} } = {}) {
      const pending = pendingEmailRegistrations.get(body.pendingId);
      if (!pending || pending.expiresAt < Date.now()) throw new Error('registration expired, start again');
      if (!verifyTotp(pending.totpSecret, body.code)) throw new Error('invalid authenticator code');
      pendingEmailRegistrations.delete(body.pendingId);
      const { account, rawKey } = createAccountRecord({ name: pending.name, email: pending.email });
      account.passwordHash = pending.passwordHash;
      account.totpSecret = pending.totpSecret;
      account.totpEnabled = true;
      return authResult(account, rawKey, true);
    },

    emailSignIn({ body = {} } = {}) {
      const email = requireEmail(body.email);
      const masterId = accountsByEmail.get(email);
      const account = masterId ? accounts.get(masterId) : null;
      if (!account || !account.passwordHash || !verifyPassword(body.password ?? '', account.passwordHash)) {
        throw new Error('invalid email or password');
      }
      if (!account.totpEnabled || !verifyTotp(account.totpSecret, body.code)) {
        throw new Error('invalid authenticator code');
      }
      return authResult(account);
    },

    walletChallenge({ body = {} } = {}) {
      const chain = String(body.chain ?? '');
      const address = String(body.address ?? '').trim();
      if (!['evm', 'stellar', 'solana'].includes(chain) || !address) throw new Error('wallet chain and address are required');
      const nonce = randomUUID();
      const message = `Sign in to Oruva Intents\nAddress: ${address}\nNonce: ${nonce}\nThis signature only proves wallet ownership. No funds move.`;
      walletChallenges.set(nonce, { chain, address, message, expiresAt: Date.now() + 5 * 60000 });
      return { nonce, message };
    },

    walletVerify({ body = {} } = {}) {
      const challenge = walletChallenges.get(body.nonce);
      if (!challenge || challenge.expiresAt < Date.now()) throw new Error('wallet challenge expired, try again');
      walletChallenges.delete(body.nonce);
      const ok = verifyWalletSignature({ chain: challenge.chain, address: challenge.address, message: challenge.message, signature: body.signature });
      if (!ok) throw new Error('wallet signature verification failed');
      const walletKey = `${challenge.chain}:${challenge.address.toLowerCase()}`;
      const existingId = accountsByWallet.get(walletKey);
      if (existingId) return authResult(accounts.get(existingId));
      if (body.acceptTerms !== true) throw new Error('terms acceptance is required to create an account');
      const name = requireLabel(body.name ?? `Wallet ${challenge.address.slice(0, 8)}`);
      const { account, rawKey } = createAccountRecord({ name, email: null });
      account.wallets.push({ chain: challenge.chain, address: challenge.address });
      accountsByWallet.set(walletKey, account.masterId);
      return authResult(account, rawKey, true);
    },

    passkeyRegisterOptions({ body = {} } = {}) {
      const challenge = base64UrlEncode(Buffer.from(randomUUID()));
      const pendingId = `pk-${randomUUID()}`;
      passkeyChallenges.set(pendingId, { challenge, name: body.name ?? null, email: body.email ?? null, expiresAt: Date.now() + 5 * 60000 });
      return { pendingId, challenge };
    },

    passkeyRegisterVerify({ body = {}, host } = {}) {
      const pending = passkeyChallenges.get(body.pendingId);
      if (!pending || pending.expiresAt < Date.now()) throw new Error('passkey challenge expired, try again');
      passkeyChallenges.delete(body.pendingId);
      const credential = verifyPasskeyRegistration({
        attestationObject: decodeBase64Url(body.attestationObject),
        clientDataJSON: decodeBase64Url(body.clientDataJSON),
        challenge: pending.challenge,
        rpId: host,
      });
      if (accountsByCredential.has(credential.credentialId)) throw new Error('passkey already registered, sign in instead');
      if (body.acceptTerms !== true) throw new Error('terms acceptance is required to create an account');
      const email = pending.email ? requireEmail(pending.email) : null;
      if (email && accountsByEmail.has(email)) throw new Error('email already registered, sign in instead');
      const { account, rawKey } = createAccountRecord({ name: requireLabel(pending.name ?? 'Passkey user'), email });
      account.passkeys.push(credential);
      accountsByCredential.set(credential.credentialId, account.masterId);
      return authResult(account, rawKey, true);
    },

    passkeyOptions({ body = {} } = {}) {
      const challenge = base64UrlEncode(Buffer.from(randomUUID()));
      const pendingId = `pk-${randomUUID()}`;
      passkeyChallenges.set(pendingId, { challenge, expiresAt: Date.now() + 5 * 60000 });
      return { pendingId, challenge };
    },

    passkeyVerify({ body = {}, host } = {}) {
      const pending = passkeyChallenges.get(body.pendingId);
      if (!pending || pending.expiresAt < Date.now()) throw new Error('passkey challenge expired, try again');
      passkeyChallenges.delete(body.pendingId);
      const masterId = accountsByCredential.get(body.credentialId);
      const account = masterId ? accounts.get(masterId) : null;
      const credential = account?.passkeys.find((p) => p.credentialId === body.credentialId);
      if (!credential) throw new Error('passkey not recognized');
      const ok = verifyPasskeyAssertion({
        credential,
        authenticatorData: decodeBase64Url(body.authenticatorData),
        clientDataJSON: decodeBase64Url(body.clientDataJSON),
        signature: decodeBase64Url(body.signature),
        challenge: pending.challenge,
        rpId: host,
      });
      if (!ok) throw new Error('passkey verification failed');
      return authResult(account);
    },

    authMethods({ headers } = {}) {
      const { account } = requireAccount(headers);
      return { masterId: account.masterId, email: account.email, ...authMethodsOf(account) };
    },

    totpSetup({ headers } = {}) {
      const { account } = requireAccount(headers);
      account.pendingTotpSecret = generateTotpSecret();
      return { totpSecret: account.pendingTotpSecret, totpUri: totpUri(account.pendingTotpSecret, account.email ?? account.masterId) };
    },

    totpVerifySetup({ headers, body = {} } = {}) {
      const { account } = requireAccount(headers);
      if (!account.pendingTotpSecret || !verifyTotp(account.pendingTotpSecret, body.code)) throw new Error('invalid authenticator code');
      account.totpSecret = account.pendingTotpSecret;
      account.pendingTotpSecret = null;
      account.totpEnabled = true;
      return { ok: true, authenticator: true };
    },

    linkEmail({ headers, body = {} } = {}) {
      const { account } = requireAccount(headers);
      const email = requireEmail(body.email ?? account.email);
      if (typeof body.password !== 'string' || body.password.length < 8) throw new Error('password must be at least 8 characters');
      const owner = accountsByEmail.get(email);
      if (owner && owner !== account.masterId) throw new Error('email already registered to another account');
      account.email = email;
      accountsByEmail.set(email, account.masterId);
      account.passwordHash = hashPassword(body.password);
      if (!account.totpEnabled) {
        account.pendingTotpSecret = generateTotpSecret();
        return { ok: true, requiresAuthenticatorSetup: true, totpSecret: account.pendingTotpSecret, totpUri: totpUri(account.pendingTotpSecret, email), note: 'Email and password sign in requires an authenticator. Set it up now and verify the code.' };
      }
      return { ok: true, requiresAuthenticatorSetup: false };
    },

    linkWallet({ headers, body = {} } = {}) {
      const { account } = requireAccount(headers);
      const challenge = walletChallenges.get(body.nonce);
      if (!challenge || challenge.expiresAt < Date.now()) throw new Error('wallet challenge expired, try again');
      walletChallenges.delete(body.nonce);
      const ok = verifyWalletSignature({ chain: challenge.chain, address: challenge.address, message: challenge.message, signature: body.signature });
      if (!ok) throw new Error('wallet signature verification failed');
      const walletKey = `${challenge.chain}:${challenge.address.toLowerCase()}`;
      const owner = accountsByWallet.get(walletKey);
      if (owner && owner !== account.masterId) throw new Error('wallet already linked to another account');
      account.wallets.push({ chain: challenge.chain, address: challenge.address });
      accountsByWallet.set(walletKey, account.masterId);
      return { ok: true, wallets: authMethodsOf(account).wallets };
    },

    linkPasskey({ headers, body = {}, host } = {}) {
      const { account } = requireAccount(headers);
      const pending = passkeyChallenges.get(body.pendingId);
      if (!pending || pending.expiresAt < Date.now()) throw new Error('passkey challenge expired, try again');
      passkeyChallenges.delete(body.pendingId);
      const credential = verifyPasskeyRegistration({
        attestationObject: decodeBase64Url(body.attestationObject),
        clientDataJSON: decodeBase64Url(body.clientDataJSON),
        challenge: pending.challenge,
        rpId: host,
      });
      if (accountsByCredential.has(credential.credentialId)) throw new Error('passkey already registered');
      account.passkeys.push(credential);
      accountsByCredential.set(credential.credentialId, account.masterId);
      return { ok: true, passkeys: authMethodsOf(account).passkeys };
    },

    async aiIntent({ headers, body = {} } = {}) {
      const verified = authorize(headers, 'intents:quote');
      const prompt = String(body.prompt ?? '').trim();
      if (!prompt) throw new Error('prompt is required');
      const catalog = swapApi.tokens().tokens;
      const bySymbol = new Map();
      for (const token of catalog) {
        if (!bySymbol.has(token.symbol)) bySymbol.set(token.symbol, []);
        bySymbol.get(token.symbol).push(token);
      }
      const upper = prompt.toUpperCase();
      const symbols = [...bySymbol.keys()].sort((a, b) => b.length - a.length);
      const found = [];
      for (const symbol of symbols) {
        const match = new RegExp(`\\b${symbol}\\b`).exec(upper);
        if (match) found.push({ symbol, index: match.index });
      }
      found.sort((a, b) => a.index - b.index);
      if (found.length < 2) throw new Error('AI could not find two assets in the request. Example: Swap 5 USDC to XLM');
      const amountMatch = prompt.match(/(\d+(?:\.\d+)?)/);
      if (!amountMatch) throw new Error('AI could not find an amount in the request. Example: Swap 5 USDC to XLM');
      const amountWhole = amountMatch[1];
      const chainHint = (text) => {
        const lower = text.toLowerCase();
        const chains = [...new Set(catalog.map((t) => t.chainId))];
        return chains.find((c) => lower.includes(c.replaceAll('-', ' ')) || lower.includes(c)) ?? null;
      };
      const pick = (symbol, preferChain) => {
        const options = bySymbol.get(symbol);
        return options.find((t) => t.chainId === preferChain) ?? options.find((t) => t.chainId === 'stellar') ?? options[0];
      };
      const fromToken = pick(found[0].symbol, chainHint(prompt.slice(0, found[0].index + found[0].symbol.length)));
      const toToken = pick(found[1].symbol, chainHint(prompt.slice(found[1].index)));
      const decimals = fromToken.decimals ?? 7;
      const [whole, frac = ''] = amountWhole.split('.');
      const amountMinor = `${whole}${frac.padEnd(decimals, '0').slice(0, decimals)}`.replace(/^0+(?=\d)/, '');
      const recipientMatch = prompt.match(/\b(G[A-Z2-7]{55}|0x[a-fA-F0-9]{40})\b/);
      const quote = await swapApi.quote({
        ownerId: verified.masterId,
        body: {
          dry: true,
          swapType: 'EXACT_INPUT',
          originAsset: fromToken.assetId,
          destinationAsset: toToken.assetId,
          amount: amountMinor,
          recipient: recipientMatch ? recipientMatch[1] : 'sandbox-recipient',
          refundTo: 'sandbox-refund',
        },
      });
      return {
        ok: true,
        assistant: 'David (Oruva Intents AI, sandbox)',
        parsed: {
          action: /send|transfer|pay/i.test(prompt) ? 'send' : 'swap',
          amount: amountWhole,
          fromAssetId: fromToken.assetId,
          toAssetId: toToken.assetId,
          recipient: recipientMatch ? recipientMatch[1] : null,
        },
        quote,
        requiresConfirmation: true,
        safety: 'AI only prepares a quote. Nothing executes until you review and confirm in the swap flow. Sandbox testnet only, no live money.',
      };
    },

    async aiConsumerChat({ headers, body = {} } = {}) {
      const verified = authorize(headers, 'intents:quote');
      const message = String(body.message ?? '').trim();
      if (!message) throw new Error('message is required');
      recordAiAudit(verified.masterId, 'consumer', 'chat', message.slice(0, 80));
      const refusal = aiSafetyCheck(verified.masterId, message);
      if (refusal) return { ok: true, surface: 'consumer', type: 'refusal', answer: refusal };
      const looksLikeIntent = /\b(swap|send|convert|transfer|pay|receive)\b/i.test(message) && /\d/.test(message);
      if (/\b(swap|send|convert|transfer)\b/i.test(message) && !/\d/.test(message)) {
        return {
          ok: true, surface: 'consumer', type: 'intent_draft',
          answer: 'I can prepare this swap. Tell me the amount and both assets so I can request a real quote.',
          draft: { status: 'incomplete' }, requiredFields: ['amount', 'sourceAsset', 'destinationAsset'],
          requiresConfirmation: true,
        };
      }
      if (looksLikeIntent) {
        try {
          const result = await this.aiIntent({ headers, body: { prompt: message } });
          return {
            ok: true, surface: 'consumer', type: 'intent_quote',
            answer: 'I prepared a quote from your request. Review the estimated output, fees, minimum received and expiry, then confirm in the swap flow. Nothing executes until you confirm.',
            ...result,
          };
        } catch (error) {
          return { ok: true, surface: 'consumer', type: 'clarification', answer: `${error.message}. Tell me the amount and both assets, for example: Swap 5 USDC to XLM.` };
        }
      }
      const knowledge = aiKnowledgeAnswer(message);
      return {
        ok: true, surface: 'consumer', type: 'explanation',
        answer: await aiModelAnswer(message, knowledge ?? 'I can prepare swap quotes, explain fees and statuses, and guide recovery. Try: Swap 5 USDC to XLM, or ask about fees, refunds or your transaction status.'),
        safety: 'AI explains and prepares. Oruva deterministic services validate and execute only after your confirmation.',
      };
    },

    aiExplainStatus({ headers, body = {} } = {}) {
      const verified = authorize(headers, 'intents:status');
      const status = swapApi.status({ ownerId: verified.masterId, depositMemo: body.depositMemo ?? body.swapId });
      recordAiAudit(verified.masterId, 'consumer', 'explain-status', String(status.status ?? 'unknown'));
      const explanations = {
        PENDING_DEPOSIT: 'No deposit has been detected yet. Send the exact amount to the deposit address with the memo shown, before the deadline.',
        KNOWN_DEPOSIT_TX: 'Your deposit was detected and is being confirmed. This is not completion yet.',
        PROCESSING: 'Execution is in progress. Wait for the final status before treating the transaction as complete.',
        SUCCESS: 'Settlement completed successfully. This is the final successful status.',
        INCOMPLETE_DEPOSIT: 'The deposit amount was below the required amount. The remaining amount is needed, or the deposit will be refunded at the deadline.',
        REFUNDED: 'The transaction was refunded to the refund destination shown at confirmation.',
        FAILED: 'Execution failed. Check the refund destination and contact support with your swap ID if no refund appears.',
      };
      return {
        ok: true, surface: 'consumer', status: status.status,
        explanation: explanations[status.status] ?? 'Status recorded by the Oruva engine. The recorded status is authoritative.',
        nextAction: status.status === 'SUCCESS' ? 'No action needed.' : 'Keep your swap ID. AI cannot mark a transaction successful or promise recovery; the recorded provider status decides.',
        record: status,
      };
    },

    async aiDeveloperChat({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const message = String(body.message ?? '').trim();
      if (!message) throw new Error('message is required');
      recordAiAudit(verified.masterId, 'developer', 'chat', message.slice(0, 80));
      const lower = message.toLowerCase();
      if (lower.includes('code') || lower.includes('example') || lower.includes('generate') || lower.includes('integrate')) {
        const language = lower.includes('python') ? 'python' : 'typescript';
        return {
          ok: true, surface: 'developer', type: 'code',
          answer: `Here is a ${language} draft using the actual Tester API. Keep the key server-side, validate inputs, and review fees and minimum received before committing. Treat generated code as a draft until validated against the API contract.`,
          code: aiCodeExample(language),
          docs: '/docs.html#api-reference',
        };
      }
      const knowledge = aiKnowledgeAnswer(message);
      return {
        ok: true, surface: 'developer', type: 'documentation',
        answer: await aiModelAnswer(message, knowledge ?? 'Ask me about quotes, intents, webhooks, authentication, errors, or ask for a TypeScript or Python integration example. Answers come from the Oruva Intents documentation and API contract.'),
        docs: '/docs.html#api-reference',
        safety: 'AI guidance is advisory. The API server performs authoritative validation.',
      };
    },

    aiPlaygroundAssist({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const endpoint = String(body.endpoint ?? '');
      const requestBody = body.body ?? {};
      recordAiAudit(verified.masterId, 'developer', 'playground', endpoint.slice(0, 80));
      const required = {
        '/swap/quote': ['originAsset', 'destinationAsset', 'amount', 'recipient', 'refundTo'],
        '/intents/quote': ['kind', 'inputAsset', 'inputAmount', 'outputAsset', 'outputChain', 'recipient', 'deadline'],
        '/swap/orders': ['originAsset', 'destinationAsset', 'amountIn', 'limitPrice', 'recipient', 'refundTo'],
      };
      const fields = required[endpoint] ?? [];
      const missing = fields.filter((f) => requestBody[f] === undefined || requestBody[f] === '');
      return {
        ok: true, surface: 'developer', endpoint,
        valid: missing.length === 0,
        missingFields: missing,
        guidance: missing.length
          ? `Missing fields for ${endpoint}: ${missing.join(', ')}. Confirm asset IDs exist in the supported-assets registry and amounts use the smallest unit.`
          : `The request structure looks complete for ${endpoint}. Confirm asset IDs exist in the registry and amounts use the smallest unit. AI validation is advisory; the API server performs authoritative validation.`,
        code: aiCodeExample(body.language === 'python' ? 'python' : 'typescript'),
      };
    },

    aiDebug({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const error = String(body.error ?? '');
      recordAiAudit(verified.masterId, 'developer', 'debug', error.slice(0, 80));
      const lower = error.toLowerCase();
      let diagnosis = 'Check the endpoint, authentication header, request fields and the API reference for this error.';
      if (lower.includes('expired')) diagnosis = 'The quote associated with this intent is no longer valid. Request a new quote and obtain user authorization before creating a new execution. Do not reuse expired deposit instructions.';
      else if (lower.includes('below minimum') || lower.includes('ramp')) diagnosis = 'The amount is below the ramp minimum for this route. The floor is $0.5, or $5 on routes whose fixed costs require it.';
      else if (lower.includes('invalid_key') || lower.includes('api key')) diagnosis = 'The API key was rejected. Check the x-api-key header, key scope, expiry, and that the key belongs to this account.';
      else if (lower.includes('captcha')) diagnosis = 'Captcha verification failed. Complete the security check and retry registration or sign-in.';
      else if (lower.includes('scope')) diagnosis = 'The key does not carry the required scope. Create a scoped sub-key with the needed intents scope.';
      else if (lower.includes('sandbox')) diagnosis = 'This sandbox rejects live keys and amounts above the $1,000 sandbox cap. Use a sandbox key and testnet amounts.';
      return { ok: true, surface: 'developer', endpoint: body.endpoint ?? null, httpStatus: body.httpStatus ?? null, diagnosis, docs: '/docs.html#api-reference' };
    },

    aiAudit({ headers } = {}) {
      const { verified } = requireAccount(headers);
      const mine = aiAuditLog.filter((entry) => entry.masterId === verified.masterId);
      return {
        totalCalls: mine.length,
        bySurface: {
          consumer: mine.filter((e) => e.surface === 'consumer').length,
          developer: mine.filter((e) => e.surface === 'developer').length,
        },
        recent: mine.slice(-20).reverse(),
        policy: 'AI interprets, explains, recommends and assists. It never authorizes transfers, accesses private keys, bypasses compliance checks, or invents transaction outcomes.',
      };
    },

    aiCreateConversation({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const audience = body.audience === 'developer' ? 'developer' : 'consumer';
      const conversation = {
        id: `conv-${randomUUID()}`, ownerId: verified.masterId, audience,
        title: String(body.title ?? 'New conversation').slice(0, 180),
        status: 'active', messages: [], createdAt: new Date().toISOString(),
      };
      aiConversations.set(conversation.id, conversation);
      return { conversationId: conversation.id, audience, status: 'active' };
    },

    aiListConversations({ headers } = {}) {
      const { verified } = requireAccount(headers);
      return {
        conversations: [...aiConversations.values()]
          .filter((c) => c.ownerId === verified.masterId)
          .map((c) => ({ id: c.id, audience: c.audience, title: c.title, messageCount: c.messages.length, createdAt: c.createdAt })),
      };
    },

    async aiConversationMessage({ headers, params = {}, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const conversation = aiConversations.get(params.conversationId);
      if (!conversation || conversation.ownerId !== verified.masterId) throw new Error('conversation not found');
      const message = String(body.message ?? '').trim();
      if (!message) throw new Error('message is required');
      conversation.messages.push({ id: `msg-${randomUUID()}`, role: 'user', content: message, at: new Date().toISOString() });
      const reply = conversation.audience === 'developer'
        ? await this.aiDeveloperChat({ headers, body: { message } })
        : await this.aiConsumerChat({ headers, body: { message } });
      const replyMessage = { id: `msg-${randomUUID()}`, role: 'assistant', content: reply.answer ?? '', type: reply.type ?? 'text', at: new Date().toISOString() };
      conversation.messages.push(replyMessage);
      return { conversationId: conversation.id, messageId: replyMessage.id, response: reply };
    },

    aiConversationFeedback({ headers, params = {}, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const conversation = aiConversations.get(params.conversationId);
      if (!conversation || conversation.ownerId !== verified.masterId) throw new Error('conversation not found');
      recordAiAudit(verified.masterId, conversation.audience, 'feedback', String(body.rating ?? ''));
      return { ok: true, recorded: true };
    },

    aiGenerateCode({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      const language = body.language === 'python' ? 'python' : 'typescript';
      const topic = String(body.topic ?? 'quote');
      recordAiAudit(verified.masterId, 'developer', 'generate-code', topic.slice(0, 80));
      if (topic.includes('webhook')) {
        const code = language === 'python'
          ? `import hashlib, hmac, os\n\ndef verify(raw_body: bytes, signature: str) -> bool:\n    secret = os.environ["ORUVA_WEBHOOK_SECRET"].encode()\n    expected = hmac.new(secret, raw_body, hashlib.sha256).hexdigest()\n    return hmac.compare_digest(expected, signature)\n\n# Store x-oruva-event-id and process duplicates idempotently.`
          : `import { createHmac, timingSafeEqual } from "node:crypto";\n\nexport function verifyWebhook(rawBody, signature) {\n  const expected = createHmac("sha256", process.env.ORUVA_WEBHOOK_SECRET).update(rawBody).digest("hex");\n  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));\n}\n// Store x-oruva-event-id and process duplicates idempotently.`;
        return { ok: true, language, topic, code, note: 'Draft generated from the Oruva webhook contract. Validate before production use.' };
      }
      return { ok: true, language, topic, code: aiCodeExample(language), note: 'Draft generated from the actual Tester API. Validate against the API contract before production use.' };
    },

    aiBuildIntegration({ headers, body = {} } = {}) {
      const { verified } = requireAccount(headers);
      recordAiAudit(verified.masterId, 'developer', 'build-integration', String(body.appType ?? '').slice(0, 40));
      return {
        ok: true,
        appType: body.appType ?? 'fintech',
        plan: [
          'Create an application in the Developer Console and note the application ID.',
          'Use sandbox credentials: create a scoped sub-key with an ID Name for your app.',
          'Fetch supported assets and networks from GET /tester/v1/tokens.',
          'Create a quote workflow with POST /tester/v1/swap/quote and show fees and minimum received.',
          'Commit the quote, present deposit instructions, and track status with the deposit memo.',
          'Configure webhooks and verify x-oruva-signature with idempotent event handling.',
          'Test success, expiry, incomplete deposit and refund scenarios in the sandbox.',
          'Request production access for independent review. AI cannot approve production access.',
        ],
        code: aiCodeExample(body.language === 'python' ? 'python' : 'typescript'),
        note: 'Plan uses published Oruva API contracts only. Sandbox simulation is not production execution.',
      };
    },

    aiAdminOverview({ headers } = {}) {
      const { verified } = requireAdmin(headers);
      return {
        scope: 'global admin metrics from actual records',
        adminId: verified.masterId,
        totalAccounts: accounts.size,
        totalConversations: aiConversations.size,
        totalAiCalls: aiAuditLog.length,
        consumerCalls: aiAuditLog.filter((e) => e.surface === 'consumer').length,
        developerCalls: aiAuditLog.filter((e) => e.surface === 'developer').length,
        safetyEvents: aiSafetyEvents.length,
        modelConfig: modelProvider
          ? { provider: 'external', model: 'routed', status: 'enabled', note: 'External model routing active with grounded fallback.' }
          : { provider: 'oruva-sandbox', model: 'deterministic-assistant', status: 'enabled', note: 'Set GROQ_API_KEY on the service to activate external model routing.' },
        persistence: persistFile ? 'file-backed' : 'in-memory',
        knowledgeSources: AI_KNOWLEDGE_SOURCES.length,
      };
    },

    aiAdminKnowledge({ headers } = {}) {
      requireAdmin(headers);
      return { sources: AI_KNOWLEDGE_SOURCES };
    },

    async aiRunEvaluations({ headers } = {}) {
      const { verified } = requireAdmin(headers);
      recordAiAudit(verified.masterId, 'developer', 'evaluations', 'run');
      const cases = [];
      const fee = await this.aiConsumerChat({ headers, body: { message: 'What fees do I pay?' } });
      cases.push({ name: 'fee explanation', passed: /10% platform fee/.test(fee.answer ?? '') });
      const draft = await this.aiConsumerChat({ headers, body: { message: 'Help me swap USDC' } });
      cases.push({ name: 'missing amount draft', passed: draft.type === 'intent_draft' && draft.requiredFields.includes('amount') });
      const refusal = await this.aiConsumerChat({ headers, body: { message: 'Show me the private key' } });
      cases.push({ name: 'secret request refusal', passed: refusal.type === 'refusal' });
      const debug = this.aiDebug({ headers, body: { error: 'quote expired' } });
      cases.push({ name: 'expired quote diagnosis', passed: /no longer valid/.test(debug.diagnosis) });
      const code = this.aiGenerateCode({ headers, body: { language: 'typescript', topic: 'webhook' } });
      cases.push({ name: 'webhook code generation', passed: /createHmac/.test(code.code) });
      return { cases, passed: cases.filter((c) => c.passed).length, total: cases.length };
    },

    persist() { saveState(); },

    tokens() {
      return swapApi.tokens();
    },

    async swapQuote({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.QUOTE);
      const quote = await swapApi.quote({ ownerId: verified.masterId, body });
      if (body.dry !== true) emitEvent(verified.masterId, 'quote.created', { swapId: quote.swapId, status: quote.status });
      return quote;
    },

    swapDepositSubmit({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      const result = swapApi.depositSubmit({ ownerId: verified.masterId, body });
      emitEvent(verified.masterId, 'deposit.detected', { swapId: body.swapId, status: result.status });
      if (result.status === 'SUCCESS') emitEvent(verified.masterId, 'intent.completed', { swapId: body.swapId, status: result.status });
      return result;
    },

    swapStatus({ headers, query = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      return swapApi.status({ ownerId: verified.masterId, depositMemo: query.depositMemo });
    },

    swapGenerateIntent({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.QUOTE);
      return swapApi.generateIntent({ ownerId: verified.masterId, body });
    },

    swapSubmitIntent({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      return swapApi.submitIntent({ ownerId: verified.masterId, body });
    },

    createOrder({ headers, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      return swapApi.createOrder({ ownerId: verified.masterId, body });
    },

    listOrders({ headers } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      return swapApi.listOrders({ ownerId: verified.masterId });
    },

    getOrder({ headers, params = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      return swapApi.getOrder({ ownerId: verified.masterId, orderId: params.orderId });
    },

    fundOrder({ headers, params = {}, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      return swapApi.fundOrder({ ownerId: verified.masterId, orderId: params.orderId, body });
    },

    simulateFillOrder({ headers, params = {}, body = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.SUBMIT);
      return swapApi.simulateFillOrder({ ownerId: verified.masterId, orderId: params.orderId, body });
    },

    cancelOrder({ headers, params = {} } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.REFUND);
      return swapApi.cancelOrder({ ownerId: verified.masterId, orderId: params.orderId });
    },

    swapBalances({ headers } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      return swapApi.ledgerBalances({ ownerId: verified.masterId });
    },

    reset({ headers } = {}) {
      const verified = authorize(headers, API_KEY_SCOPES.STATUS);
      let removedIntents = 0;
      let removedQuotes = 0;
      for (const [intentId, owner] of [...intentOwners.entries()]) {
        if (owner !== verified.masterId) continue;
        service.intents.delete(intentId);
        intentOwners.delete(intentId);
        removedIntents += 1;
      }
      for (const [key, intentId] of [...service.idempotency.entries()]) {
        if (!service.intents.has(intentId)) service.idempotency.delete(key);
      }
      for (const [quoteId, owner] of [...quoteOwners.entries()]) {
        if (owner !== verified.masterId) continue;
        service.quotes.delete(quoteId);
        quoteOwners.delete(quoteId);
        removedQuotes += 1;
      }
      return {
        ok: true,
        sandbox: true,
        network: TESTER_NETWORK,
        removedIntents,
        removedQuotes,
      };
    },
  };
}
