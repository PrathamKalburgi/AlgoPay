import { useMemo } from "react";
import {
  NetworkId,
  WalletId,
  WalletManager,
  WalletProvider,
} from "@txnlab/use-wallet-react";

const RAW_NETWORK = String(import.meta.env.VITE_ALGO_NETWORK || "testnet").toLowerCase();

const DEFAULT_NETWORK_ID =
  RAW_NETWORK === "mainnet"
    ? NetworkId.MAINNET
    : RAW_NETWORK === "localnet"
      ? "localnet"
      : NetworkId.TESTNET;

const WALLET_CONFIGS =
  DEFAULT_NETWORK_ID === "localnet"
    ? [
        {
          id: WalletId.KMD,
          options: {
            baseServer: "http://localhost",
            port: "4002",
            token: "a".repeat(64),
            wallet: "unencrypted-default-wallet",
          },
        },
        WalletId.PERA,
        WalletId.DEFLY,
        WalletId.LUTE,
      ]
    : [WalletId.PERA, WalletId.DEFLY, WalletId.LUTE];

const MANAGER_NETWORKS =
  DEFAULT_NETWORK_ID === "localnet"
    ? {
        localnet: {
          algod: {
            baseServer: "http://localhost",
            port: "4001",
            token: "a".repeat(64),
          },
        },
      }
    : undefined;

const walletManager = new WalletManager({
  wallets: WALLET_CONFIGS,
  defaultNetwork: DEFAULT_NETWORK_ID,
  ...(MANAGER_NETWORKS ? { networks: MANAGER_NETWORKS } : {}),
});

export function AlgoWalletProvider({ children }) {
  const manager = useMemo(() => walletManager, []);
  return <WalletProvider manager={manager}>{children}</WalletProvider>;
}
