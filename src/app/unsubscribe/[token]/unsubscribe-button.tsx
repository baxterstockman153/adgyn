"use client";

import { useState, useTransition } from "react";
import { confirmUnsubscribe } from "./actions";

export function UnsubscribeButton({ token, cafeName }: { token: string; cafeName: string }) {
  const [state, setState] = useState<"idle" | "done" | "error">("idle");
  const [pending, startTransition] = useTransition();
  if (state === "done") return <div className="ss-customer-done"><h2>You’re unsubscribed</h2><p>{cafeName} won’t email you about its Community Board again.</p></div>;
  return <>
    <button type="button" className="ss-button ss-button-primary" style={{ width: "100%" }} disabled={pending} onClick={() => startTransition(async () => setState(await confirmUnsubscribe(token) ? "done" : "error"))}>{pending ? "Unsubscribing…" : "Unsubscribe"}</button>
    {state === "error" && <p className="ss-error" role="alert">We couldn’t find that link. It may have expired.</p>}
  </>;
}
