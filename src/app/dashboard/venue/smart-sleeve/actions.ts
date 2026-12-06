"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { createClient } from "@/lib/supabase/server";
import { sendTextEmail } from "@/lib/email";
import { cents, isExpired, normalizeUrl, parseExperience, PLACEMENTS, SLEEVE_DESIGNS, SLEEVE_SIZES, sleeveQuote, validEmail, validUrl, validateExperience, type Placement } from "@/lib/smart-sleeves";
import { shipToText, workspaceOwner } from "@/lib/smart-sleeves-server";
import { outreachEnabled, outreachSendEnabled } from "@/lib/features";
import { deliverOutreachEmail, type SentMessage } from "@/lib/outreach-server";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const BASE = "/dashboard/venue/smart-sleeve";
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://app.adgyn.com";
// Who hears about new sleeve orders (they invoice the café by hand in V1).
const ORDER_NOTIFY = (process.env.SLEEVE_ORDER_NOTIFY_EMAILS || "mark.huber153@gmail.com").split(",").map(email => email.trim()).filter(Boolean);

async function run<T extends object>(label: string, work: (venueId: string) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await work(await workspaceOwner());
  } catch (error) {
    console.error(`Smart Sleeves: ${label} failed`, error);
    return { ok: false, error: error instanceof Error && error.message.startsWith("Only") ? error.message : `We couldn’t ${label}. Please try again.` };
  }
}

function refresh(campaignId?: string) {
  revalidatePath(BASE, "layout");
  if (campaignId) revalidatePath(`/q/${campaignId}`);
}

async function ownedCampaign(venueId: string, id: string) {
  return prisma.smartExperience.findFirst({ where: { id, venueId }, select: { id: true, config: true, launchedAt: true } });
}

type QrInput = { name: string; placement: string; label: string };
function cleanQr(input: QrInput): QrInput | string {
  const name = String(input.name ?? "").trim();
  const label = String(input.label ?? "").trim();
  if (!name || name.length > 80) return "Give this QR code a name.";
  if (!Object.hasOwn(PLACEMENTS, input.placement)) return "Choose where it will be placed.";
  if (label.length > 60) return "Keep the printed label under 60 characters.";
  return { name, placement: input.placement as Placement, label };
}

type OrderInput = { quantity: number; size: string; design: string; instructions: string };
function cleanOrder(input: OrderInput): OrderInput | string {
  if (!SLEEVE_DESIGNS.some(design => design.id === input.design)) return "Choose a sleeve design.";
  if (!SLEEVE_SIZES.some(size => size.id === input.size)) return "Choose a sleeve size.";
  const instructions = String(input.instructions ?? "").trim();
  if (instructions.length > 1000) return "Please shorten the design notes.";
  return { quantity: sleeveQuote(Number(input.quantity)).quantity, size: input.size, design: input.design, instructions };
}

async function createOrder(venueId: string, campaignId: string, order: OrderInput): Promise<string | null> {
  const venue = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } });
  const shipTo = shipToText(venue);
  if (!shipTo) return "Add your café’s address in Settings → Business details so we know where to ship.";
  const quote = sleeveQuote(order.quantity);
  const created = await prisma.sleeveOrder.create({ data: { venueId, experienceId: campaignId, quantity: quote.quantity, size: order.size, design: order.design, instructions: order.instructions, subtotalCents: quote.subtotal, shippingCents: quote.shipping, taxCents: quote.tax, totalCents: quote.total, shipTo } });
  const result = await sendTextEmail({
    to: ORDER_NOTIFY,
    subject: `New sleeve order — ${venue.name} (${quote.quantity.toLocaleString()} × ${order.size})`,
    text: [`${venue.name} placed a sleeve order. Invoice them and update the status in ${APP_URL}/admin/sleeve-orders.`, "",
      `Order: ${created.id}`, `Design: ${order.design}`, `Size: ${order.size}`, `Quantity: ${quote.quantity.toLocaleString()}`,
      `Total: ${cents(quote.total)} (sleeves ${cents(quote.subtotal)}, shipping ${cents(quote.shipping)}, tax ${cents(quote.tax)})`,
      `Design notes: ${order.instructions || "—"}`, "", "Ship to:", shipTo].join("\n"),
  });
  if (!result.sent) console.error("Sleeve order email not sent", result.error);
  return null;
}

