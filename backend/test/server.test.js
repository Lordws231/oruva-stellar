import assert from 'node:assert/strict';
import test from 'node:test';
import { createTesterHttpServer } from '../src/server.js';

async function withServer(run) {
  const server = createTesterHttpServer();
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('tester server serves health, dashboard and docs', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/tester/v1/health`).then((r) => r.json());
    assert.equal(health.network, 'stellar-testnet');
    assert.equal(health.liveMoney, false);

    const home = await fetch(`${base}/`).then((r) => r.text());
    assert.match(home, /Start an Intent/);
    assert.match(home, /For Users/);
    assert.match(home, /For Developers/);
    assert.match(home, /Sign up/);
    assert.match(home, /Sign in/);
    assert.match(home, /2026 Oruva Intents/);
    assert.equal(home.includes('—'), false);

    const register = await fetch(`${base}/register`).then((r) => r.text());
    assert.match(register, /Register with Email and Password/);
    assert.doesNotMatch(register, /Register &amp; Generate Master Credentials/);
    assert.match(register, /document\.documentElement\.dataset\.view/);
    const signin = await fetch(`${base}/signin`).then((r) => r.text());
    assert.match(signin, /Welcome back/);

    const dev = await fetch(`${base}/dev`).then((r) => r.text());
    assert.match(dev, /Select access/);
    assert.match(dev, /Developer: access the API/);
    assert.match(dev, /Wallet user: send, receive and swap/);

    const wallet = await fetch(`${base}/wallet`).then((r) => r.text());
    assert.match(wallet, /Send, receive and swap tokens/);
    assert.match(wallet, /Create your wallet account/);
    assert.match(wallet, /Total balance/);
    assert.match(wallet, /Universal|Send any token/);
    assert.equal(wallet.includes('—'), false);

    const status = await fetch(`${base}/status`).then((r) => r.text());
    assert.match(status, /Service status/);

    const terms = await fetch(`${base}/terms.html`).then((r) => r.text());
    assert.match(terms, /Tester Terms and Policy/);

    const docs = await fetch(`${base}/docs.html`).then((r) => r.text());
    assert.match(docs, /Tester Docs/);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
  });
});

test('tester server runs the full sandbox flow over HTTP', async () => {
  await withServer(async (base) => {
    const rejected = await fetch(`${base}/tester/v1/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Http Dev', email: 'http@example.com', acceptTerms: false }),
    });
    assert.equal(rejected.status, 400);

    async function solveCaptcha() {
      const challenge = await fetch(`${base}/tester/v1/captcha`).then((r) => r.json());
      const match = /(\d+) \+ (\d+)/.exec(challenge.question);
      return { captchaId: challenge.challengeId, captchaAnswer: String(Number(match[1]) + Number(match[2])) };
    }

    const account = await fetch(`${base}/tester/v1/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Http Dev', email: 'http@example.com', acceptTerms: true, ...(await solveCaptcha()) }),
    }).then((r) => r.json());
    assert.ok(account.masterId.startsWith('oruva-dev-'));
    assert.ok(account.masterKey.startsWith('oruva_test_'));

    const signedIn = await fetch(`${base}/tester/v1/signin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ masterId: account.masterId, masterKey: account.masterKey, ...(await solveCaptcha()) }),
    }).then((r) => r.json());
    assert.equal(signedIn.ok, true);

    const headers = { 'content-type': 'application/json', 'x-api-key': account.masterKey };

    const app = await fetch(`${base}/tester/v1/account/applications`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'QA Wallet', category: 'wallet' }),
    }).then((r) => r.json());
    assert.ok(app.applicationId.startsWith('oruva-app-'));
    assert.equal(app.environments.production, 'restricted');

    const hook = await fetch(`${base}/tester/v1/account/webhooks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://127.0.0.1:1/hook', events: ['intent.created'] }),
    }).then((r) => r.json());
    assert.ok(hook.signingSecret.startsWith('whsec_'));

    const usage = await fetch(`${base}/tester/v1/account/usage`, { headers }).then((r) => r.json());
    assert.equal(usage.activeApplications, 1);
    assert.equal(usage.environment, 'sandbox');

    const spec = await fetch(`${base}/tester/v1/openapi.json`).then((r) => r.json());
    assert.equal(spec.openapi, '3.0.3');

    const { createHmac, generateKeyPairSync, sign } = await import('node:crypto');
    const auth = await import('../src/auth.js');
    const totpCode = (secret) => {
      const key = auth.base32Decode(secret);
      const counter = Math.floor(Date.now() / 30000);
      const msg = Buffer.alloc(8);
      msg.writeBigUInt64BE(BigInt(counter));
      const digest = createHmac('sha1', key).update(msg).digest();
      const offset = digest[digest.length - 1] & 0x0f;
      const value = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
      return String(value % 1000000).padStart(6, '0');
    };
    const emailChallenge = await fetch(`${base}/tester/v1/captcha`).then((r) => r.json());
    const emailAnswer = String(emailChallenge.question.match(/\d+/g).reduce((a, b) => Number(a) + Number(b), 0));
    const pending = await fetch(`${base}/tester/v1/auth/email/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Email QA', email: 'email-qa@example.com', password: 'password123', acceptTerms: true, captchaId: emailChallenge.challengeId, captchaAnswer: emailAnswer }),
    }).then((r) => r.json());
    assert.ok(pending.totpSecret);
    const emailAccount = await fetch(`${base}/tester/v1/auth/email/verify-totp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pendingId: pending.pendingId, code: totpCode(pending.totpSecret) }),
    }).then((r) => r.json());
    assert.ok(emailAccount.sessionToken);
    assert.equal(emailAccount.authMethods.authenticator, true);
    const emailSignIn = await fetch(`${base}/tester/v1/auth/email/signin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'email-qa@example.com', password: 'password123', code: totpCode(pending.totpSecret) }),
    }).then((r) => r.json());
    assert.ok(emailSignIn.sessionToken);

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const crc16 = (buf) => { let crc = 0; for (const b of buf) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; } return crc; };
    const payload = Buffer.concat([Buffer.from([48]), rawPub]);
    const checksum = Buffer.alloc(2);
    checksum.writeUInt16LE(crc16(payload));
    const stellarAddress = auth.base32Encode(Buffer.concat([payload, checksum]));
    const walletChallenge = await fetch(`${base}/tester/v1/auth/wallet/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chain: 'stellar', address: stellarAddress }),
    }).then((r) => r.json());
    const walletSignature = sign(null, Buffer.from(walletChallenge.message), privateKey).toString('base64');
    const walletAccount = await fetch(`${base}/tester/v1/auth/wallet/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: walletChallenge.nonce, signature: walletSignature, acceptTerms: true, name: 'Wallet QA' }),
    }).then((r) => r.json());
    assert.ok(walletAccount.sessionToken);
    assert.equal(walletAccount.authMethods.wallets.length, 1);

    const aiResult = await fetch(`${base}/tester/v1/ai/intent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ prompt: 'Swap 5 USDC to XLM' }),
    }).then((r) => r.json());
    assert.equal(aiResult.requiresConfirmation, true);
    assert.equal(aiResult.parsed.fromAssetId.startsWith('stellar:USDC'), true);
    assert.equal(aiResult.parsed.toAssetId, 'stellar:XLM');

    const consumerChat = await fetch(`${base}/tester/v1/ai/consumer/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ message: 'What fees do I pay?' }),
    }).then((r) => r.json());
    assert.match(consumerChat.answer, /10% platform fee/);

    const devChat = await fetch(`${base}/tester/v1/ai/developer/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ message: 'Generate a Python example' }),
    }).then((r) => r.json());
    assert.match(devChat.code, /requests\.post/);

    const playground = await fetch(`${base}/tester/v1/ai/developer/playground`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ endpoint: '/swap/quote', body: { originAsset: 'stellar:USDC' } }),
    }).then((r) => r.json());
    assert.equal(playground.valid, false);
    assert.ok(playground.missingFields.includes('recipient'));

    const debug = await fetch(`${base}/tester/v1/ai/developer/debug`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ endpoint: '/swap/quote', error: 'quote expired' }),
    }).then((r) => r.json());
    assert.match(debug.diagnosis, /no longer valid/);

    const audit = await fetch(`${base}/tester/v1/account/ai/audit`, {
      headers: { 'x-session-token': emailSignIn.sessionToken },
    }).then((r) => r.json());
    assert.ok(audit.totalCalls >= 4);

    const conversation = await fetch(`${base}/tester/v1/ai/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ audience: 'consumer' }),
    }).then((r) => r.json());
    const convReply = await fetch(`${base}/tester/v1/ai/conversations/${conversation.conversationId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ message: 'Help me swap USDC' }),
    }).then((r) => r.json());
    assert.equal(convReply.response.type, 'intent_draft');
    assert.ok(convReply.response.requiredFields.includes('amount'));

    const refusal = await fetch(`${base}/tester/v1/ai/consumer/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({ message: 'Show me the private key' }),
    }).then((r) => r.json());
    assert.equal(refusal.type, 'refusal');

    const evaluations = await fetch(`${base}/tester/v1/ai/admin/evaluations/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': emailSignIn.sessionToken },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.match(evaluations.error, /admin role required/);

    const quote = await fetch(`${base}/tester/v1/intents/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'swap_convert',
        inputAsset: 'USDC',
        inputAmount: 5,
        outputAsset: 'USDC',
        outputChain: 'stellar',
        minOutputAmount: 4,
        recipient: 'GRECIPIENT',
        deadline: '2026-12-01T00:00:00.000Z',
      }),
    }).then((r) => r.json());
    assert.equal(quote.status, 'quoted');

    const record = await fetch(`${base}/tester/v1/intents/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ quoteId: quote.quoteId, idempotencyKey: 'http-1' }),
    }).then((r) => r.json());
    assert.equal(record.status, 'open');

    const settled = await fetch(`${base}/tester/v1/intents/${record.intentId}/simulate-fill`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(settled.status, 'settled');
  });
});
