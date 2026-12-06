"use server";

import { createClient } from "@/lib/supabase/server";
import { prisma } from "@/lib/prisma";
import { outreachEnabled, outreachSendEnabled } from "@/lib/features";
import { deliverOutreachEmail, type DeliverResult } from "@/lib/outreach-server";
import { revalidatePath } from "next/cache";

// Errors thrown from a Server Action are redacted to a generic "React error
// #441" in production, so friendly messages are *returned*, not thrown.
export type ActionResult = { ok: true } | { ok: false; error: string };

const STATUSES = ["new", "contacted", "interested", "won", "lost"] as const;
type Status = (typeof STATUSES)[number];

// Resolve the caller's venue, gated by the outreach feature flag. Returns the
// venue id (and the caller's email, used as a reply-to fallback) only when the
// user is a logged-in venue owner with outreach enabled.
async function requireOutreachVenue(): Promise<
  { ok: true; venueId: string; userEmail: string } | { ok: false; error: string }
> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Please log in again." };

  const dbUser = await prisma.user.findUnique({
    where: { email: user.email! },
    include: { memberships: { where: { orgType: "venue" } } },
  });
  const venueId = dbUser?.memberships[0]?.orgId;
  if (!venueId) return { ok: false, error: "No venue found for your account." };
  if (!outreachEnabled(venueId)) {
    return { ok: false, error: "Outreach isn't enabled for your venue." };
  }
  return { ok: true, venueId, userEmail: user.email! };
}


export async function updateProspectStatus(
  prospectId: string,
  status: string
): Promise<ActionResult> {
  const auth = await requireOutreachVenue();
  if (!auth.ok) return auth;

  if (!STATUSES.includes(status as Status)) {
    return { ok: false, error: "Unknown status." };
  }

  // Scope the update to the caller's own venue so a prospect id from another
  // venue can't be touched.
  const res = await prisma.prospect.updateMany({
    where: { id: prospectId, venueId: auth.venueId },
    data: { status: status as Status, statusUpdatedAt: new Date() },
  });
  if (res.count === 0) return { ok: false, error: "Prospect not found." };

  revalidatePath("/dashboard/venue/outreach");
  return { ok: true };
}

export async function saveProspectNote(
  prospectId: string,
  notes: string
): Promise<ActionResult> {
  const auth = await requireOutreachVenue();
  if (!auth.ok) return auth;

  const trimmed = notes.trim();
  const res = await prisma.prospect.updateMany({
    where: { id: prospectId, venueId: auth.venueId },
    data: { notes: trimmed || null },
  });
  if (res.count === 0) return { ok: false, error: "Prospect not found." };

  revalidatePath("/dashboard/venue/outreach");
  return { ok: true };
}

// Fallback pitch when no custom outreachMessage is stored — kept in sync with
// the client preview in outreach-board.tsx.
function defaultMessage(
  venueName: string,
  p: { businessName: string; contactName: string | null }
): string {
  const first = p.contactName?.trim().split(/\s+/)[0];
  const greeting = first ? `Hi ${first},` : "Hi there,";
  const who = p.businessName;
  return `${greeting}

I'm reaching out from ${venueName} — a local coffee spot right around the corner from ${who}. We feature a handful of nearby businesses on our coffee sleeves, and I think ${who} would be a great fit to get in front of our regulars.

Would you be open to a quick chat about featuring your business on our next run?

Thanks,
${venueName}`;
}

export type SendResult = DeliverResult;

// Send an outreach email on the host's behalf. `customBody` lets the host send a
// free-text follow-up/reply; otherwise the suggested pitch is used. The shared
// sender adds the address + unsubscribe footer and enforces the daily cap.
export async function sendProspectEmail(
  prospectId: string,
  customBody?: string
): Promise<SendResult> {
  const auth = await requireOutreachVenue();
  if (!auth.ok) return auth;
  if (!outreachSendEnabled(auth.venueId)) {
    return { ok: false, error: "Email sending isn't enabled for your venue." };
  }
  let body = customBody?.trim() ?? "";
  if (!body) {
    const [venue, prospect] = await Promise.all([
      prisma.venue.findUnique({ where: { id: auth.venueId }, select: { name: true } }),
      prisma.prospect.findFirst({
        where: { id: prospectId, venueId: auth.venueId },
        select: { businessName: true, contactName: true, outreachMessage: true },
      }),
    ]);
    if (!venue || !prospect) return { ok: false, error: "Prospect not found." };
    body = prospect.outreachMessage?.trim() || defaultMessage(venue.name, prospect);
  }
  const res = await deliverOutreachEmail(auth.venueId, prospectId, body, null);
  if (res.ok) revalidatePath("/dashboard/venue/outreach");
  return res;
}

// Stamp "the host opened their outreach list" so we can tell looked-but-did-
// nothing apart from never-looked. Best-effort: failures never surface.
export async function markOutreachOpened(): Promise<void> {
  const auth = await requireOutreachVenue();
  if (!auth.ok) return;
  try {
    await prisma.venue.update({
      where: { id: auth.venueId },
      data: { lastOutreachOpenAt: new Date() },
    });
  } catch (e) {
    console.error("markOutreachOpened failed:", e);
  }
}
