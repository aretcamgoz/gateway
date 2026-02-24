import { FireblocksWeb3Provider, ChainId } from '@fireblocks/fireblocks-web3-provider';
import { providers, Signer } from 'ethers';
import fse from 'fs-extra';

import { ConfigManagerV2 } from './config-manager-v2';
import { logger } from './logger';

// RPC methods that must be routed to the Fireblocks EIP-1193 provider for signing
const FIREBLOCKS_METHODS = new Set([
  'eth_sendTransaction',
  'eth_accounts',
  'eth_requestAccounts',
  'personal_sign',
  'eth_sign',
  'eth_signTypedData',
  'eth_signTypedData_v1',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
]);

/**
 * Hybrid provider that routes signing-related RPC methods to the Fireblocks
 * EIP-1193 provider and everything else through a standard JSON-RPC connection.
 *
 * Problem: FireblocksWeb3Provider extends web3's HttpProvider. Any unhandled
 * RPC method (eth_blockNumber, eth_getTransactionCount, eth_gasPrice, etc.)
 * falls through to HttpProvider which uses cross-fetch — an HTTP stack that
 * can fail with "Invalid JSON RPC response: {}" on certain RPC endpoints.
 *
 * Solution: Only route signing methods through Fireblocks. All read/query
 * methods go through ethers.js StaticJsonRpcProvider which uses its own
 * reliable HTTP stack.
 */
class FireblocksHybridProvider extends providers.StaticJsonRpcProvider {
  private eip1193Provider: FireblocksWeb3Provider;

  constructor(rpcUrl: string, chainId: number, eip1193Provider: FireblocksWeb3Provider) {
    super(rpcUrl, chainId);
    this.eip1193Provider = eip1193Provider;
  }

  async send(method: string, params: Array<any>): Promise<any> {
    if (FIREBLOCKS_METHODS.has(method)) {
      logger.info(`Fireblocks hybrid provider routing ${method} to Fireblocks EIP-1193`);
      return this.eip1193Provider.request({ method, params });
    }
    return super.send(method, params);
  }
}

const MAX_VAULT_ACCOUNT_ID = 2147483647; // 2^31 - 1

export interface FireblocksConfig {
  apiKey: string;
  privateKeyPath: string;
  apiBaseUrl: string;
  pollingInterval: number;
  transactionTimeoutMs: number;
}

// Module-level PEM key cache shared across EVM and Solana services
let cachedPemKey: string | null = null;

/**
 * Load Fireblocks configuration from ConfigManagerV2.
 * Shared between EVM (FireblocksService) and Solana (SolanaFireblocks).
 */
export function loadFireblocksConfig(): FireblocksConfig {
  const configManager = ConfigManagerV2.getInstance();
  return {
    apiKey: configManager.get('fireblocks.apiKey') || '',
    privateKeyPath: configManager.get('fireblocks.privateKeyPath') || './conf/fireblocks/fireblocks-secret.pem',
    apiBaseUrl: configManager.get('fireblocks.apiBaseUrl') || 'https://api.fireblocks.io',
    pollingInterval: configManager.get('fireblocks.pollingInterval') || 1000,
    transactionTimeoutMs: configManager.get('fireblocks.transactionTimeoutMs') || 120000,
  };
}

/**
 * Check if Fireblocks is properly configured with API key and PEM file.
 */
export function isFireblocksConfigured(config?: FireblocksConfig): boolean {
  const cfg = config || loadFireblocksConfig();
  if (!cfg.apiKey || cfg.apiKey.trim() === '') {
    return false;
  }
  try {
    return fse.pathExistsSync(cfg.privateKeyPath);
  } catch {
    return false;
  }
}

/**
 * Load and cache the PEM private key from disk.
 * Includes file permission check for security.
 */
export async function loadFireblocksPemKey(config: FireblocksConfig): Promise<string> {
  if (cachedPemKey) {
    return cachedPemKey;
  }

  if (!(await fse.pathExists(config.privateKeyPath))) {
    throw new Error(`Fireblocks private key file not found: ${config.privateKeyPath}`);
  }

  const stat = await fse.stat(config.privateKeyPath);
  const mode = stat.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    logger.warn(
      `Fireblocks PEM file ${config.privateKeyPath} has overly permissive permissions (${mode.toString(8)}). ` +
        `Recommended: chmod 600`,
    );
  }

  cachedPemKey = await fse.readFile(config.privateKeyPath, 'utf8');
  logger.info('Fireblocks API private key loaded successfully');
  return cachedPemKey;
}

/**
 * Validate a Fireblocks vault account ID.
 */
export function validateVaultAccountId(vaultAccountId: number): void {
  if (!Number.isInteger(vaultAccountId) || vaultAccountId < 0 || vaultAccountId > MAX_VAULT_ACCOUNT_ID) {
    throw new Error(`Invalid vault account ID: must be an integer between 0 and ${MAX_VAULT_ACCOUNT_ID}`);
  }
}

