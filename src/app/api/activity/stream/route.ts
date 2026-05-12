import { getRecentActivity, startLiveFeed } from "@/lib/activity/liveFeed";
import { NextRequest } from "next/server";

startLiveFeed();

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  const tradersParam = request.nextUrl.searchParams.get("traders");
  const traders = tradersParam ? tradersParam.split(",").filter(Boolean) : undefined;

  const stream = new ReadableStream({
    start(controller) {
      const send = () => {
        const payload = JSON.stringify({
          events: getRecentActivity(30, traders),
          sentAt: new Date().toISOString(),
        });
        controller.enqueue(`data: ${payload}\n\n`);
      };

      send();
      const interval = setInterval(send, 2500);

      request.signal.addEventListener("abort", () => {
        clearInterval(interval);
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
