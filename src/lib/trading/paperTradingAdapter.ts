import {
  extractPolymarketEventSlug,
  fetchGammaMarketForClobToken,
  outcomeLabelForClobToken,
} from "../polymarket/gammaMarketResolution";
import { inferMarketCategory } from "./marketCategory";
import { PolymarketTradingAdapter } from "./polymarketAdapter";
import { loadPaperState, savePaperState } from "./paperStateStore";
import {
  LifecycleReason,
  OrderRecord,
  PositionRecord,
  PostOrderRequest,
  TradeRecord,
  TradingAccountSnapshot,
  WalletBalance,
} from "./types";

const DEFAULT_BALANCE = 10_000;

export class PaperTradingAdapter implements PolymarketTradingAdapter {
  private availableBalance = DEFAULT_BALANCE;
  private openOrders: OrderRecord[] = [];
  private openPositions = new Map<string, PositionRecord>();
  private trades: TradeRecord[] = [];
  private realizedPnl = 0;
  private sequence = 1;
  private loaded = false;

  async postOrder(input: PostOrderRequest): Promise<OrderRecord> {
    await this.ensureLoaded();
    const now = Date.now();
    const notional = input.price * input.size;
    const feeRate = (input.feeRateBps ?? 0) / 10_000;
    const feePaid = notional * feeRate;

    const order: OrderRecord = {
      id: `paper-order-${this.sequence++}`,
      tokenId: input.tokenId,
      market: input.market,
      eventSlug: input.eventSlug,
      outcomeLabel: input.outcomeLabel,
      sourceTrader: input.sourceTrader,
      marketCategory: input.marketCategory,
      side: input.side,
      price: input.price,
      size: input.size,
      notional,
      feePaid,
      status: "FILLED",
      createdAtMs: now,
    };

    const trade = this.applyFill(order, feePaid, now, input.lifecycleReason ?? "entry", input.ruleId);
    this.openOrders.unshift(order);
    this.trades.unshift(trade);
    await this.persistState();
    return order;
  }

  async cancelOrder(orderId: string): Promise<OrderRecord | null> {
    await this.ensureLoaded();
    const order = this.openOrders.find((entry) => entry.id === orderId);
    if (!order) return null;
    order.status = "CANCELLED";
    await this.persistState();
    return order;
  }

  async getUserOrders(): Promise<OrderRecord[]> {
    await this.ensureLoaded();
    return this.openOrders.slice();
  }

  async getTrades(): Promise<TradeRecord[]> {
    await this.ensureLoaded();
    return this.trades.slice();
  }

  async getOpenPositions(): Promise<PositionRecord[]> {
    await this.ensureLoaded();
    return Array.from(this.openPositions.values());
  }

  async getWalletBalance(): Promise<WalletBalance> {
    await this.ensureLoaded();
    return {
      available: this.availableBalance,
      total: this.availableBalance + this.markToMarketOpenPositions(),
      currency: "USD",
    };
  }

  async getAccountSnapshot(): Promise<TradingAccountSnapshot> {
    return {
      mode: "paper",
      wallet: await this.getWalletBalance(),
      openPositions: await this.getOpenPositions(),
      openOrders: await this.getUserOrders(),
      trades: await this.getTrades(),
      realizedPnl: this.realizedPnl,
    };
  }

  async closePosition(
    tokenId: string,
    reason: LifecycleReason = "manual_close",
    options?: { size?: number; price?: number; feeRateBps?: number },
  ): Promise<TradeRecord[]> {
    await this.ensureLoaded();
    const position = this.openPositions.get(tokenId);
    if (!position) return [];
    const closeSize = Math.min(position.size, options?.size ?? position.size);
    if (closeSize <= 0) return [];
    const closePrice = options?.price ?? position.averagePrice;
    const notional = closePrice * closeSize;
    const feePaid = notional * ((options?.feeRateBps ?? 0) / 10_000);

    const closeOrder: OrderRecord = {
      id: `paper-order-${this.sequence++}`,
      tokenId,
      market: position.market,
      eventSlug: position.eventSlug,
      outcomeLabel: position.outcomeLabel,
      sourceTrader: position.sourceTrader,
      marketCategory: position.marketCategory,
      side: "SELL",
      price: closePrice,
      size: closeSize,
      notional,
      feePaid,
      status: "FILLED",
      createdAtMs: Date.now(),
    };

    const trade = this.applyFill(closeOrder, feePaid, Date.now(), reason);
    this.openOrders.unshift(closeOrder);
    this.trades.unshift(trade);
    await this.persistState();
    return [trade];
  }

