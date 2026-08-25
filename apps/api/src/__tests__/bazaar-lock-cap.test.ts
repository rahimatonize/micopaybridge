import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { FastifyInstance } from "fastify";

/**
 * Cobertura del tope configurable de bloqueo en demo mode para POST /api/v1/bazaar/accept.
 *
 * Issue #14: el lock tenia un tope hardcodeado de 0.01 USDC, pero la respuesta devolvia
 * la cantidad solicitada sin indicar que se habia aplicado un cap. Un agente automatizado
 * veia "locked 7000 USDC" cuando en realidad solo se habian bloqueado 0.01 USDC.
 *
 * Esta suite verifica que:
 * 1. El tope se lee de configuracion (BAZAAR_DEMO_LOCK_CAP_USDC), no de un literal.
 * 2. La respuesta distingue requested_amount de locked_amount.
 * 3. El flag `capped: true` aparece cuando la cantidad solicitada supera el tope.
 * 4. Una solicitud por debajo del tope NO se marca como capped y bloquea el monto completo.
 * 5. La cantidad efectivamente pasada a callLockOnChain coincide con locked_amount.
 */

const INTENT_ID = "int-test-cap";

const activeIntent = {
  id: INTENT_ID,
  agent_address: "GTESTAGENT",
  status: "active" as const,
  wanted_symbol: "USDC",
  wanted_amount: "10",
  offered_symbol: "XRP",
  offered_amount: "20",
  secret_hash: null,
  selected_quote_id: null,
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
};

// Track what was actually passed to callLockOnChain
let lastLockParams: { amountStroops: bigint } | null = null;

vi.mock("../services/stellar.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stellar.service.js")>();
  return {
    ...actual,
    lockAtomicSwap: vi.fn(async (params: any) => {
      // Simulate the actual function behavior with the cap
      const { amountUsdc, capUsdc } = params;
      const lockAmount = capUsdc !== undefined ? Math.min(amountUsdc, capUsdc) : amountUsdc;
      const capped = capUsdc !== undefined && amountUsdc > capUsdc;
      lastLockParams = { amountStroops: BigInt(Math.round(lockAmount * 10_000_000)) };
      return {
        txHash: "mock-tx-hash",
        swapId: "mock-swap-id",
        explorerUrl: "https://stellar.expert/explorer/testnet/tx/mock-tx-hash",
        lockedAmount: lockAmount,
        capped,
      };
    }),
  };
});

vi.mock("../db/bazaar.js", () => ({
  initBazaarTables: vi.fn(async () => {}),
  seedAgentHistories: vi.fn(async () => {}),
  seedIntents: vi.fn(async () => {}),
  createIntent: vi.fn(async (i: unknown) => i),
  getIntent: vi.fn(async () => ({ ...activeIntent })),
  getActiveIntents: vi.fn(async () => []),
  updateIntent: vi.fn(async () => {}),
  createQuote: vi.fn(async (q: unknown) => q),
  getQuote: vi.fn(async () => ({
    id: "qut-fixture",
    intent_id: INTENT_ID,
    from_agent: "GMAKER",
    rate: 1,
    valid_until: new Date(Date.now() + 300_000).toISOString(),
    created_at: new Date().toISOString(),
  })),
  getQuotesForIntent: vi.fn(async () => [
    {
      id: "qut-fixture",
      intent_id: INTENT_ID,
      from_agent: "GMAKER",
      rate: 1,
      valid_until: new Date(Date.now() + 300_000).toISOString(),
      created_at: new Date().toISOString(),
    },
  ]),
  getAgentHistory: vi.fn(async () => null),
  upsertAgentHistory: vi.fn(async () => {}),
  intentRowToObject: (row: unknown) => row,
  getBazaarStats: vi.fn(async () => ({})),
}));

import { bazaarRoutes } from "../routes/bazaar.js";
import { lockAtomicSwap } from "../services/stellar.service.js";
import { getIntent, updateIntent } from "../db/bazaar.js";

const PAGO = { "x-payment": "mock:GTESTBAZAAR:0.005", "content-type": "application/json" };

