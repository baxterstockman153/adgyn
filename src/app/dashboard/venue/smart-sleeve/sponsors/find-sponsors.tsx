"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { initials } from "@/lib/smart-sleeves";
import { stripQuotedReply } from "@/lib/outreach";
import { emailProspect, inviteProspect, markSponsorsOpened, saveProspectNotes, setProspectStatus } from "../actions";
import { Badge, Button, copyText, Field, Icon, Modal, Notice, Toast } from "../ui";

const BASE = "/dashboard/venue/smart-sleeve";

type Status = "new" | "contacted" | "interested" | "won" | "lost";
type Board = { id: string; name: string; live: boolean; sponsors: number; suggestedPrice: number; joinUrl: string };
type Message = { id: string; from: string; body: string; at: string };
export type ProspectView = {
  id: string; businessName: string; contactName: string | null; contactTitle: string | null;
  email: string | null; phone: string | null; website: string | null; address: string | null; city: string | null;
  notes: string; pitch: string | null; status: Status; unsubscribed: boolean;
  sponsor: { campaignId: string; state: "invited" | "review" | "live" | "declined" } | null;
  messages: Message[];
};

const STATUSES: { value: Status; label: string; tone: "neutral" | "green" | "amber" }[] = [
  { value: "new", label: "Not contacted", tone: "neutral" },
  { value: "contacted", label: "Contacted", tone: "neutral" },
  { value: "interested", label: "Interested", tone: "amber" },
  { value: "won", label: "On your board", tone: "green" },
  { value: "lost", label: "Not interested", tone: "neutral" },
];
const SPONSOR_STATE = { invited: "Invited to your board", review: "Signed up · needs your approval", live: "Live on your board", declined: "Declined" };

function defaultPitch(cafeName: string, prospect: ProspectView): string {
  const first = prospect.contactName?.trim().split(/\s+/)[0];
  return `${first ? `Hi ${first},` : "Hi there,"}

I’m reaching out from ${cafeName}, the coffee shop around the corner from ${prospect.businessName}. We feature a few neighborhood businesses on our Community Board, the page our customers see when they scan the QR code on our cups.

I think ${prospect.businessName} would be a great fit. Would you like to be featured?

Thanks,
${cafeName}`;
}

// Sent emails are stored exactly as sent; hide the address/unsubscribe footer in the thread.
const withoutFooter = (body: string) => { const cut = body.lastIndexOf("\n--\n"); return cut === -1 ? body : body.slice(0, cut); };
const href = (url: string) => /^https?:\/\//i.test(url) ? url : `https://${url}`;