export async function createCampaign(input: { experience: unknown; qr: QrInput; order: OrderInput | null }): Promise<Result<{ id: string }>> {
  return run<{ id: string }>("create your campaign", async venueId => {
    const experience = parseExperience(input.experience);
    if (!experience) return { ok: false, error: "This campaign couldn’t be read. Please check its details." };
    const invalid = validateExperience(experience);
    if (invalid) return { ok: false, error: invalid };
    const qr = cleanQr(input.qr);
    if (typeof qr === "string") return { ok: false, error: qr };
    const order = input.order ? cleanOrder(input.order) : null;
    if (typeof order === "string") return { ok: false, error: order };
    if (order) {
      const venue = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } });
      if (!shipToText(venue)) return { ok: false, error: "Add your café’s address in Settings → Business details so we know where to ship." };
    }
    const campaign = await prisma.smartExperience.create({ data: { venueId, config: experience as unknown as Prisma.InputJsonValue, published: true, launchedAt: new Date() } });
    await prisma.smartQrCode.create({ data: { experienceId: campaign.id, ...qr } });
    if (order) await createOrder(venueId, campaign.id, order);
    refresh();
    return { ok: true, id: campaign.id };
  });
}

export async function saveCampaignContent(id: string, input: unknown): Promise<Result> {
  return run("save your changes", async venueId => {
    const campaign = await ownedCampaign(venueId, id);
    if (!campaign) return { ok: false, error: "Campaign not found." };
    const experience = parseExperience(input, id);
    if (!experience) return { ok: false, error: "These changes couldn’t be read." };
    const invalid = validateExperience(experience);
    if (invalid) return { ok: false, error: invalid };
    await prisma.smartExperience.update({ where: { id }, data: { config: experience as unknown as Prisma.InputJsonValue } });
    refresh(id);
    return { ok: true };
  });
}

export async function setCampaignState(id: string, action: "launch" | "pause" | "archive"): Promise<Result> {
  return run("update this campaign", async venueId => {
    const campaign = await ownedCampaign(venueId, id);
    if (!campaign) return { ok: false, error: "Campaign not found." };
    const data = action === "launch" ? { published: true, archivedAt: null, launchedAt: campaign.launchedAt ?? new Date() }
      : action === "pause" ? { published: false }
      : { published: false, archivedAt: new Date() };
    await prisma.smartExperience.update({ where: { id }, data });
    refresh(id);
    return { ok: true };
  });
}

export async function createQrCode(campaignId: string, input: QrInput): Promise<Result<{ id: string }>> {
  return run<{ id: string }>("create this QR code", async venueId => {
    if (!(await ownedCampaign(venueId, campaignId))) return { ok: false, error: "Campaign not found." };
    const qr = cleanQr(input);
    if (typeof qr === "string") return { ok: false, error: qr };
    const code = await prisma.smartQrCode.create({ data: { experienceId: campaignId, ...qr } });
    refresh();
    return { ok: true, id: code.id };
  });
}

export async function updateQrCode(id: string, input: QrInput): Promise<Result> {
  return run("update this QR code", async venueId => {
    const qr = cleanQr(input);
    if (typeof qr === "string") return { ok: false, error: qr };
    const result = await prisma.smartQrCode.updateMany({ where: { id, experience: { venueId } }, data: qr });
    if (!result.count) return { ok: false, error: "QR code not found." };
    refresh();
    return { ok: true };
  });
}

export async function archiveQrCode(id: string): Promise<Result> {
  return run("remove this QR code", async venueId => {
    const code = await prisma.smartQrCode.findFirst({ where: { id, experience: { venueId } }, select: { experienceId: true } });
    if (!code) return { ok: false, error: "QR code not found." };
    const remaining = await prisma.smartQrCode.count({ where: { experienceId: code.experienceId, archivedAt: null } });
    if (remaining <= 1) return { ok: false, error: "A campaign needs at least one QR code." };
    await prisma.smartQrCode.update({ where: { id }, data: { archivedAt: new Date() } });
    refresh();
    return { ok: true };
  });
}

