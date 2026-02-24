/**
 * Simple TTL-based in-memory cache for pool prices.
 * Used by the batch pool prices endpoint to avoid hammering RPC providers.
 * Freshness is determined by PoolPrice.timestamp vs requested maxAge.
 */

export interface PoolPrice {
  address: string;
  connector: string;
  network: string;
  type: 'amm' | 'clmm';
  baseSymbol: string;
  quoteSymbol: string;
  price: number;
  priceChange24h?: string;
  baseTokenAmount: number;
  quoteTokenAmount: number;
  timestamp: number;
}

export class PriceCache {
  private static instance: PriceCache;
  private cache: Map<string, PoolPrice> = new Map();
  private defaultTtlMs: number;

  private constructor(defaultTtlMs: number = 5000) {
    this.defaultTtlMs = defaultTtlMs;
  }

  public static getInstance(defaultTtlMs?: number): PriceCache {
    if (!PriceCache.instance) {
      PriceCache.instance = new PriceCache(defaultTtlMs);
    }
    return PriceCache.instance;
  }

  private makeKey(connector: string, poolAddress: string): string {
    return `${connector}:${poolAddress.toLowerCase()}`;
  }

  public get(connector: string, poolAddress: string, maxAgeMs?: number): PoolPrice | null {
    const key = this.makeKey(connector, poolAddress);
    const entry = this.cache.get(key);

    if (!entry) {
      return null;
    }

    const ttl = maxAgeMs ?? this.defaultTtlMs;

    if (Date.now() - entry.timestamp > ttl) {
      this.cache.delete(key);
      return null;
    }

    return entry;
  }

  public set(connector: string, poolAddress: string, price: PoolPrice): void {
    const key = this.makeKey(connector, poolAddress);
    this.cache.set(key, price);
  }

  public clear(): void {
    this.cache.clear();
  }

  public size(): number {
    return this.cache.size;
  }

  /** Remove expired entries using default TTL */
  public prune(): number {
    const now = Date.now();
    let removed = 0;

    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp > this.defaultTtlMs) {
        this.cache.delete(key);
        removed++;
      }
    }

    return removed;
  }
}