export function FindSponsors({ cafeName, canEdit, prospects: initial, boards, sendEnabled, sender, hasAddress }: { cafeName: string; canEdit: boolean; prospects: ProspectView[]; boards: Board[]; sendEnabled: boolean; sender: string; hasAddress: boolean }) {
  const [prospects, setProspects] = useState(initial);
  const [filter, setFilter] = useState<Status | "all">("all");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [boardId, setBoardId] = useState(boards[0]?.id ?? "");
  const [toast, setToast] = useState("");
  // A refresh (after an invite) brings new server data; start from it.
  const [synced, setSynced] = useState(initial);
  if (synced !== initial) { setSynced(initial); setProspects(initial); }
  useEffect(() => { void markSponsorsOpened(); }, []);
  const board = boards.find(item => item.id === boardId) ?? null;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return prospects.filter(prospect => (filter === "all" || prospect.status === filter) && (!q || [prospect.businessName, prospect.contactName, prospect.city].some(value => value?.toLowerCase().includes(q))));
  }, [prospects, filter, query]);
  const update = (next: ProspectView) => setProspects(list => list.map(item => item.id === next.id ? next : item));

  return <>
    <div className="ss-heading"><div><div className="ss-eyebrow">Find sponsors</div><h1>Find sponsors</h1><p>Local businesses that could sponsor your Community Board. Reach out, and when one signs up it appears on your board for you to approve.</p></div></div>
    {!boards.length && <div className="ss-section"><Notice>Your emails can include a sign-up link once you have a Community Board. <Link href={`${BASE}/campaigns/new`}>Create a Community Board campaign</Link></Notice></div>}
    {sendEnabled && !hasAddress && <div className="ss-section"><Notice>Add your café’s address in <Link href={`${BASE}/settings`}>Settings → Business details</Link> before you send. The law requires every business email to include a mailing address.</Notice></div>}
    {boards.length > 1 && <div className="ss-section ss-board-pick"><Field label="Sign-up link in your emails goes to"><select value={boardId} onChange={event => setBoardId(event.target.value)}>{boards.map(item => <option key={item.id} value={item.id}>{item.name}{item.live ? "" : " (not live)"}</option>)}</select></Field></div>}
    <div className="ss-prospect-tools">
      <div className="ss-filter-tabs" role="group" aria-label="Filter by status">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All <span>{prospects.length}</span></button>
        {STATUSES.map(item => <button key={item.value} type="button" aria-pressed={filter === item.value} onClick={() => setFilter(item.value)}>{item.label} <span>{prospects.filter(prospect => prospect.status === item.value).length}</span></button>)}
      </div>
      <input className="ss-prospect-search" type="search" placeholder="Search businesses" aria-label="Search businesses" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <div className="ss-card">
      {shown.length ? shown.map(prospect => <ProspectRow key={prospect.id} prospect={prospect} open={openId === prospect.id} onToggle={() => setOpenId(openId === prospect.id ? null : prospect.id)}
        cafeName={cafeName} canEdit={canEdit} board={board} boards={boards} sendEnabled={sendEnabled} sender={sender} onChange={update} notify={setToast} />)
        : <div className="ss-empty"><Icon name="users" size={30} /><h3>{prospects.length ? "No businesses match" : "No businesses yet"}</h3><p>{prospects.length ? "Try a different search or filter." : "We’re putting together a list of businesses near you. Check back soon, or email hello@adgyn.com to ask for one."}</p></div>}
    </div>
    <Toast message={toast} onClose={() => setToast("")} />
  </>;
}

function ProspectRow({ prospect, open, onToggle, cafeName, canEdit, board, boards, sendEnabled, sender, onChange, notify }: { prospect: ProspectView; open: boolean; onToggle: () => void; cafeName: string; canEdit: boolean; board: Board | null; boards: Board[]; sendEnabled: boolean; sender: string; onChange: (next: ProspectView) => void; notify: (message: string) => void }) {
  const status = STATUSES.find(item => item.value === prospect.status)!;
  const replies = prospect.messages.filter(message => message.from !== "you").length;
  return <div className="ss-prospect">
    <button type="button" className="ss-experience-row ss-prospect-row" aria-expanded={open} onClick={onToggle}>
      <div className="ss-type-icon">{initials(prospect.businessName.replace(/[^\p{L}\p{N}\s]/gu, ""))}</div>
      <div className="ss-row-text"><strong>{prospect.businessName} <Badge tone={status.tone}>{status.label}</Badge>{replies > 0 && <Badge tone="green">{replies === 1 ? "1 reply" : `${replies} replies`}</Badge>}{prospect.unsubscribed && <Badge>Unsubscribed</Badge>}</strong>
        <small>{[prospect.contactName, prospect.city].filter(Boolean).join(" · ") || "No contact yet"}{prospect.sponsor ? ` · ${SPONSOR_STATE[prospect.sponsor.state]}` : ""}</small></div>
      <span className={`ss-prospect-chevron${open ? " open" : ""}`}><Icon name="chevron" size={16} /></span>
    </button>
    {open && <ProspectDetail prospect={prospect} cafeName={cafeName} canEdit={canEdit} board={board} boards={boards} sendEnabled={sendEnabled} sender={sender} onChange={onChange} notify={notify} />}
  </div>;
}

