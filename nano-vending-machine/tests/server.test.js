/**
 * Tests for the Nano (XNO) Vending Machine.
 *
 * These exercise the express routes and the on-chain verifier with a mocked
 * public RPC (no real Nano spent, no network needed) so the whole flow runs
 * offline on a plain `npm test`.
 */

const request = require('supertest');
const {
  xnoToRaw,
  isValidNanoAddress,
  verifyNanoPayment,
  assertSafeRpcUrl,
  RPC_MAX_BYTES,
} = require('../services/nano-verifier');

const B32 = '13456789abcdefghijkmnopqrstuwxyz';
const PAY_TO = 'nano_1111111111111111111111111111111111111111111111111117353trpda';
// Test-only encoder: pubkey hex -> nano_ shaped account (checksum is not
// checked by the verifier, which compares the decoded key).
function accountFromPubkeyHex(hex) {
  let bits = BigInt('0x' + hex);
  let body = '';
  for (let i = 0; i < 52; i++) {
    body = B32[Number(bits & 31n)] + body;
    bits >>= 5n;
  }
  return 'nano_' + body + '11111111';
}
// Register a confirmed send, signed for a given order's commitment.
function addBoundBlock(hash, paymentDetails, { representative } = {}) {
  FAKE_BLOCKS[hash] = {
    confirmed: true,
    amount: paymentDetails.amount_raw,
    subtype: 'send',
    contents: {
      type: 'state',
      link_as_account: PAY_TO,
      representative:
        representative || accountFromPubkeyHex(paymentDetails.representative_pubkey),
    },
  };
}

// Monkey-patch global fetch to return canned block_info responses, keyed by
// the requested block hash. The verifier only talks to the RPC via fetch.
const FAKE_BLOCKS = {
  // a confirmed send paying the burn address for 0.01 XNO (state block format
  // with link_as_account so the verifier uses string comparison)
  [Array(64).fill('a').join('')]: {
    confirmed: true,
    amount: xnoToRaw('0.01').toString(),
    subtype: 'send',
    contents: {
      type: 'state',
      link_as_account: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
    },
  },
};
const FAKE_MISSING = {
  error: 'Block not found',
};

function mockRpc() {
  return jest.fn(async (url, opts) => {
    const { hash } = JSON.parse(opts.body);
    const body = FAKE_BLOCKS[hash] || FAKE_MISSING;
    return {
      ok: true,
      status: 200,
      json: async () => body,
    };
  });
}

