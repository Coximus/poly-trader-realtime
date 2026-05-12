import {
  buildOpenPositionQuoteRows,
  primeQuotesForAssetsIfStale,
  startLiveFeed,
  subscribeQuoteBookUpdates,
  syncOpenPositionQuoteSubscriptions,
} from "@/lib/activity/liveFeed";
import { PaperTradingAdapter } from "@/lib/trading/paperTradingAdapter";
import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import type { NextRequest } from "next/server";

startLiveFeed();

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  if (getTradingMode() !== "paper") {
    return new Response(JSON.stringify({ ok: false, error: "Position quotes stream is only available in paper mode." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const adapter = getTradingAdapter();
  if (!(adapter instanceof PaperTradingAdapter)) {
    return new Response(JSON.stringify({ ok: false, error: "Paper trading adapter is not active." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const raw = request.nextUrl.searchParams.get("tokens") ?? "";
  const tokenIds = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  if (tokenIds.length === 0) {
    return new Response(JSON.stringify({ ok: false, error: "Missing tokens query (comma-separated token ids)." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const watched = new Set(tokenIds);
  const encoder = new TextEncoder();
  let closed = false;
  let streamShutdown: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let pingInterval: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;

      const shutdown = () => {
        if (closed) return;
        closed = true;
        if (pingInterval !== undefined) {
          clearInterval(pingInterval);
          pingInterval = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        streamShutdown = null;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      streamShutdown = shutdown;
      request.signal.addEventListener("abort", shutdown, { once: true });

      const enqueueJson = (payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          closed = true;
        }
      };

      void (async () => {
        try {
          syncOpenPositionQuoteSubscriptions(tokenIds);
          await primeQuotesForAssetsIfStale(tokenIds, { staleMs: 2000, maxRest: 24 });

          const pushSnapshot = async (reason: string) => {
            if (closed) return;
            const positions = await adapter.getOpenPositions();
            const relevant = positions.filter((p) => watched.has(p.tokenId));
            const rows = buildOpenPositionQuoteRows(relevant);
            enqueueJson({ type: "quotes", reason, positions: rows, t: Date.now() });
          };

          await pushSnapshot("connected");

          let chain = Promise.resolve();
          const queueSnapshot = (reason: string) => {
            chain = chain
              .then(() => pushSnapshot(reason))
              .catch(() => {
                if (!closed) enqueueJson({ type: "error", message: "snapshot_failed" });
              });
          };

          unsubscribe = subscribeQuoteBookUpdates((changedIds) => {
            if (closed) return;
            if (!changedIds.some((id) => watched.has(id))) return;
            queueSnapshot("book");
          });

          pingInterval = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
            } catch {
              closed = true;
            }
          }, 25_000);
        } catch {
          shutdown();
        }
      })();
    },
    cancel() {
      streamShutdown?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