async function emailSponsorInvite(sponsor: { token: string; email: string; businessName: string; priceCents: number }, cafeName: string, replyTo: string | undefined) {
  const price = sponsor.priceCents ? `The placement is ${cents(sponsor.priceCents)} for this campaign.` : "There’s no cost to be featured.";
  return sendTextEmail({
    to: sponsor.email, replyTo,
    subject: `${cafeName} would like to feature ${sponsor.businessName}`,
    text: [`Hi ${sponsor.businessName},`, "",
      `${cafeName} would like to feature your business on their Community Board — the page their customers see when they scan the QR code on their cups and signs.`, "",
      `${price} It takes about a minute to add your logo and an offer for their customers:`, `${APP_URL}/join/${sponsor.token}`, "",
      `Questions? Just reply to this email.`, "", `— ${cafeName}, via Adgyn`].join("\n"),
  });
}

async function ownerEmail(): Promise<string | undefined> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user?.email ?? undefined;
}

type InviteInput = { businessName: string; email: string; price: number };

// Creates a business's personal invite on a Community Board and emails it.
async function inviteBusiness(venueId: string, campaignId: string, input: InviteInput): Promise<Result<{ sponsorId: string; emailed: boolean; link: string }>> {
  const campaign = await prisma.smartExperience.findFirst({ where: { id: campaignId, venueId, archivedAt: null }, include: { venue: { select: { name: true } } } });
  if (!campaign || parseExperience(campaign.config, campaign.id)?.kind !== "board") return { ok: false, error: "Campaign not found." };
  const businessName = String(input.businessName ?? "").trim();
  const email = String(input.email ?? "").trim().toLowerCase();
  const price = Number(input.price);
  if (!businessName || businessName.length > 100) return { ok: false, error: "Business name is required." };
  if (!validEmail(email)) return { ok: false, error: "Enter a valid email." };
  if (!Number.isFinite(price) || price < 0 || price > 100000) return { ok: false, error: "Enter a valid amount." };
  const existing = await prisma.smartSponsor.findFirst({ where: { experienceId: campaignId, email }, select: { businessName: true } });
  if (existing) return { ok: false, error: `${existing.businessName} already uses that email on this campaign. Use the actions on their row instead.` };
  const sponsor = await prisma.smartSponsor.create({ data: { venueId, experienceId: campaignId, businessName, email, priceCents: Math.round(price * 100), status: "invited" } });
  const sent = await emailSponsorInvite(sponsor, campaign.venue.name, await ownerEmail());
  if (!sent.sent) console.error("Sponsor invite email not sent", sent.error);
  return { ok: true, sponsorId: sponsor.id, emailed: sent.sent, link: `${APP_URL}/join/${sponsor.token}` };
}

export async function addSponsor(campaignId: string, input: InviteInput): Promise<Result<{ emailed: boolean; link: string }>> {
  return run<{ emailed: boolean; link: string }>("add this business", async venueId => {
    const result = await inviteBusiness(venueId, campaignId, input);
    if (!result.ok) return result;
    refresh();
    return { ok: true, emailed: result.emailed, link: result.link };
  });
}

export async function resendSponsorInvite(id: string): Promise<Result> {
  return run("resend the invite", async venueId => {
    const sponsor = await prisma.smartSponsor.findFirst({ where: { id, venueId }, include: { venue: { select: { name: true } } } });
    if (!sponsor) return { ok: false, error: "Business not found." };
    const sent = await emailSponsorInvite(sponsor, sponsor.venue.name, await ownerEmail());
    return sent.sent ? { ok: true } : { ok: false, error: "The email didn’t send. Copy the invite link and share it directly." };
  });
}

export async function updateSponsor(id: string, patch: { status?: "approved" | "declined"; paid?: boolean; price?: number }): Promise<Result> {
  return run("update this business", async venueId => {
    const sponsor = await prisma.smartSponsor.findFirst({ where: { id, venueId } });
    if (!sponsor) return { ok: false, error: "Business not found." };
    const data: Prisma.SmartSponsorUpdateInput = {};
    if (patch.status === "approved" || patch.status === "declined") {
      if (patch.status === "approved" && !sponsor.offer) return { ok: false, error: "This business hasn’t finished its profile yet." };
      data.status = patch.status;
    }
    if (typeof patch.paid === "boolean") data.paidAt = patch.paid ? new Date() : null;
    if (patch.price !== undefined) {
      if (!Number.isFinite(patch.price) || patch.price < 0 || patch.price > 100000) return { ok: false, error: "Enter a valid amount." };
      data.priceCents = Math.round(patch.price * 100);
    }
    await prisma.smartSponsor.update({ where: { id }, data });
    // A business from Find sponsors that goes live is a won prospect.
    if (data.status === "approved") await prisma.prospect.updateMany({ where: { sponsorId: id, venueId }, data: { status: "won", statusUpdatedAt: new Date() } });
    refresh(sponsor.experienceId);
    return { ok: true };
  });
}

