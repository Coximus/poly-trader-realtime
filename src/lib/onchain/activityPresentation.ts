import { OnchainTradeLeg, OnchainWalletTradeEvent } from "@/lib/types";

/** Polymarket conditional amounts are commonly 1e6-based; display is approximate. */
const SHARE_SCALE = 1_000_000n;

export function eventLegs(event: OnchainWalletTradeEvent): OnchainTradeLeg[] {
  if (event.legs && event.legs.length > 0) return event.legs;
  const out: OnchainTradeLeg[] = [];
  const n = Math.min(event.tokenIds.length, event.amounts.length);
  for (let i = 0; i < n; i += 1) {
    const leg: OnchainTradeLeg = {
      tokenId: event.tokenIds[i]!,
      amount: event.amounts[i]!,
    };
    if (i === 0) {
      if (event.polymarketEventSlug) leg.polymarketEventSlug = event.polymarketEventSlug;
      if (event.polymarketMarketTitle) leg.polymarketMarketTitle = event.polymarketMarketTitle;
      if (event.polymarketOutcomeLabel != null) leg.polymarketOutcomeLabel = event.polymarketOutcomeLabel;
    }
    out.push(leg);
  }
  return out;
}

export function marketGroupKey(leg: OnchainTradeLeg): string {
  const slug = leg.polymarketEventSlug?.trim();
  if (slug && slug.length > 1) return `slug:${slug}`;
  const title = leg.polymarketMarketTitle?.trim();
  if (title && title.length > 1) return `title:${title}`;
  return `token:${leg.tokenId}`;
}

export interface LegActivityRow {
  eventId: string;
  timestamp: string;
  traderAddress: string;
  txHash: string;
  transferType: OnchainWalletTradeEvent["transferType"];
  tokenId: string;
  amountRaw: string;
  outcomeLabel: string | null;
  direction: "received" | "sent";
  delta: bigint;
  positionEffect: string;
}

export function legRowForEvent(event: OnchainWalletTradeEvent, leg: OnchainTradeLeg): LegActivityRow {
  const wallet = event.traderAddress.toLowerCase();
  const direction: LegActivityRow["direction"] =
    event.to.toLowerCase() === wallet ? "received" : "sent";

  let amt: bigint;
  try {
    amt = BigInt(leg.amount);
  } catch {
    amt = 0n;
  }
  const delta = direction === "received" ? amt : -amt;

  const outcome = leg.polymarketOutcomeLabel?.trim() || null;
  const positionEffect =
    outcome == null
      ? direction === "received"
        ? "Received conditional shares (outcome label pending)"
        : "Sent conditional shares (outcome label pending)"
      : direction === "received"
        ? `Long ${outcome} — net +shares to wallet`
        : `Sold / reduced long ${outcome} — net −shares from wallet`;

  return {
    eventId: event.id,
    timestamp: event.timestamp,
    traderAddress: event.traderAddress,
    txHash: event.txHash,
    transferType: event.transferType,
    tokenId: leg.tokenId,
    amountRaw: leg.amount,
    outcomeLabel: outcome,
    direction,
    delta,
    positionEffect,
  };
}

export interface MarketActivityGroup {
  key: string;
  eventSlug?: string;
  marketTitle?: string;
  rows: LegActivityRow[];
}

export function buildMarketGroups(events: OnchainWalletTradeEvent[]): MarketActivityGroup[] {
  const map = new Map<string, { slug?: string; title?: string; rows: LegActivityRow[] }>();

  for (const event of events) {
    const legs = eventLegs(event);
    for (const leg of legs) {
      const key = marketGroupKey(leg);
      let group = map.get(key);
      if (!group) {
        group = {
          slug: leg.polymarketEventSlug ?? undefined,
          title: leg.polymarketMarketTitle ?? undefined,
          rows: [],
        };
        map.set(key, group);
      }
      if (leg.polymarketEventSlug) group.slug = leg.polymarketEventSlug;
      if (leg.polymarketMarketTitle) group.title = leg.polymarketMarketTitle;
      group.rows.push(legRowForEvent(event, leg));
    }
  }

  const groups: MarketActivityGroup[] = [...map.entries()].map(([key, v]) => ({
    key,
    eventSlug: v.slug,
    marketTitle: v.title,
    rows: v.rows.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
      return a.eventId.localeCompare(b.eventId);
    }),
  }));

  groups.sort((a, b) => {
    const latest = (rows: LegActivityRow[]) =>
      rows.reduce((m, r) => Math.max(m, Date.parse(r.timestamp)), 0);
    return latest(b.rows) - latest(a.rows);
  });

  return groups;
}

export interface TokenNetBalance {
  tokenId: string;
  outcomeLabel: string | null;
  netShares: bigint;
}

export function netByTokenInMarket(rows: LegActivityRow[]): TokenNetBalance[] {
  const m = new Map<string, TokenNetBalance>();
  for (const row of rows) {
    let entry = m.get(row.tokenId);
    if (!entry) {
      entry = { tokenId: row.tokenId, outcomeLabel: row.outcomeLabel, netShares: 0n };
      m.set(row.tokenId, entry);
    }
    entry.netShares += row.delta;
    if (row.outcomeLabel) entry.outcomeLabel = row.outcomeLabel;
  }
  const list = [...m.values()].filter((x) => x.netShares !== 0n);
  list.sort((a, b) => {
    const la = a.outcomeLabel ?? a.tokenId;
    const lb = b.outcomeLabel ?? b.tokenId;
    return la.localeCompare(lb);
  });
  return list;
}

function formatBigintScaled(n: bigint, scale: bigint): string {
  const sign = n < 0n ? "-" : "";
  const abs = n < 0n ? -n : n;
  const whole = abs / scale;
  const frac = abs % scale;
  if (frac === 0n) return `${sign}${whole.toString()}`;
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole.toString()}.${fracStr}`;
}

/** Format raw uint amount using ~1e6 share scale (heuristic). */
export function formatShareAmount(raw: string): string {
  try {
    return formatBigintScaled(BigInt(raw), SHARE_SCALE);
  } catch {
    return raw;
  }
}

export function formatSignedNet(net: bigint): string {
  return formatBigintScaled(net, SHARE_SCALE);
}

export function describeNetStance(balances: TokenNetBalance[]): string {
  const parts: string[] = [];
  for (const b of balances) {
    const label = b.outcomeLabel ?? `${b.tokenId.slice(0, 8)}…`;
    if (b.netShares > 0n) {
      parts.push(`net long ${label} (~${formatSignedNet(b.netShares)} shares)`);
    } else {
      parts.push(`net short ${label} / net sold (~${formatSignedNet(-b.netShares)} shares)`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "Flat in this window (all legs net to zero)";
}
