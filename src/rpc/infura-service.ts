import { providers } from 'ethers';

import { logger } from '../services/logger';

import { createRateLimitAwareEthereumProvider } from './rpc-connection-interceptor';
import { RPCProvider, RPCProviderConfig, NetworkInfo, TransactionMonitorResult } from './rpc-provider-base';

/**
 * Infura Service - Optimized RPC provider for Ethereum/EVM networks
 *
 * Features:
 * - Support for 30+ Ethereum networks and testnets
 * - HTTP provider for all RPC calls
 * - WebSocket provider for real-time transaction monitoring (on-demand)
 * - Automatic network endpoint mapping
 * - Health check capabilities
 * - Fallback to HTTP polling when WebSocket unavailable
 */
export class InfuraService extends RPCProvider {
  private provider!: providers.JsonRpcProvider;
  private wsProvider: providers.WebSocketProvider | null = null;
  private activeMonitors = new Set<string>();
  private idleTimeout: NodeJS.Timeout | null = null;
  private readonly idleTimeoutMs = 30000; // 30s idle timeout before WS disconnect
  private connecting: Promise<void> | null = null;

  constructor(config: RPCProviderConfig, networkInfo: NetworkInfo) {
    super(config, networkInfo);

    if (networkInfo.chain !== 'ethereum') {
      throw new Error('InfuraService only supports Ethereum networks');
    }

    this.initializeHttpProvider();
  }

  /**
   * Get the Infura HTTP RPC URL for the current network
   */
  public getHttpUrl(): string {
    const network = this.getInfuraNetworkName();
    return `https://${network}.infura.io/v3/${this.config.apiKey}`;
  }

  /**
   * Get the Infura WebSocket URL for the current network
   * Returns null if API key is invalid
   */
  public getWebSocketUrl(): string | null {
    if (!this.isApiKeyValid()) return null;
    const network = this.getInfuraNetworkName();
    return `wss://${network}.infura.io/ws/v3/${this.config.apiKey}`;
  }

  /**
   * Initialize HTTP provider
   */
  private initializeHttpProvider(): void {
    const httpUrl = this.getHttpUrl();

    // Initialize HTTP provider with rate limit detection
    this.provider = createRateLimitAwareEthereumProvider(
      new providers.JsonRpcProvider(httpUrl, {
        name: this.getInfuraNetworkName(),
        chainId: this.networkInfo.chainId,
      }),
      httpUrl,
    );
  }

  /**
   * Initialize the service
   */
  public async initialize(): Promise<void> {
    logger.info(`Infura service initialized for ${this.getInfuraNetworkName()} (WebSocket connects on-demand)`);
  }

  /**
   * Check if WebSocket-based transaction monitoring is supported
   */
  public override supportsTransactionMonitoring(): boolean {
    return this.isApiKeyValid();
  }

  /**
   * Check if WebSocket is currently connected
   */
  public override isWebSocketConnected(): boolean {
    return this.wsProvider !== null;
  }

