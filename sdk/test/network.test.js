/**
 * SDK Unit Tests — Network Configurations
 */
const { NETWORKS, createClients, createCustomClients } = require("../src");

describe("SDK - Networks", () => {
  it("should default testnet and mainnet endpoints to *.4160.nodely.dev", () => {
    expect(NETWORKS.testnet.algodServer).toBe("https://testnet-api.4160.nodely.dev");
    expect(NETWORKS.testnet.indexerServer).toBe("https://testnet-idx.4160.nodely.dev");
    expect(NETWORKS.mainnet.algodServer).toBe("https://mainnet-api.4160.nodely.dev");
    expect(NETWORKS.mainnet.indexerServer).toBe("https://mainnet-idx.4160.nodely.dev");
  });

  it("should create predefined clients for testnet", () => {
    const clients = createClients("testnet");
    expect(clients.algod).toBeDefined();
    expect(clients.indexer).toBeDefined();
    expect(clients.config.explorerBase).toContain("testnet");
  });

  it("should throw error on unknown networks", () => {
    expect(() => createClients("polygon")).toThrow(/Unknown network/);
  });

  it("should successfully parse URLs for custom client generation", () => {
    const custom = createCustomClients({
      algodUrl: "https://custom-node.com:4430",
      indexerUrl: "http://custom-idx.com",
      algodToken: "token_123",
      explorerBase: "https://myexplorer.com"
    });

    expect(custom.algod).toBeDefined();
    expect(custom.indexer).toBeDefined();
    expect(custom.config.explorerBase).toBe("https://myexplorer.com");
  });
});