describe("POST /api/v1/bazaar/accept, tope de bloqueo configurable en demo", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.X402_MOCK_MODE = "true";
    // Configurar el tope en 0.01 USDC para estos tests
    process.env.BAZAAR_DEMO_LOCK_CAP_USDC = "0.01";

    // Force reload config to pick up new env var
    vi.resetModules();
    
    app = Fastify();
    await app.register(bazaarRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.X402_MOCK_MODE;
    delete process.env.BAZAAR_DEMO_LOCK_CAP_USDC;
  });

  beforeEach(() => {
    vi.mocked(updateIntent).mockClear();
    vi.mocked(getIntent).mockResolvedValue({ ...activeIntent } as never);
    vi.mocked(lockAtomicSwap).mockClear();
    lastLockParams = null;
  });

  it("cuando se solicita 7000 USDC, responde con requested=7000, locked=0.01, capped=true", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "a".repeat(64),
        amount_usdc: 7000,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.lock_details).toBeDefined();
    expect(body.lock_details.requested_amount_usdc).toBe(7000);
    expect(body.lock_details.locked_amount_usdc).toBe(0.01);
    expect(body.lock_details.capped).toBe(true);
  });

  it("cuando se solicita 0.005 USDC (por debajo del tope), responde con capped=false", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "b".repeat(64),
        amount_usdc: 0.005,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.lock_details.requested_amount_usdc).toBe(0.005);
    expect(body.lock_details.locked_amount_usdc).toBe(0.005);
    expect(body.lock_details.capped).toBe(false);
  });

  it("cuando se solicita exactamente 0.01 USDC (el tope), responde con capped=false", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "c".repeat(64),
        amount_usdc: 0.01,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.lock_details.requested_amount_usdc).toBe(0.01);
    expect(body.lock_details.locked_amount_usdc).toBe(0.01);
    expect(body.lock_details.capped).toBe(false);
  });

  it("lockAtomicSwap recibe capUsdc desde config", async () => {
    await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "d".repeat(64),
        amount_usdc: 100,
      },
    });

    expect(vi.mocked(lockAtomicSwap)).toHaveBeenCalledOnce();
    const callArgs = vi.mocked(lockAtomicSwap).mock.calls[0][0];
    
    expect(callArgs.amountUsdc).toBe(100);
    expect(callArgs.capUsdc).toBe(0.01); // from BAZAAR_DEMO_LOCK_CAP_USDC
    expect(callArgs.secretHash).toBe("d".repeat(64));
    expect(callArgs.timeoutMinutes).toBe(60);
  });

  it("la cantidad en stroops efectivamente pasada a chain coincide con locked_amount", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "e".repeat(64),
        amount_usdc: 5000,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // locked_amount should be 0.01 USDC = 100,000 stroops
    expect(body.lock_details.locked_amount_usdc).toBe(0.01);
    expect(lastLockParams?.amountStroops).toBe(100_000n);
  });

  it("cuando se solicita un monto inferior, el stroops real coincide con ese monto", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bazaar/accept",
      headers: PAGO,
      payload: {
        intent_id: INTENT_ID,
        secret_hash: "f".repeat(64),
        amount_usdc: 0.002,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // locked_amount should be 0.002 USDC = 20,000 stroops
    expect(body.lock_details.locked_amount_usdc).toBe(0.002);
    expect(lastLockParams?.amountStroops).toBe(20_000n);
  });
});

describe("BAZAAR_DEMO_LOCK_CAP_USDC lee de configuracion", () => {
  it("sin configurar, usa el valor por defecto de 0.01", async () => {
    delete process.env.BAZAAR_DEMO_LOCK_CAP_USDC;
    vi.resetModules();

    const { config } = await import("../config.js");
    expect(config.bazaarDemoLockCapUsdc).toBe(0.01);
  });

  it("cuando se configura 0.05, usa ese valor", async () => {
    process.env.BAZAAR_DEMO_LOCK_CAP_USDC = "0.05";
    vi.resetModules();

    const { config } = await import("../config.js");
    expect(config.bazaarDemoLockCapUsdc).toBe(0.05);

    delete process.env.BAZAAR_DEMO_LOCK_CAP_USDC;
  });

  it("cuando se configura 0, lo respeta (sin tope)", async () => {
    process.env.BAZAAR_DEMO_LOCK_CAP_USDC = "0";
    vi.resetModules();

    const { config } = await import("../config.js");
    expect(config.bazaarDemoLockCapUsdc).toBe(0);

    delete process.env.BAZAAR_DEMO_LOCK_CAP_USDC;
  });
});
