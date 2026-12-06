import "server-only";

import { prisma } from "@/lib/prisma";
import { sendOutreachEmail } from "@/lib/email";
import { OUTREACH_DAILY_SEND_LIMIT } from "@/lib/features";
import { outreachReplyAddress, outreachSenderFrom } from "@/lib/outreach";
import { parseExperience } from "@/lib/smart-sleeves";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://app.adgyn.com";

type MailingVenue = { name: string; street: string | null; suite: string | null; city: string | null; state: string | null; zip: string | null; address: string | null };

/** The café's postal address on one line. Commercial email must carry one (CAN-SPAM), so sending needs it. */
export function mailingAddress(venue: MailingVenue): string {
  if (venue.street && venue.city && venue.state && venue.zip) return `${[venue.street, venue.suite].filter(Boolean).join(", ")}, ${venue.city}, ${venue.state} ${venue.zip}`;
  return venue.address?.trim() ?? "";
}

export const unsubscribeUrl = (token: string) => `${APP_URL}/unsubscribe/${token}`;

/** Where a prospect signs up for the café's Community Board; `p` ties the sign-up back to the prospect. */
export const boardJoinUrl = (inviteToken: string, prospectId: string) => `${APP_URL}/join/${inviteToken}?p=${prospectId}`;

/** The text every outreach email ends with: the café's address and how to opt out. */
export function outreachFooter(venue: MailingVenue, token: string): string {
  return ["", "--", `${venue.name} · ${mailingAddress(venue)}`, `Don’t want emails from ${venue.name}? Unsubscribe: ${unsubscribeUrl(token)}`].join("\n");
}