export async function removeSponsor(id: string): Promise<Result> {
  return run("remove this business", async venueId => {
    const result = await prisma.smartSponsor.deleteMany({ where: { id, venueId } });
    if (!result.count) return { ok: false, error: "Business not found." };
    refresh();
    return { ok: true };
  });
}

export async function placeSleeveOrder(campaignId: string, input: OrderInput): Promise<Result> {
  return run("place your order", async venueId => {
    if (!(await ownedCampaign(venueId, campaignId))) return { ok: false, error: "Campaign not found." };
    const order = cleanOrder(input);
    if (typeof order === "string") return { ok: false, error: order };
    const problem = await createOrder(venueId, campaignId, order);
    if (problem) return { ok: false, error: problem };
    refresh();
    return { ok: true };
  });
}

export async function confirmRedemption(id: string): Promise<Result> {
  return run("confirm the redemption", async venueId => {
    const claim = await prisma.smartClaim.findFirst({ where: { id, experience: { venueId } } });
    if (!claim) return { ok: false, error: "Claim not found for this café." };
    if (claim.expiresOn && isExpired(claim.expiresOn)) return { ok: false, error: "This offer has expired and cannot be redeemed." };
    await prisma.smartClaim.updateMany({ where: { id, redeemedAt: null }, data: { redeemedAt: new Date() } });
    refresh();
    return { ok: true };
  });
}

export async function saveProfile(input: { name: string }): Promise<Result> {
  return run("save your profile", async () => {
    const name = String(input.name ?? "").trim();
    if (!name || name.length > 120) return { ok: false, error: "Your name is required." };
    const email = await ownerEmail();
    if (!email) return { ok: false, error: "Please sign in again." };
    await prisma.user.update({ where: { email }, data: { name } });
    refresh();
    return { ok: true };
  });
}

type AddressInput = { street: string; suite: string; city: string; state: string; zip: string };

function cleanAddress(input: AddressInput): AddressInput | string {
  const value = Object.fromEntries((["street", "suite", "city", "state", "zip"] as const).map(key => [key, String(input[key] ?? "").trim()])) as AddressInput;
  if (!value.street || value.street.length > 200) return "Street address is required.";
  if (value.suite.length > 60) return "Please shorten the suite or unit.";
  if (!value.city || value.city.length > 100) return "City is required.";
  if (!/^[A-Za-z]{2}$/.test(value.state)) return "Use a 2-letter state code.";
  if (!/^\d{5}(-\d{4})?$/.test(value.zip)) return "Enter a valid ZIP code.";
  return { ...value, state: value.state.toUpperCase() };
}

function addressData(value: AddressInput) {
  return {
    street: value.street, suite: value.suite || null, city: value.city, state: value.state, zip: value.zip,
    address: `${[value.street, value.suite].filter(Boolean).join(", ")}, ${value.city}, ${value.state} ${value.zip}`,
  };
}

export async function saveBusiness(input: { name: string; websiteUrl: string } & AddressInput): Promise<Result> {
  return run("save your business details", async venueId => {
    const name = String(input.name ?? "").trim();
    const websiteUrl = normalizeUrl(String(input.websiteUrl ?? ""));
    if (!name || name.length > 100) return { ok: false, error: "Business name is required." };
    if (websiteUrl && !validUrl(websiteUrl)) return { ok: false, error: "Enter a website address, like yourcafe.com." };
    const address = cleanAddress(input);
    if (typeof address === "string") return { ok: false, error: address };
    await prisma.venue.update({ where: { id: venueId }, data: { name, websiteUrl: websiteUrl || null, ...addressData(address) } });
    refresh();
    return { ok: true };
  });
}

/** Just the shipping address, from the sleeve order step. */
export async function saveShippingAddress(input: AddressInput): Promise<Result> {
  return run("save your address", async venueId => {
    const address = cleanAddress(input);
    if (typeof address === "string") return { ok: false, error: address };
    await prisma.venue.update({ where: { id: venueId }, data: addressData(address) });
    refresh();
    return { ok: true };
  });
}

