// Oruva Intents Tester API and sandbox.
//
// A testnet-only surface that lets other developers use and test
// Oruva Intents without touching live money. Developers issue
// their own sandbox keys, run capped quote, submit, status, refund
// and simulated-fill flows, and reset their sandbox state. Every
// record is isolated per API key. Settlement here is simulated:
// no real funds move and no mainnet path exists in this module.

import { createHmac, randomUUID } from 'node:crypto';
import { API_KEY_SCOPES, ApiKeyStore } from './apiKeys.js';
import {
  ApiKeyRateLimiter,
  CctpRouteAdapter,
  IntentService,
  StellarDexRouteAdapter,
} from './intents.js';
import { createSwapApi } from './swapApi.js';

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
    };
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
      return { ok: true, ...publicAccount(account) };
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
      const { verified } = requireMaster(headers);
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
      const { verified } = requireMaster(headers);
      return { applications: accountList(applications, verified.masterId) };
    },

    listLogs({ headers } = {}) {
      const { verified } = requireMaster(headers);
      return { logs: accountList(apiLogs, verified.masterId) };
    },

    usage({ headers } = {}) {
      const { verified, account } = requireMaster(headers);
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
      const { verified } = requireMaster(headers);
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
      const { verified } = requireMaster(headers);
      return {
        webhooks: accountList(webhooks, verified.masterId).map((h) => ({
          webhookId: h.webhookId, url: h.url, events: h.events, disabled: h.disabled, createdAt: h.createdAt,
        })),
        availableEvents: [...WEBHOOK_EVENTS],
      };
    },

    async testWebhook({ headers, params = {} } = {}) {
      const { verified } = requireMaster(headers);
      const hook = accountList(webhooks, verified.masterId).find((h) => h.webhookId === params.webhookId);
      if (!hook) throw new Error('webhook not found');
      const event = { id: `evt-${randomUUID()}`, type: 'intent.created', createdAt: new Date().toISOString(), data: { test: true, note: 'Oruva Intents webhook test event' } };
      const delivery = await deliverWebhook(verified.masterId, hook, event);
      return { delivery };
    },

    disableWebhook({ headers, params = {} } = {}) {
      const { verified } = requireMaster(headers);
      const hook = accountList(webhooks, verified.masterId).find((h) => h.webhookId === params.webhookId);
      if (!hook) throw new Error('webhook not found');
      hook.disabled = true;
      return { webhookId: hook.webhookId, disabled: true };
    },

    listWebhookDeliveries({ headers } = {}) {
      const { verified } = requireMaster(headers);
      return { deliveries: accountList(webhookDeliveries, verified.masterId) };
    },

    requestProductionAccess({ headers, body = {} } = {}) {
      const { verified } = requireMaster(headers);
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
