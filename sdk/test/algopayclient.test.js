/**
 * SDK Unit Tests — AlgoPayClient
 * Tests orchestration between Signer, Indexer, and Smart Contract ABI calls.
 */

const { AlgoPayClient, ConfigError } = require("../src");
const algosdk = require("algosdk");

jest.mock("algosdk", () => {
  const actual = jest.requireActual("algosdk");
  return {
    ...actual,
    Algodv2: jest.fn(),
    Indexer: jest.fn(),
    mnemonicToSecretKey: jest.fn(() => ({ addr: "MOCK_ADDR", sk: new Uint8Array(64) })),
    decodeAddress: jest.fn(() => ({ publicKey: new Uint8Array(32) })),
    signBytes: jest.fn(() => new Uint8Array([1,2,3])),
    makePaymentTxnWithSuggestedParamsFromObject: jest.fn(() => ({
      signTxn: jest.fn()
    })),
    waitForConfirmation: jest.fn(),
    AtomicTransactionComposer: jest.fn().mockImplementation(() => ({
      addMethodCall: jest.fn(),
      execute: jest.fn().mockResolvedValue({ txIDs: ["TX1", "TX2", "TX3", "TX_CONTRACT"] }),
      simulate: jest.fn().mockResolvedValue({ methodResults: [{ returnValue: true }] })
    })),
    makeBasicAccountTransactionSigner: jest.fn()
  };
});

describe("SDK - AlgoPayClient", () => {
  const mnemonic = "word ".repeat(24) + "word";
  
  const mockAlgod = {
    getTransactionParams: jest.fn().mockReturnValue({ do: jest.fn().mockResolvedValue({ minFee: 1000 }) }),
    sendRawTransaction: jest.fn().mockReturnValue({ do: jest.fn().mockResolvedValue({ txid: "TX_ANCHOR" }) }),
    getApplicationByID: jest.fn().mockReturnValue({ 
      do: jest.fn().mockResolvedValue({ params: { "global-state": [
        { key: Buffer.from("total_verified").toString("base64"), value: { uint: 42 } }
      ] }})
    })
  };

  afterEach(() => jest.clearAllMocks());

  it("should throw ConfigError if no mnemonic is provided", () => {
    expect(() => new AlgoPayClient({})).toThrow(ConfigError);
  });

  describe("verifyAndCommit", () => {
    it("Anchor Mode (no appId): fires a 0-ALGO self payment", async () => {
      const client = new AlgoPayClient({ mnemonic, network: "testnet", algod: mockAlgod, indexer: {} });
      const result = await client.verifyAndCommit({ payment_id: "pay_1", amount: 100 });
      
      expect(result.txId).toBe("TX_ANCHOR");
      expect(result.apc1.app_id).toBeNull();
      expect(algosdk.makePaymentTxnWithSuggestedParamsFromObject).toHaveBeenCalled();
    });

    it("Contract Mode (with appId): executes an AtomicTransactionComposer group with cloned 1000 µALGO params", async () => {
      const rawParams = { minFee: 1000 };
      mockAlgod.getTransactionParams.mockReturnValueOnce({ do: jest.fn().mockResolvedValue(rawParams) });
      const client = new AlgoPayClient({ mnemonic, appId: 999, algod: mockAlgod, indexer: {} });
      const result = await client.verifyAndCommit({ payment_id: "pay_2", amount: 100 });
      
      expect(result.txId).toBe("TX_CONTRACT");
      expect(result.apc1.app_id).toBe(999);
      expect(algosdk.AtomicTransactionComposer).toHaveBeenCalled();

      const atcInstance = algosdk.AtomicTransactionComposer.mock.results[0].value;
      const calls = atcInstance.addMethodCall.mock.calls;
      expect(calls).toHaveLength(4);

      const paramRefs = calls.map(c => c[0].suggestedParams);
      for (const p of paramRefs) {
        expect(p.flatFee).toBe(true);
        expect(p.fee).toBe(1000);
        expect(p).not.toBe(rawParams);
      }
      expect(new Set(paramRefs).size).toBe(4);
      expect(rawParams.fee).toBeUndefined();
      expect(rawParams.flatFee).toBeUndefined();
    });

    it("Oracle admin call uses cloned params with minFee (not 2x)", async () => {
      const rawParams = { minFee: 1000 };
      mockAlgod.getTransactionParams.mockReturnValueOnce({ do: jest.fn().mockResolvedValue(rawParams) });
      const client = new AlgoPayClient({ mnemonic, appId: 999, algod: mockAlgod, indexer: {} });
      await client.addOracle(Buffer.alloc(32).toString("base64"));

      const atcInstance = algosdk.AtomicTransactionComposer.mock.results[0].value;
      expect(atcInstance.addMethodCall).toHaveBeenCalledTimes(1);
      const sentParams = atcInstance.addMethodCall.mock.calls[0][0].suggestedParams;
      expect(sentParams.flatFee).toBe(true);
      expect(sentParams.fee).toBe(1000);
      expect(sentParams).not.toBe(rawParams);
      expect(rawParams.fee).toBeUndefined();
    });
  });

  describe("Smart Contract State Readers", () => {
    it("should fetch total verified from ABI global state", async () => {
      const client = new AlgoPayClient({ mnemonic, appId: 999, algod: mockAlgod, indexer: {} });
      const total = await client.getTotalVerified();
      expect(total).toBe(42);
    });

    it("should fetch total verified and oracle count with algosdk v3 Uint8Array keys", async () => {
      const enc = new TextEncoder();
      const v3Algod = {
        ...mockAlgod,
        getApplicationByID: jest.fn().mockReturnValue({
          do: jest.fn().mockResolvedValue({
            params: {
              globalState: [
                { key: enc.encode("total_verified"), value: { uint: 7n } },
                { key: enc.encode("oracle_count"), value: { uint: 3n } },
              ],
            },
          }),
        }),
      };
      const client = new AlgoPayClient({ mnemonic, appId: 999, algod: v3Algod, indexer: {} });
      expect(await client.getTotalVerified()).toBe(7);
      expect(await client.getOracleCount()).toBe(3);
    });

    it("should simulate an ABI call to check if an oracle is registered", async () => {
      const client = new AlgoPayClient({ mnemonic, appId: 999, algod: mockAlgod, indexer: {} });
      const isReg = await client.isOracleRegistered("MOCK_ADDR");
      expect(isReg).toBe(true);
    });
  });
});