const STORAGE_PREFIX = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/logos/`;

export async function saveBranding(input: { logoUrl: string | null; iconUrl: string | null }): Promise<Result> {
  return run("save your branding", async venueId => {
    const ok = (url: string | null) => url === null || url.startsWith(STORAGE_PREFIX);
    if (!ok(input.logoUrl) || !ok(input.iconUrl)) return { ok: false, error: "Upload images with the button above." };
    await prisma.venue.update({ where: { id: venueId }, data: { logoUrl: input.logoUrl, iconUrl: input.iconUrl } });
    refresh();
    return { ok: true };
  });
}

// ── Find sponsors (outreach) ──

const PROSPECT_STATUSES = ["new", "contacted", "interested", "won", "lost"] as const;
type ProspectStatus = (typeof PROSPECT_STATUSES)[number];

async function outreachRun<T extends object>(label: string, work: (venueId: string) => Promise<Result<T>>): Promise<Result<T>> {
  return run<T>(label, async venueId => outreachEnabled(venueId) ? work(venueId) : { ok: false, error: "Find sponsors isn’t turned on for your café yet." });
}

function refreshSponsors() { revalidatePath(`${BASE}/sponsors`); }

export async function setProspectStatus(id: string, status: string): Promise<Result> {
  return outreachRun("update this business", async venueId => {
    if (!PROSPECT_STATUSES.includes(status as ProspectStatus)) return { ok: false, error: "Unknown status." };
    const result = await prisma.prospect.updateMany({ where: { id, venueId }, data: { status: status as ProspectStatus, statusUpdatedAt: new Date() } });
    if (!result.count) return { ok: false, error: "Business not found." };
    refreshSponsors();
    return { ok: true };
  });
}

export async function saveProspectNotes(id: string, notes: string): Promise<Result> {
  return outreachRun("save your notes", async venueId => {
    const trimmed = String(notes ?? "").trim();
    if (trimmed.length > 2000) return { ok: false, error: "Please shorten your notes." };
    const result = await prisma.prospect.updateMany({ where: { id, venueId }, data: { notes: trimmed || null } });
    if (!result.count) return { ok: false, error: "Business not found." };
    refreshSponsors();
    return { ok: true };
  });
}

export async function emailProspect(id: string, message: string, boardId: string | null): Promise<Result<{ remaining: number; movedToContacted: boolean; message: SentMessage }>> {
  return outreachRun("send this email", async venueId => {
    if (!outreachSendEnabled(venueId)) return { ok: false, error: "Sending from Adgyn isn’t turned on for your café yet. Copy the message and send it from your own email." };
    const result = await deliverOutreachEmail(venueId, id, String(message ?? ""), boardId || null);
    if (result.ok) refreshSponsors();
    return result;
  });
}

/** Invites a prospect onto a Community Board as a sponsor and links the two. */
export async function inviteProspect(id: string, campaignId: string, price: number): Promise<Result<{ emailed: boolean; link: string }>> {
  return outreachRun<{ emailed: boolean; link: string }>("invite this business", async venueId => {
    const prospect = await prisma.prospect.findFirst({ where: { id, venueId } });
    if (!prospect) return { ok: false, error: "Business not found." };
    if (prospect.sponsorId) return { ok: false, error: `${prospect.businessName} is already on a Community Board.` };
    if (prospect.unsubscribedAt) return { ok: false, error: `${prospect.businessName} unsubscribed, so you can’t email them from here.` };
    if (!prospect.email) return { ok: false, error: "Add an email for this business first." };
    const result = await inviteBusiness(venueId, campaignId, { businessName: prospect.businessName, email: prospect.email, price });
    if (!result.ok) return result;
    const advance = prospect.status === "new" || prospect.status === "contacted";
    await prisma.prospect.update({ where: { id }, data: { sponsorId: result.sponsorId, ...(advance ? { status: "interested" as const, statusUpdatedAt: new Date() } : {}) } });
    refresh(campaignId);
    return { ok: true, emailed: result.emailed, link: result.link };
  });
}

/** "Did they even open it" signal for the pilot. Best-effort. */
export async function markSponsorsOpened(): Promise<void> {
  try {
    const venueId = await workspaceOwner();
    if (outreachEnabled(venueId)) await prisma.venue.update({ where: { id: venueId }, data: { lastOutreachOpenAt: new Date() } });
  } catch { /* not an owner, or the write failed: nothing to show */ }
}