describe('nano-verifier', () => {
  beforeEach(() => {
    global.fetch = mockRpc();
  });
  afterEach(() => {
    delete global.fetch;
  });

  test('isValidNanoAddress accepts a real mainnet address', () => {
    expect(
      isValidNanoAddress('nano_1111111111111111111111111111111111111111111111111117353trpda')
    ).toBe(true);
    expect(isValidNanoAddress('not-an-address')).toBe(false);
  });

  test('xnoToRaw keeps tiny numeric prices and 31-digit raw amounts exact', () => {
    // String(1e-7) is "1e-7"; Number(...).toFixed(30) would give 99999999999999995474811 raw.
    expect(xnoToRaw(1e-7)).toBe(100000000000000000000000n);
    expect(xnoToRaw(5e-7)).toBe(500000000000000000000000n);
    expect(xnoToRaw(0.015)).toBe(15000000000000000000000000000n);
    // A raw amount far above 2^53 round-trips through its XNO text unchanged.
    expect(xnoToRaw('1.234567890123456789012345678901')).toBe(1234567890123456789012345678901n);
    // Finer than 1 raw, or not a number: refused instead of silently truncated.
    expect(() => xnoToRaw('0.0000000000000000000000000000001')).toThrow(/finer than 1 raw/);
    expect(() => xnoToRaw('-1')).toThrow(/Invalid XNO amount/);
    expect(() => xnoToRaw('abc')).toThrow(/Invalid XNO amount/);
  });

  test('xnoToRaw converts exactly with no float error', () => {
    expect(xnoToRaw('1')).toBe(1000000000000000000000000000000n);
    expect(xnoToRaw('0.01')).toBe(10000000000000000000000000000n);
    expect(xnoToRaw('0.0000001')).toBe(100000000000000000000000n);
  });

  test('verifies a confirmed send of the quoted amount to the quoted address', async () => {
    const result = await verifyNanoPayment({
      blockHash: Array(64).fill('a').join(''),
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.01'),
    });
    expect(result.verified).toBe(true);
  });

  test('fails closed on a missing block (not paid yet)', async () => {
    const result = await verifyNanoPayment({
      blockHash: Array(64).fill('b').join(''),
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.01'),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('Block not found');
  });

  test('fails closed on an malformed block hash without any RPC call', async () => {
    global.fetch = jest.fn();
    const result = await verifyNanoPayment({
      blockHash: 'nope',
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.01'),
    });
    expect(result.verified).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('fails closed when amount is below the quoted minimum', async () => {
    // amount in FAKE_BLOCKS is 0.01; require 0.02 -> underpaid
    const result = await verifyNanoPayment({
      blockHash: Array(64).fill('a').join(''),
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.02'),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('amount below required minimum');
  });

  test('fails closed on an unconfirmed block, which block_info reports as the string "false"', async () => {
    const hash = Array(64).fill('c').join('');
    FAKE_BLOCKS[hash] = { ...FAKE_BLOCKS[Array(64).fill('a').join('')], confirmed: 'false' };
    const result = await verifyNanoPayment({
      blockHash: hash,
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.01'),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('block not confirmed');
    FAKE_BLOCKS[hash].confirmed = 'true';
    const ok = await verifyNanoPayment({
      blockHash: hash,
      payTo: 'nano_1111111111111111111111111111111111111111111111111117353trpda',
      minRaw: xnoToRaw('0.01'),
    });
    expect(ok.verified).toBe(true);
    delete FAKE_BLOCKS[hash];
  });

  test('fails closed when paid to the wrong address', async () => {
    const result = await verifyNanoPayment({
      blockHash: Array(64).fill('a').join(''),
      payTo: 'nano_3' + '4'.repeat(59),
      minRaw: xnoToRaw('0.01'),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('paid to wrong address');
  });
});

describe('HTTP routes', () => {
  let app;
  beforeEach(() => {
    global.fetch = mockRpc();
    jest.resetModules();
    // fresh module so the singleton storageMap resets between tests
    delete require.cache[require.resolve('../server')];
    app = require('../server');
  });
  afterEach(() => {
    delete global.fetch;
    delete require.cache[require.resolve('../server')];
  });

  test('GET /health reports healthy', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.protocol).toBe('nano-x402');
  });

  test('GET /inventory lists products priced in XNO', async () => {
    const res = await request(app).get('/inventory');
    expect(res.status).toBe(200);
    expect(res.body.accepted_tokens).toContain('XNO');
    expect(res.body.items[0].currency).toBe('XNO');
  });

  test('GET /buy/:id returns 402 with an exact XNO offer', async () => {
    const res = await request(app).get('/buy/classic-cola');
    expect(res.status).toBe(402);
    expect(res.headers['x402-accept']).toBe('nano:mainnet');
    expect(res.headers['x402-amount']).toBe('0.01');
    expect(res.body.payment_details.currency).toBe('XNO');
    expect(res.body.payment_details.recipient.startsWith('nano_')).toBe(true);
  });

  test('POST /confirm-payment dispenses a product after a block bound to the order', async () => {
    const buy = await request(app).get('/buy/classic-cola');
    const d = buy.body.payment_details;
    addBoundBlock('c'.repeat(64), d);

    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: d.id, block_hash: 'c'.repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.product.name).toBe('Classic Cola');
    expect(res.body.payment.finality).toContain('second');
  });

  test('POST /confirm-payment rejects an unverified block with 402', async () => {
    const buy = await request(app).get('/buy/classic-cola');
    const paymentId = buy.body.payment_details.id;

    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: paymentId, block_hash: Array(64).fill('b').join('') });
    expect(res.status).toBe(402);
    expect(res.body.reason).toBe('Block not found');
  });

  test('a correct send that is not bound to the order is refused', async () => {
    const buy = await request(app).get('/buy/classic-cola');
    // same amount and destination, but no commitment: "any unclaimed send"
    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: buy.body.payment_details.id, block_hash: 'a'.repeat(64) });
    expect(res.status).toBe(402);
    expect(res.body.reason).toBe('block is not bound to this order');
  });

  test('a block bound to order A cannot pay order B', async () => {
    const a = (await request(app).get('/buy/classic-cola')).body.payment_details;
    const b = (await request(app).get('/buy/classic-cola')).body.payment_details;
    addBoundBlock('d'.repeat(64), a);
    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: b.id, block_hash: 'd'.repeat(64) });
    expect(res.status).toBe(402);
    expect(res.body.reason).toBe('block is not bound to this order');
  });

  test('a claimed block hash is refused for any other order (one-to-one)', async () => {
    const a = (await request(app).get('/buy/classic-cola')).body.payment_details;
    const b = (await request(app).get('/buy/classic-cola')).body.payment_details;
    addBoundBlock('e'.repeat(64), a);
    expect(
      (await request(app).post('/confirm-payment').send({ payment_id: a.id, block_hash: 'e'.repeat(64) })).status
    ).toBe(200);
    // even if a second order somehow carried the same commitment, the hash is spent
    addBoundBlock('e'.repeat(64), b);
    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: b.id, block_hash: 'e'.repeat(64) });
    expect(res.status).toBe(409);
  });

  test('POST /confirm-payment rejects a payment already processed', async () => {
    const d = (await request(app).get('/buy/classic-cola')).body.payment_details;
    addBoundBlock('c'.repeat(64), d);
    await request(app).post('/confirm-payment').send({ payment_id: d.id, block_hash: 'c'.repeat(64) });
    const res = await request(app)
      .post('/confirm-payment')
      .send({ payment_id: d.id, block_hash: 'c'.repeat(64) });
    expect(res.status).toBe(409);
  });
});

describe('bounded node lookups', () => {
  test('remote plain-http RPC URLs are refused, https and loopback allowed', () => {
    expect(() => assertSafeRpcUrl('http://rpc.example.com')).toThrow();
    expect(() => assertSafeRpcUrl('https://rainstorm.city/api')).not.toThrow();
    expect(() => assertSafeRpcUrl('http://127.0.0.1:7076')).not.toThrow();
  });

  test('an oversized node response fails closed', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => 'x'.repeat(RPC_MAX_BYTES + 1),
    }));
    const r = await verifyNanoPayment({ blockHash: 'f'.repeat(64), payTo: PAY_TO, minRaw: 1n });
    expect(r.verified).toBe(false);
    expect(r.reason).toMatch(/too large/);
    expect(global.fetch.mock.calls[0][1].signal).toBeDefined();
    delete global.fetch;
  });
});