  async resetPaperState(input?: { startingBalance?: number }): Promise<void> {
    await this.ensureLoaded();
    this.availableBalance = input?.startingBalance ?? DEFAULT_BALANCE;
    this.openOrders = [];
    this.openPositions.clear();
    this.trades = [];
    this.realizedPnl = 0;
    this.sequence = 1;
    await this.persistState();
  }

  /**
   * Re-fetch Gamma metadata for each distinct position/trade token: event slug, outcome label
   * (Yes/No, etc.), and persist when anything changes.
   */
  async refreshEventSlugsFromGamma(options?: { batchSize?: number; pauseMs?: number }): Promise<{
    examined: number;
    updated: number;
    updatedTrades: number;
  }> {
    await this.ensureLoaded();
    const batchSize = options?.batchSize ?? 8;
    const pauseMs = options?.pauseMs ?? 40;

    const tokenIds = new Set<string>();
    for (const position of this.openPositions.values()) {
      tokenIds.add(position.tokenId);
    }
    for (const trade of this.trades) {
      tokenIds.add(trade.tokenId);
    }
    const list = [...tokenIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const slugByToken = new Map<string, string>();
    const labelByToken = new Map<string, string>();
    const categoryByToken = new Map<string, string>();

    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (tokenId) => {
          try {
            const row = await fetchGammaMarketForClobToken(tokenId);
            if (!row) return;
            const slug = extractPolymarketEventSlug(row);
            if (slug) slugByToken.set(tokenId, slug);
            const label = outcomeLabelForClobToken(row, tokenId);
            if (label) labelByToken.set(tokenId, label);
            const category = inferMarketCategory({
              question:
                typeof row.question === "string"
                  ? row.question
                  : typeof row.title === "string"
                    ? row.title
                    : undefined,
              eventSlug: slug ?? undefined,
            });
            categoryByToken.set(tokenId, category);
          } catch {
            // ignore per-token failures
          }
        }),
      );
      if (i + batchSize < list.length && pauseMs > 0) {
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }

    let updatedPositions = 0;
    for (const position of this.openPositions.values()) {
      const slug = slugByToken.get(position.tokenId);
      if (slug && slug !== position.eventSlug) {
        position.eventSlug = slug;
        updatedPositions += 1;
      }
      const label = labelByToken.get(position.tokenId);
      if (label && label !== position.outcomeLabel) {
        position.outcomeLabel = label;
        updatedPositions += 1;
      }
      const category = categoryByToken.get(position.tokenId);
      if (category && category !== position.marketCategory) {
        position.marketCategory = category;
        updatedPositions += 1;
      }
    }

    let updatedTrades = 0;
    for (const trade of this.trades) {
      const slug = slugByToken.get(trade.tokenId);
      if (slug && slug !== trade.eventSlug) {
        trade.eventSlug = slug;
        updatedTrades += 1;
      }
      const label = labelByToken.get(trade.tokenId);
      if (label && label !== trade.outcomeLabel) {
        trade.outcomeLabel = label;
        updatedTrades += 1;
      }
      const category = categoryByToken.get(trade.tokenId);
      if (category && category !== trade.marketCategory) {
        trade.marketCategory = category;
        updatedTrades += 1;
      }
    }

