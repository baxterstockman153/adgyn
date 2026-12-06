"use server";

import { unsubscribeProspect } from "@/lib/outreach-server";

export async function confirmUnsubscribe(token: string): Promise<boolean> {
  return (await unsubscribeProspect(token)) !== null;
}