  /**
   * Monitor a transaction for confirmation via WebSocket.
   * Uses ethers.js WebSocketProvider.waitForTransaction() which internally
   * subscribes to new blocks and checks eth_getTransactionReceipt each block.
   */
  public override async monitorTransaction(
    txHash: string,
    timeoutMs: number = 30000,
  ): Promise<TransactionMonitorResult> {
    const connected = await this.ensureWebSocketConnected();
    if (!connected) {
      throw new Error('WebSocket not available');
    }

    this.cancelIdleTimeout();
    this.activeMonitors.add(txHash);

    try {
      // waitForTransaction handles eth_subscribe("newHeads") + eth_getTransactionReceipt internally
      const receipt = await Promise.race([
        this.wsProvider!.waitForTransaction(txHash, 1),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);

      if (!receipt) {
        return { confirmed: false };
      }

      return {
        confirmed: receipt.status === 1,
        txData: receipt,
      };
    } finally {
      this.activeMonitors.delete(txHash);
      this.scheduleIdleDisconnect();
    }
  }

  /**
   * Ensure WebSocket is connected (on-demand, with connection guard)
   */
  private async ensureWebSocketConnected(): Promise<boolean> {
    if (!this.isApiKeyValid()) {
      return false;
    }

    if (this.isWebSocketConnected()) {
      return true;
    }

    // Guard against concurrent connection attempts
    if (this.connecting) {
      try {
        await this.connecting;
        return this.isWebSocketConnected();
      } catch {
        return false;
      }
    }

    this.connecting = this.connectWebSocket();
    try {
      await this.connecting;
      return true;
    } catch (error: any) {
      logger.warn(`Failed to connect Infura WebSocket: ${error.message}`);
      return false;
    } finally {
      this.connecting = null;
    }
  }

  /**
   * Establish WebSocket connection via ethers.js WebSocketProvider
   */
  private async connectWebSocket(): Promise<void> {
    const wsUrl = this.getWebSocketUrl();
    if (!wsUrl) {
      throw new Error('WebSocket URL not available');
    }

    const networkName = this.getInfuraNetworkName();
    logger.info(`Connecting to Infura WebSocket for ${networkName}`);

    this.wsProvider = new providers.WebSocketProvider(wsUrl, {
      name: networkName,
      chainId: this.networkInfo.chainId,
    });

    // Wait for the provider to be ready
    await this.wsProvider.ready;

    // Attach close/error handlers via internal _websocket (ethers v5 pattern)
    const ws = (this.wsProvider as any)._websocket;
    if (ws) {
      ws.on('close', () => {
        logger.info(`Infura WebSocket closed for ${networkName}`);
        this.wsProvider = null;
      });
      ws.on('error', (err: Error) => {
        logger.error(`Infura WebSocket error: ${err.message}`);
      });
    }

    logger.info(`Infura WebSocket connected for ${networkName}`);
  }

  /**
   * Schedule WebSocket disconnect after idle timeout
   */
  private scheduleIdleDisconnect(): void {
    if (this.activeMonitors.size > 0) return;

    this.cancelIdleTimeout();
    this.idleTimeout = setTimeout(() => {
      if (this.activeMonitors.size === 0 && this.wsProvider) {
        logger.info('Closing idle Infura WebSocket');
        this.wsProvider.destroy();
        this.wsProvider = null;
      }
    }, this.idleTimeoutMs);
  }

  private cancelIdleTimeout(): void {
    if (this.idleTimeout) {
      clearTimeout(this.idleTimeout);
      this.idleTimeout = null;
    }
  }

  /**
   * Map chainId to Infura network name
   */
  private static readonly NETWORK_MAP: Record<number, string> = {
    // Mainnets
    1: 'mainnet',
    10: 'optimism-mainnet',
    56: 'bsc-mainnet',
    137: 'polygon-mainnet',
    324: 'zksync-mainnet',
    534352: 'scroll-mainnet',
    5000: 'mantle-mainnet',
    8453: 'base-mainnet',
    42161: 'arbitrum-mainnet',
    42220: 'celo-mainnet',
    43114: 'avalanche-mainnet',
    59144: 'linea-mainnet',
    81457: 'blast-mainnet',
    204: 'opbnb-mainnet',
    11297108109: 'palm-mainnet',
    // Testnets
    11155111: 'sepolia',
    421614: 'arbitrum-sepolia',
    43113: 'avalanche-fuji',
    84532: 'base-sepolia',
    168587773: 'blast-sepolia',
    97: 'bsc-testnet',
    44787: 'celo-alfajores',
    59141: 'linea-sepolia',
    5003: 'mantle-sepolia',
    5611: 'opbnb-testnet',
    11155420: 'optimism-sepolia',
    11297108099: 'palm-testnet',
    80002: 'polygon-amoy',
    534351: 'scroll-sepolia',
    300: 'zksync-sepolia',
  };

  /**
   * Get the Infura network name for the current chainId
   */
  private getInfuraNetworkName(): string {
    const network = InfuraService.NETWORK_MAP[this.networkInfo.chainId];
    if (!network) {
      throw new Error(`Infura network not supported for chainID: ${this.networkInfo.chainId}`);
    }
    return network;
  }

  /**
   * Get the HTTP provider
   */
  public getProvider(): providers.JsonRpcProvider {
    return this.provider;
  }

  /**
   * Health check - verify RPC connection
   */
  public override async healthCheck(): Promise<boolean> {
    try {
      await this.provider.getBlockNumber();
      logger.debug(`Infura health check passed for ${this.getInfuraNetworkName()}`);
      return true;
    } catch (error: any) {
      logger.error(`Infura health check failed for ${this.getInfuraNetworkName()}: ${error.message}`);
      return false;
    }
  }

  /**
   * Disconnect and clean up all resources
   */
  public disconnect(): void {
    this.cancelIdleTimeout();

    if (this.wsProvider) {
      this.wsProvider.destroy();
      this.wsProvider = null;
      logger.info('Infura WebSocket disconnected');
    }

    if (this.provider && 'destroy' in this.provider) {
      (this.provider as any).destroy();
    }
  }
}
