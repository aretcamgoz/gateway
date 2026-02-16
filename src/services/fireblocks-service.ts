import { FireblocksWeb3Provider, ChainId } from '@fireblocks/fireblocks-web3-provider';
import { providers, Signer } from 'ethers';
import fse from 'fs-extra';

import { ConfigManagerV2 } from './config-manager-v2';
import { logger } from './logger';

const MAX_VAULT_ACCOUNT_ID = 2147483647; // 2^31 - 1

export interface FireblocksConfig {
  apiKey: string;
  privateKeyPath: string;
  apiBaseUrl: string;
  pollingInterval: number;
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
  web3Provider: providers.Web3Provider;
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

    const web3Provider = new providers.Web3Provider(eip1193Provider);

    const entry: CachedProvider = { eip1193Provider, web3Provider };
    this.providerCache.set(cacheKey, entry);

    logger.info(`Fireblocks Web3 Provider created for chainId=${chainId}, vaultAccountId=${vaultAccountId}`);
    return entry;
  }

  /**
   * Get an ethers.js Signer for the given vault account and chain.
   */
  public async getSigner(vaultAccountId: number, chainId: number, rpcUrl?: string): Promise<Signer> {
    validateVaultAccountId(vaultAccountId);
    const { web3Provider } = await this.getOrCreateProvider(vaultAccountId, chainId, rpcUrl);
    return web3Provider.getSigner();
  }

  /**
   * Get the address for a vault account on a specific chain.
   */
  public async getAddress(vaultAccountId: number, chainId: number, rpcUrl?: string): Promise<string> {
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
