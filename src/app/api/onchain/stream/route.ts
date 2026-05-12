import {
  getRecentWalletActivity,
  getTrackedWallets,
  getWalletMonitorHealth,
  startWalletActivityMonitor,
  subscribeWalletActivity,
} from "@/lib/onchain/walletActivityMonitor";
import { NextRequest } from "next/server";

startWalletActivityMonitor();

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  const tradersParam = request.nextUrl.searchParams.get("traders");
  const traders = tradersParam ? tradersParam.split(",").filter(Boolean) : undefined;

  const stream = new ReadableStream({
    start(controller) {
      const send = () => {
        const payload = JSON.stringify({
          events: getRecentWalletActivity(50, traders),
          trackedWallets: getTrackedWallets(),
          health: getWalletMonitorHealth(),
          sentAt: new Date().toISOString(),
        });
        controller.enqueue(`data: ${payload}\n\n`);
      };

      send();
      const interval = setInterval(send, 3000);
      const unsubscribe = subscribeWalletActivity(send);

      request.signal.addEventListener("abort", () => {
        clearInterval(interval);
        unsubscribe();
        controller.close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
