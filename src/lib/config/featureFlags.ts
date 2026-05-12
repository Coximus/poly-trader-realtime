export function isCopyTradingEnabled(): boolean {
  const value = process.env.COPY_TRADING_ENABLED;
  if (value === undefined) return true;
  return value === "true";
}

export function polygonWsRpcUrl(): string | null {
  const value = process.env.POLYGON_WS_RPC_URL?.trim();
  if (!value) return "wss://polygon-bor-rpc.publicnode.com";
  // WebSockets must use ws: / wss:. Dashboards often show https:// for HTTP RPC; map for subscriptions.
  if (value.startsWith("https://")) return `wss://${value.slice("https://".length)}`;
  if (value.startsWith("http://")) return `ws://${value.slice("http://".length)}`;
  return value;
}

/** HTTP RPC for the same provider as {@link polygonWsRpcUrl} (used for `eth_getBlockByNumber`). */
export function polygonHttpRpcUrl(): string | null {
  const ws = polygonWsRpcUrl();
  if (!ws) return null;
  if (ws.startsWith("wss://")) return `https://${ws.slice(6)}`;
  if (ws.startsWith("ws://")) return `http://${ws.slice(5)}`;
  return ws;
}

const DEFAULT_POLYGON_CTF_ERC1155 = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";

/**
 * `eth_subscribe` logs filter: scope to Polymarket’s outcome-token contract by default.
 * Set `POLYGON_ERC1155_LOG_ADDRESS=any` to omit `address` (broader filter).
 */
export function polygonErc1155LogAddressFilter(): string | undefined {
  const v = process.env.POLYGON_ERC1155_LOG_ADDRESS?.trim();
  if (!v) return DEFAULT_POLYGON_CTF_ERC1155;
  const normalized = v.toLowerCase();
  if (normalized === "any" || normalized === "*" || normalized === "all") return undefined;
  if (normalized.startsWith("0x") && normalized.length === 42) return normalized;
  if (/^[a-f0-9]{40}$/.test(normalized)) return `0x${normalized}`;
  return DEFAULT_POLYGON_CTF_ERC1155;
}