function ProspectDetail({ prospect, cafeName, canEdit, board, boards, sendEnabled, sender, onChange, notify }: { prospect: ProspectView; cafeName: string; canEdit: boolean; board: Board | null; boards: Board[]; sendEnabled: boolean; sender: string; onChange: (next: ProspectView) => void; notify: (message: string) => void }) {
  const router = useRouter();
  const sent = prospect.messages.some(message => message.from === "you");
  // First contact starts from the pitch; follow-ups, and businesses already on a board, start empty.
  const [draft, setDraft] = useState(sent || prospect.sponsor ? "" : prospect.pitch?.trim() || defaultPitch(cafeName, prospect));
  const [notes, setNotes] = useState(prospect.notes);
  const [confirming, setConfirming] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  const canEmail = canEdit && !!prospect.email && !prospect.unsubscribed;
  const joinUrl = board ? `${board.joinUrl}?p=${prospect.id}` : "";

  function changeStatus(value: Status) {
    const previous = prospect.status;
    setError("");
    onChange({ ...prospect, status: value });
    startTransition(async () => {
      const result = await setProspectStatus(prospect.id, value);
      if (!result.ok) { onChange({ ...prospect, status: previous }); setError(result.error); }
    });
  }
  function send() {
    setError("");
    startTransition(async () => {
      const result = await emailProspect(prospect.id, draft, board?.id ?? null);
      setConfirming(false);
      if (!result.ok) { setError(result.error); return; }
      onChange({ ...prospect, status: result.movedToContacted ? "contacted" : prospect.status, messages: [...prospect.messages, { id: result.message.id, from: "you", body: result.message.body, at: result.message.sentAt }] });
      setDraft("");
      notify(`Sent to ${prospect.email}.`);
    });
  }
  async function copyMessage() {
    const text = joinUrl ? `${draft.trim()}\n\nAdd ${prospect.businessName} to our Community Board (takes about a minute):\n${joinUrl}` : draft.trim();
    try { await copyText(text); notify("Message copied. Paste it into your email."); } catch { setError("Couldn’t copy. Select the text and copy it yourself."); }
  }
  function saveNotes() {
    setError("");
    startTransition(async () => {
      const result = await saveProspectNotes(prospect.id, notes);
      if (!result.ok) { setError(result.error); return; }
      onChange({ ...prospect, notes: notes.trim() });
      notify("Notes saved.");
    });
  }

  return <div className="ss-prospect-detail">
    <dl className="ss-prospect-facts">
      <div><dt>Contact</dt><dd>{prospect.contactName ? `${prospect.contactName}${prospect.contactTitle ? ` · ${prospect.contactTitle}` : ""}` : "—"}</dd></div>
      <div><dt>Email</dt><dd>{prospect.email ?? "—"}</dd></div>
      <div><dt>Phone</dt><dd>{prospect.phone ? <a href={`tel:${prospect.phone}`}>{prospect.phone}</a> : "—"}</dd></div>
      <div><dt>Website</dt><dd>{prospect.website ? <a href={href(prospect.website)} target="_blank" rel="noopener noreferrer">{prospect.website.replace(/^https?:\/\//, "")}</a> : "—"}</dd></div>
      <div><dt>Address</dt><dd>{[prospect.address, prospect.city].filter(Boolean).join(", ") || "—"}</dd></div>
    </dl>

    <div className="ss-prospect-actions">
      <Field label="Status"><select value={prospect.status} disabled={!canEdit || pending} onChange={event => changeStatus(event.target.value as Status)}>{STATUSES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></Field>
      {prospect.sponsor ? <Link className="ss-button ss-button-secondary" href={`${BASE}/campaigns/${prospect.sponsor.campaignId}`}>{SPONSOR_STATE[prospect.sponsor.state]} <Icon name="arrow" size={14} /></Link>
        : canEdit && boards.length > 0 && <Button variant="secondary" disabled={!canEmail || pending} disabledReason={prospect.unsubscribed ? "They unsubscribed." : "Add an email for this business first."} onClick={() => setInviting(true)}><Icon name="plus" size={15} /> Add to Community Board</Button>}
    </div>
    {prospect.unsubscribed && <Notice>{prospect.businessName} unsubscribed from your emails, so you can’t email them from Adgyn.</Notice>}

    <div className="ss-thread">
      <h4>Conversation</h4>
      {prospect.messages.length ? prospect.messages.map(message => message.from === "you"
        ? <div key={message.id} className="ss-bubble ss-bubble-out"><small>You · {new Date(message.at).toLocaleString()}</small><p>{withoutFooter(message.body)}</p></div>
        : <div key={message.id} className="ss-bubble ss-bubble-in"><small>{message.from} · {new Date(message.at).toLocaleString()}</small><p>{stripQuotedReply(message.body) || "(no text)"}</p></div>)
        : <p className="ss-detail-text">No messages yet.</p>}
      {canEmail && <div className="ss-composer">
        <textarea value={draft} rows={sent ? 3 : 9} maxLength={5000} placeholder={sent ? "Write a follow-up…" : "Your message…"} aria-label={`Message to ${prospect.businessName}`} onChange={event => { setDraft(event.target.value); setConfirming(false); }} />
        <p className="ss-detail-text">{sendEnabled ? `Sends from ${sender}. Replies show up here.` : "Copy this and send it from your own email."} {board ? "Your Community Board sign-up link is added at the end" : ""}{board && sendEnabled ? ", with your café’s address and an unsubscribe link." : board ? "." : sendEnabled ? "Your café’s address and an unsubscribe link are added at the end." : ""}</p>
        <div className="ss-button-row">
          {sendEnabled ? (confirming
            ? <><Button disabled={pending} onClick={send}>{pending ? "Sending…" : `Send to ${prospect.email}`}</Button><Button variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>Cancel</Button></>
            : <Button disabled={!draft.trim() || pending} disabledReason="Write a message first." onClick={() => setConfirming(true)}><Icon name="mail" size={15} /> {sent ? "Send follow-up" : "Send email"}</Button>)
            : <Button disabled={!draft.trim()} disabledReason="Write a message first." onClick={copyMessage}><Icon name="copy" size={15} /> Copy message</Button>}
          {sendEnabled && <Button variant="quiet" disabled={!draft.trim()} onClick={copyMessage}>Copy instead</Button>}
        </div>
      </div>}
    </div>

    <div className="ss-prospect-notes">
      <Field label="Your notes" hint="Only you see these."><textarea rows={2} value={notes} maxLength={2000} disabled={!canEdit} placeholder="Talked to the owner on Tuesday…" onChange={event => setNotes(event.target.value)} /></Field>
      {canEdit && notes.trim() !== prospect.notes && <Button variant="secondary" disabled={pending} onClick={saveNotes}>Save notes</Button>}
    </div>
    {error && <p className="ss-error" role="alert">{error}</p>}
    {inviting && <InviteModal prospect={prospect} boards={boards} initialBoard={board?.id ?? boards[0].id} onClose={() => setInviting(false)} onDone={message => { setInviting(false); notify(message); router.refresh(); }} />}
  </div>;
}

function InviteModal({ prospect, boards, initialBoard, onClose, onDone }: { prospect: ProspectView; boards: Board[]; initialBoard: string; onClose: () => void; onDone: (message: string) => void }) {
  const [boardId, setBoardId] = useState(initialBoard);
  const board = boards.find(item => item.id === boardId) ?? boards[0];
  const [price, setPrice] = useState(String(board.suggestedPrice));
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  return <Modal title={`Add ${prospect.businessName} to your board`} description={`We’ll email ${prospect.email} a link to add their logo and an offer. You approve it before it goes live.`} onClose={onClose}>
    {boards.length > 1 && <Field label="Community Board"><select value={boardId} onChange={event => { setBoardId(event.target.value); setPrice(String(boards.find(item => item.id === event.target.value)?.suggestedPrice ?? 0)); }}>{boards.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
    <Field label="Price for this campaign ($)" hint="0 = featured for free."><input type="number" min={0} max={100000} step="any" value={price} onChange={event => setPrice(event.target.value)} /></Field>
    {error && <p className="ss-error" role="alert">{error}</p>}
    <div className="ss-modal-actions"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={pending || price.trim() === ""} onClick={() => startTransition(async () => {
      const result = await inviteProspect(prospect.id, board.id, Number(price));
      if (!result.ok) { setError(result.error); return; }
      if (!result.emailed) void copyText(result.link).catch(() => {});
      onDone(result.emailed ? `Invite emailed to ${prospect.email}.` : "Added. The email didn’t send, so their invite link is copied to share directly.");
    })}>{pending ? "Sending…" : "Send invite"}</Button></div>
  </Modal>;
}