/** RFC 8058 one-click unsubscribe, so mail apps can show their own "Unsubscribe" button. */
export function unsubscribeHeaders(token: string): Record<string, string> {
  return { "List-Unsubscribe": `<${APP_URL}/api/outreach/unsubscribe/${token}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

/** Opts a prospect out. Returns the café name for the confirmation, or null for an unknown token. */
export async function unsubscribeProspect(token: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(token)) return null;
  const prospect = await prisma.prospect.findUnique({ where: { unsubscribeToken: token }, select: { id: true, unsubscribedAt: true, venue: { select: { name: true } } } });
  if (!prospect) return null;
  if (!prospect.unsubscribedAt) await prisma.prospect.update({ where: { id: prospect.id }, data: { unsubscribedAt: new Date() } });
  return prospect.venue.name;
}

/**
 * A business signed up on a Community Board: attach it to the café's matching
 * prospect (the `p` from the outreach link, else the same email) and move the
 * prospect to "interested". Best-effort; never blocks the sign-up.
 */
export async function linkSponsorToProspect(sponsor: { id: string; venueId: string; email: string }, prospectRef: string | null | undefined) {
  try {
    const already = await prisma.prospect.findUnique({ where: { sponsorId: sponsor.id }, select: { id: true } });
    if (already) return;
    const byRef = prospectRef && /^[0-9a-f-]{36}$/i.test(prospectRef)
      ? await prisma.prospect.findFirst({ where: { id: prospectRef, venueId: sponsor.venueId, sponsorId: null }, select: { id: true, status: true } })
      : null;
    const prospect = byRef ?? await prisma.prospect.findFirst({ where: { venueId: sponsor.venueId, sponsorId: null, email: { equals: sponsor.email, mode: "insensitive" } }, select: { id: true, status: true } });
    if (!prospect) return;
    const advance = prospect.status === "new" || prospect.status === "contacted";
    await prisma.prospect.update({ where: { id: prospect.id }, data: { sponsorId: sponsor.id, ...(advance ? { status: "interested", statusUpdatedAt: new Date() } : {}) } });
  } catch (error) {
    console.error("Linking sponsor to prospect failed", error);
  }
}

export type SentMessage = { id: string; body: string; sentAt: string };
export type DeliverResult =
  | { ok: true; remaining: number; movedToContacted: boolean; message: SentMessage }
  | { ok: false; error: string };

/**
 * Sends one outreach email for a café: From its @adgyn.com sender, replies
 * routed back into the app, the café's address and an unsubscribe link at the
 * bottom, and (with `boardId`) the Community Board sign-up link. Enforces the
 * opt-out and the per-café daily cap; logs the send and moves a new prospect
 * to "contacted". Callers check auth and the outreach flags first.
 */
export async function deliverOutreachEmail(venueId: string, prospectId: string, message: string, boardId: string | null): Promise<DeliverResult> {
  const body = message.trim();
  if (!body) return { ok: false, error: "Message can’t be empty." };
  if (body.length > 5000) return { ok: false, error: "Please shorten your message." };
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, outreachFromName: true, outreachFromEmail: true, outreachReplyTo: true, street: true, suite: true, city: true, state: true, zip: true, address: true } });
  if (!venue) return { ok: false, error: "Café not found." };
  if (!mailingAddress(venue)) return { ok: false, error: "Add your café’s address in Settings → Business details first. Every outreach email has to include it." };
  const prospect = await prisma.prospect.findFirst({ where: { id: prospectId, venueId }, select: { id: true, businessName: true, email: true, status: true, unsubscribeToken: true, unsubscribedAt: true } });
  if (!prospect) return { ok: false, error: "Business not found." };
  if (!prospect.email) return { ok: false, error: "This business has no email address." };
  if (prospect.unsubscribedAt) return { ok: false, error: `${prospect.businessName} unsubscribed, so you can’t email them from here.` };

  let joinLink = "";
  if (boardId) {
    const board = await prisma.smartExperience.findFirst({ where: { id: boardId, venueId, archivedAt: null }, select: { id: true, config: true, inviteToken: true } });
    if (!board || parseExperience(board.config, board.id)?.kind !== "board") return { ok: false, error: "Choose one of your Community Board campaigns." };
    joinLink = boardJoinUrl(board.inviteToken, prospect.id);
  }

  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const sentToday = await prisma.outreachEmail.count({ where: { venueId, sentAt: { gte: since } } });
  if (sentToday >= OUTREACH_DAILY_SEND_LIMIT) return { ok: false, error: `Daily limit reached. You can send ${OUTREACH_DAILY_SEND_LIMIT} emails a day, so try again tomorrow.` };

  const from = outreachSenderFrom(venue);
  const replyTo = venue.outreachReplyTo?.trim() || outreachReplyAddress(venue);
  const priorSends = await prisma.outreachEmail.count({ where: { prospectId: prospect.id } });
  const baseSubject = `Would ${prospect.businessName} like to be on our coffee sleeves?`;
  const subject = priorSends > 0 ? `Re: ${baseSubject}` : baseSubject;
  const text = [body, joinLink ? `\nAdd ${prospect.businessName} to our Community Board (takes about a minute):\n${joinLink}` : "", outreachFooter(venue, prospect.unsubscribeToken)].filter(Boolean).join("\n");

  const sent = await sendOutreachEmail({ to: prospect.email, from, replyTo, subject, text, headers: unsubscribeHeaders(prospect.unsubscribeToken) });
  if (!sent.sent) return { ok: false, error: sent.error ? `Couldn’t send: ${sent.error}` : "Couldn’t send the email. Please try again." };

  const created = await prisma.outreachEmail.create({ data: { venueId, prospectId: prospect.id, toEmail: prospect.email, fromEmail: from, replyTo, subject, body: text }, select: { id: true, body: true, sentAt: true } });
  const movedToContacted = prospect.status === "new";
  if (movedToContacted) await prisma.prospect.update({ where: { id: prospect.id }, data: { status: "contacted", statusUpdatedAt: new Date() } });
  return { ok: true, remaining: OUTREACH_DAILY_SEND_LIMIT - sentToday - 1, movedToContacted, message: { id: created.id, body: created.body, sentAt: created.sentAt.toISOString() } };
}