/**
 * Reset the PEM key cache (useful for testing or config reload).
 */
export function resetPemKeyCache(): void {
  cachedPemKey = null;
}

interface CachedProvider {
  eip1193Provider: FireblocksWeb3Provider;
  hybridProvider: FireblocksHybridProvider;
}

/**
 * Singleton service for Fireblocks Web3 Provider integration (EVM chains).
 * Creates EIP-1193 compatible providers that sign transactions
 * via the Fireblocks API (no local private keys needed).
 */
export class FireblocksService {
  private static instance: FireblocksService;
  private config: FireblocksConfig;
  private providerCache: Map<string, CachedProvider> = new Map();

  private constructor(config: FireblocksConfig) {
    this.config = config;
  }

  public static getInstance(): FireblocksService {
    if (!FireblocksService.instance) {
      FireblocksService.instance = new FireblocksService(loadFireblocksConfig());
    }
    return FireblocksService.instance;
  }

  /**
   * Check if Fireblocks is properly configured with API key and PEM file.
   */
  public isConfigured(): boolean {
    return isFireblocksConfigured(this.config);
  }

  // Keep static method for backward compatibility
  public static validateVaultAccountId(vaultAccountId: number): void {
    validateVaultAccountId(vaultAccountId);
  }

  /**
   * Get or create a cached Fireblocks Web3 Provider for the given chain + vault account.
   */
  private async getOrCreateProvider(vaultAccountId: number, chainId: number, rpcUrl?: string): Promise<CachedProvider> {
    const cacheKey = `${chainId}-${vaultAccountId}`;
    const cached = this.providerCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const apiSecret = await loadFireblocksPemKey(this.config);

    const providerConfig: Record<string, unknown> = {
      apiKey: this.config.apiKey,
      privateKey: apiSecret,
      chainId: chainId as ChainId,
      vaultAccountIds: [vaultAccountId],
      apiBaseUrl: this.config.apiBaseUrl,
      logTransactionStatusChanges: true,
      pollingInterval: this.config.pollingInterval,
    };

    if (rpcUrl) {
      providerConfig.rpcUrl = rpcUrl;
      logger.info(`Fireblocks provider using RPC URL for chainId=${chainId}`);
    }

    const eip1193Provider = new FireblocksWeb3Provider(providerConfig as any);

    // Wait for the provider to fully initialize (populate accounts, asset IDs, whitelisted addresses)
    // Without this, eth_sendTransaction can fail with empty responses
    // Note: initialized() is private in TypeScript types but exists at runtime
    await (eip1193Provider as any).initialized();
    logger.info(`Fireblocks EIP-1193 provider initialized for chainId=${chainId}, vaultAccountId=${vaultAccountId}`);

    // Use hybrid provider: signing goes through Fireblocks, reads go through standard RPC.
    // This avoids the broken web3 HttpProvider (cross-fetch) that causes
    // "Invalid JSON RPC response: {}" for non-signing RPC calls.
    if (!rpcUrl) {
      throw new Error('rpcUrl is required for Fireblocks hybrid provider');
    }
    const hybridProvider = new FireblocksHybridProvider(rpcUrl, chainId, eip1193Provider);

    const entry: CachedProvider = { eip1193Provider, hybridProvider };
    this.providerCache.set(cacheKey, entry);

    logger.info(`Fireblocks hybrid provider created for chainId=${chainId}, vaultAccountId=${vaultAccountId}`);
    return entry;
  }

  /**
   * Get an ethers.js Signer for the given vault account and chain.
   * rpcUrl is required — the hybrid provider needs it for non-signing RPC calls.
   */
  public async getSigner(vaultAccountId: number, chainId: number, rpcUrl: string): Promise<Signer> {
    validateVaultAccountId(vaultAccountId);
    const { hybridProvider } = await this.getOrCreateProvider(vaultAccountId, chainId, rpcUrl);
    return hybridProvider.getSigner();
  }

  /**
   * Get the address for a vault account on a specific chain.
   */
  public async getAddress(vaultAccountId: number, chainId: number, rpcUrl: string): Promise<string> {
    const signer = await this.getSigner(vaultAccountId, chainId, rpcUrl);
    return signer.getAddress();
  }

  /**
   * Clear all cached providers (useful for cleanup or config changes).
   */
  public clearCache(): void {
    this.providerCache.clear();
    resetPemKeyCache();
    logger.info('Fireblocks provider cache cleared');
  }

  /**
   * Reset the singleton instance (useful for testing or config reload).
   */
  public static resetInstance(): void {
    if (FireblocksService.instance) {
      FireblocksService.instance.clearCache();
    }
    FireblocksService.instance = undefined as any;
  }
}