    const updated = updatedPositions + updatedTrades;
    if (updated > 0) {
      await this.persistState();
    }
    return { examined: list.length, updated, updatedTrades };
  }

  private applyFill(
    order: OrderRecord,
    feePaid: number,
    now: number,
    lifecycleReason: LifecycleReason,
    ruleId?: string,
  ): TradeRecord {
    const existing = this.openPositions.get(order.tokenId);
    let pnlRealized = 0;
    const tradeEventSlug =
      order.side === "BUY" ? order.eventSlug : (order.eventSlug ?? existing?.eventSlug);
    const tradeOutcomeLabel = order.outcomeLabel ?? existing?.outcomeLabel;
    const tradeSourceTrader = order.sourceTrader ?? existing?.sourceTrader;
    const tradeMarketCategory = order.marketCategory ?? existing?.marketCategory;

    if (order.side === "BUY") {
      this.availableBalance -= order.notional + feePaid;

      if (!existing) {
        this.openPositions.set(order.tokenId, {
          tokenId: order.tokenId,
          market: order.market,
          eventSlug: order.eventSlug,
          outcomeLabel: order.outcomeLabel,
          sourceTrader: order.sourceTrader,
          marketCategory: order.marketCategory,
          side: order.side,
          size: order.size,
          averagePrice: order.price,
          openedAtMs: now,
          ruleId,
        });
      } else {
        const totalCost = existing.averagePrice * existing.size + order.notional;
        const totalSize = existing.size + order.size;
        existing.averagePrice = totalCost / totalSize;
        existing.size = totalSize;
        if (order.eventSlug && !existing.eventSlug) {
          existing.eventSlug = order.eventSlug;
        }
        if (order.outcomeLabel && !existing.outcomeLabel) {
          existing.outcomeLabel = order.outcomeLabel;
        }
        if (order.sourceTrader && !existing.sourceTrader) {
          existing.sourceTrader = order.sourceTrader;
        }
        if (order.marketCategory && !existing.marketCategory) {
          existing.marketCategory = order.marketCategory;
        }
        if (ruleId && !existing.ruleId) {
          existing.ruleId = ruleId;
        } else if (ruleId && existing.ruleId && existing.ruleId !== ruleId) {
          existing.ruleId = "multiple_rules";
        }
      }
    } else {
      const sellSize = Math.min(existing?.size ?? 0, order.size);
      if (sellSize > 0 && existing) {
        const costBasis = existing.averagePrice * sellSize;
        const proceeds = order.price * sellSize;
        pnlRealized = proceeds - costBasis - feePaid;
        this.availableBalance += proceeds - feePaid;
        existing.size -= sellSize;
        if (existing.size <= 0) {
          this.openPositions.delete(order.tokenId);
        }
      } else {
        // No position to close; treat as no-op for now.
        pnlRealized = -feePaid;
      }
    }

    this.realizedPnl += pnlRealized;

    return {
      id: `paper-trade-${this.sequence++}`,
      orderId: order.id,
      tokenId: order.tokenId,
      market: order.market,
      eventSlug: tradeEventSlug,
      outcomeLabel: tradeOutcomeLabel,
      sourceTrader: tradeSourceTrader,
      marketCategory: tradeMarketCategory,
      side: order.side,
      price: order.price,
      size: order.size,
      notional: order.notional,
      feePaid,
      pnlRealized,
      lifecycleReason,
      createdAtMs: now,
    };
  }

  private markToMarketOpenPositions(): number {
    return Array.from(this.openPositions.values()).reduce(
      (sum, position) => sum + position.averagePrice * position.size,
      0,
    );
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const state = await loadPaperState();
    if (state) {
      this.availableBalance = state.availableBalance;
      this.openOrders = state.openOrders;
      this.openPositions = new Map(state.openPositions.map((position) => [position.tokenId, position]));
      this.trades = state.trades;
      this.realizedPnl = state.realizedPnl;
      this.sequence = state.sequence;
    }
    this.loaded = true;
  }

  private async persistState(): Promise<void> {
    await savePaperState({
      availableBalance: this.availableBalance,
      openOrders: this.openOrders,
      openPositions: Array.from(this.openPositions.values()),
      trades: this.trades,
      realizedPnl: this.realizedPnl,
      sequence: this.sequence,
    });
  }
}
