import type { Metadata } from "next";
import { prisma } from "@/lib/prisma";
import { UnsubscribeButton } from "./unsubscribe-button";
import "@/app/dashboard/venue/smart-sleeve/workspace.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Unsubscribe · Adgyn", robots: { index: false, follow: false } };

// A page with a button rather than unsubscribing on load, so link scanners that
// open every URL in an email don't opt people out by accident.
export default async function UnsubscribePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const prospect = /^[0-9a-f-]{36}$/i.test(token) ? await prisma.prospect.findUnique({ where: { unsubscribeToken: token }, select: { unsubscribedAt: true, venue: { select: { name: true } } } }) : null;
  return <div className="ss"><main className="ss-public"><div className="ss-card ss-card-pad ss-unsubscribe">
    {!prospect ? <><h1>This link isn’t active</h1><p>It may have expired. Reply to the email you received and ask to be removed.</p></>
      : prospect.unsubscribedAt ? <><h1>You’re unsubscribed</h1><p>{prospect.venue.name} won’t email you about its Community Board again.</p></>
      : <><h1>Stop emails from {prospect.venue.name}?</h1><p>You won’t get any more emails from {prospect.venue.name} about featuring your business.</p><UnsubscribeButton token={token} cafeName={prospect.venue.name} /></>}
  </div><p className="ss-join-footer">Powered by <strong>adgyn</strong></p></main></div>;
}
