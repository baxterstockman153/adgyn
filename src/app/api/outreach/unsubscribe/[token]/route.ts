import { unsubscribeProspect } from "@/lib/outreach-server";

// RFC 8058 one-click unsubscribe: mail apps POST here from their own
// "Unsubscribe" button (List-Unsubscribe-Post header on outreach emails).
export async function POST(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const cafe = await unsubscribeProspect(token);
  return new Response(cafe ? "Unsubscribed" : "Not found", { status: cafe ? 200 : 404 });
}
