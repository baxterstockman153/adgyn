import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { outreachSendEnabled } from "@/lib/features";
import { outreachSenderAddress } from "@/lib/outreach";
import { mailingAddress } from "@/lib/outreach-server";
import { campaignStatus, parseExperience } from "@/lib/smart-sleeves";
import { loadWorkspace } from "@/lib/smart-sleeves-server";
import { FindSponsors, type ProspectView } from "./find-sponsors";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://app.adgyn.com";

export default async function SponsorsPage() {
  const { venue, isOwner, hasOutreach } = await loadWorkspace();
  if (!hasOutreach) redirect("/dashboard/venue/smart-sleeve");
  const [prospects, campaigns] = await Promise.all([
    prisma.prospect.findMany({
      where: { venueId: venue.id },
      orderBy: [{ statusUpdatedAt: "desc" }, { createdAt: "desc" }],
      include: {
        replies: { orderBy: { receivedAt: "asc" }, select: { id: true, fromEmail: true, text: true, receivedAt: true } },
        emails: { orderBy: { sentAt: "asc" }, select: { id: true, body: true, sentAt: true } },
        sponsor: { select: { status: true, offer: true, experienceId: true } },
      },
    }),
    prisma.smartExperience.findMany({ where: { venueId: venue.id, archivedAt: null }, orderBy: { createdAt: "desc" }, include: { _count: { select: { sponsors: { where: { status: "approved" } } } } } }),
  ]);
  const boards = campaigns.flatMap(campaign => {
    const experience = parseExperience(campaign.config, campaign.id);
    if (experience?.kind !== "board") return [];
    const status = campaignStatus(campaign, experience);
    return [{ id: campaign.id, name: experience.name, live: status === "active", sponsors: campaign._count.sponsors, suggestedPrice: experience.suggestedPrice, joinUrl: `${APP_URL}/join/${campaign.inviteToken}` }];
  }).sort((a, b) => Number(b.live) - Number(a.live) || b.sponsors - a.sponsors); // default: the live board businesses already use
  const view: ProspectView[] = prospects.map(prospect => ({
    id: prospect.id, businessName: prospect.businessName, contactName: prospect.contactName, contactTitle: prospect.contactTitle,
    email: prospect.email, phone: prospect.phone, website: prospect.website, address: prospect.address, city: prospect.city,
    notes: prospect.notes ?? "", pitch: prospect.outreachMessage, status: prospect.status, unsubscribed: !!prospect.unsubscribedAt,
    sponsor: prospect.sponsor ? { campaignId: prospect.sponsor.experienceId, state: prospect.sponsor.status === "approved" ? "live" : prospect.sponsor.status === "declined" ? "declined" : prospect.sponsor.offer ? "review" : "invited" } : null,
    messages: [
      ...prospect.emails.map(email => ({ id: email.id, from: "you" as const, body: email.body, at: email.sentAt.toISOString() })),
      ...prospect.replies.map(reply => ({ id: reply.id, from: reply.fromEmail, body: reply.text ?? "", at: reply.receivedAt.toISOString() })),
    ].sort((a, b) => a.at.localeCompare(b.at)),
  }));
  return <FindSponsors cafeName={venue.name} canEdit={isOwner} prospects={view} boards={boards} sendEnabled={outreachSendEnabled(venue.id)} sender={outreachSenderAddress(venue)} hasAddress={!!mailingAddress(venue)} />;
}
