import { basePath } from "@/lib/base";
import { supabase } from "./supabase";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

type Problem = { detail?: string; error_code?: string; request_id?: string };

/** Calls the Gazi API through the /api proxy with the signed-in user's token. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  let response: Response;
  try {
    response = await fetch(`${basePath}/api${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, "network_error", "Gazi's API didn't respond. Check that it's running, then try again.");
  }
  if (response.status === 204) return undefined as T;
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const problem = (body ?? {}) as Problem;
    throw new ApiError(
      response.status,
      problem.error_code ?? "unknown_error",
      problem.detail ?? `The request failed (${response.status}).`,
      problem.request_id,
    );
  }
  return body as T;
}

/**
 * Like api(), for an endpoint that answers with Server-Sent Events. A problem before the stream starts (402, 404,
 * 409, 429...) throws ApiError as api() does; then each event's JSON is handed to onEvent as it arrives. Pass
 * init.signal (AbortController) to stop: fetch then rejects with an AbortError.
 */
export async function apiStream(path: string, init: RequestInit, onEvent: (event: unknown) => void): Promise<void> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const response = await fetch(`${basePath}/api${path}`, {
    ...init,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: "text/event-stream", ...init.headers },
  }).catch((e: unknown) => {
    if (init.signal?.aborted) throw e;
    throw new ApiError(0, "network_error", "Gazi's API didn't respond. Check that it's running, then try again.");
  });
  if (!response.ok || !response.body) {
    const problem = ((await response.json().catch(() => null)) ?? {}) as Problem;
    throw new ApiError(
      response.status,
      problem.error_code ?? "unknown_error",
      problem.detail ?? `The request failed (${response.status}).`,
      problem.request_id,
    );
  }
  await readEvents(response.body, onEvent);
}

/** Reads a Server-Sent Events body, handing each event's JSON ("data: {...}") to onEvent as it arrives. */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (event: unknown) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }); // stream: a character split across chunks stays whole
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      for (const line of raw.split("\n")) if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)));
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

// ---- API shapes (backend/app/domain/*/schemas.py) ----

export type Role = "owner" | "admin" | "member" | "viewer";

export type Membership = {
  tenant_id: string;
  name: string;
  slug: string;
  role: Role;
  membership_status: "invited" | "active";
};

export type Me = {
  user_id: string;
  email: string | null;
  active_tenant_id: string | null;
  active_role: Role | null;
  workspaces: Membership[];
  is_platform_admin: boolean;
  logged_in_as?: string | null; // the workspace's name while a superuser is logged in as it
};

export type Provider = "instantly" | "heyreach" | "apollo" | "calendly" | "hubspot";

export type Integration = {
  provider: Provider;
  key_last4: string | null;
  status: "unverified" | "active" | "invalid";
  last_verified_at: string | null;
  last_error: string | null;
  updated_at: string;
};

export type WebhookProvider = "instantly" | "heyreach" | "calendly";

export type WebhookEndpoint = {
  id: string;
  provider: WebhookProvider;
  token_prefix: string;
  has_secret: boolean;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};

export type WebhookEndpointCreated = WebhookEndpoint & { url_path: string; secret: string | null };

export type BillingAccess = "active" | "grace" | "paused" | "none";

export type Billing = {
  enabled: boolean;
  access: BillingAccess;
  status: string;
  trial_end: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  grace_ends_at: string | null;
  trial_available: boolean;
  plan: { price_id: string; unit_amount: number | null; currency: string; interval: string | null; trial_days: number } | null;
  /** This calendar month's AI allowance (UTC). Over the cap, AI writing and drafting pause. */
  tokens: { used: number; cap: number; included: number; addon: number; resets_at: string };
  packs: { price_id: string; tokens: number; unit_amount: number | null; currency: string; quantity: number }[];
};

export type AiSettings = {
  auto_reply: boolean;
  writing_model: string;
  classify_model: string;
  available_models: string[];
};

export type Redirect = { url: string };

export const ROLE_RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };

// ---- Superuser (backend/app/domain/admin/schemas.py) ----

export type AdminTenant = {
  id: string;
  name: string;
  slug: string;
  status: "active" | "suspended" | "deleted";
  created_at: string;
  members: number;
  owner_email: string | null;
  subscription_status: string;
  trial_end: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  access: BillingAccess;
  comp_until: string | null;
  addon_tokens: number;
  tokens_this_month: number;
  token_cap: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
};

export type AdminUser = {
  id: string;
  email: string;
  created_at: string;
  last_sign_in_at: string | null;
  banned_until: string | null;
  workspaces: number;
  is_platform_admin: boolean;
  login_enabled: boolean;
};

export type AdminMember = { user_id: string; email: string; role: Role; status: string; created_at: string };

export type AdminActivity = {
  source: "platform" | "workspace";
  created_at: string;
  tenant_id: string | null;
  tenant_name: string | null;
  actor_email: string | null;
  action: string;
  target_user_email: string | null;
  diff: Record<string, unknown>;
};

// ---- Campaigns, senders, leads (backend/app/domain/{campaigns,senders,leads}/schemas.py) ----

export type Channel = "email" | "linkedin";
export type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type BannerPosition = "top" | "middle" | "bottom";

export type Campaign = {
  gmail_email?: string | null;
  id: string;
  name: string;
  channel: Channel;
  status: string;
  launch_status: "not_launched" | "launching" | "launched" | "failed";
  launch_error: string | null;
  launched_at: string | null;
  offer_summary: string | null;
  offer_details: string | null;
  attachment_url: string | null;
  banner_url: string | null;
  banner_position: BannerPosition;
  report_emails: string[];
  timezone: string;
  sending_days: Day[];
  send_from: string; // "09:00:00"
  send_to: string;
  daily_limit: number;
  sender_identity_id: string | null;
  sequence_count: number;
  stop_on_reply: boolean;
  open_tracking: boolean;
  link_tracking: boolean;
  owner_company: string | null;
  owner_name: string | null;
  client_email: string | null;
  calendly_last4: string | null; // masked: this campaign's own Calendly token
  example_instructions: string | null;
  example_email: string | null; // the final email from the Example tab: guides every message
  example_versions: string[];
  counts: {
    leads: number;
    new: number;
    generating: number;
    ready: number;
    failed_messages: number;
    pushed: number;
    replied: number;
    pending_duplicates: number;
    bookings: number;
  };
  created_at: string;
  updated_at: string;
};

export type Step = { step: number; delay_days: number; angle: string };

export type Sender = {
  id: string;
  display_name: string;
  title: string | null;
  company: string | null;
  has_signature: boolean;
  signature_image_url: string | null;
  instantly_eaccount: string | null;
  heyreach_account_id: string | null;
  is_default: boolean;
  updated_at: string;
};

export type LeadImport = {
  id: string;
  campaign_id: string;
  original_filename: string;
  source: "csv" | "apollo";
  status: "uploaded" | "processing" | "completed" | "completed_with_errors" | "failed";
  total_rows: number;
  imported_rows: number;
  failed_rows: number;
  duplicate_rows: number;
  pending_duplicates: number;
  errors: { row: number; error: string }[];
  error_code: string | null;
  file_kept_until: string | null;
  created_at: string;
  finished_at: string | null;
};

export type Duplicate = {
  id: string;
  incoming_email: string;
  incoming: Record<string, unknown>;
  reason: "exists_in_tenant" | "repeated_in_file";
  resolution: "pending" | "skip" | "update_existing" | "add_anyway";
  existing_lead_id: string | null;
  existing_campaign: string | null;
  existing_name: string | null;
  resolved_at: string | null;
};

export type Lead = {
  id: string;
  campaign_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  company: string | null;
  linkedin_url: string | null;
  website: string | null;
  industry: string | null;
  city: string | null;
  country: string | null;
  company_size: number | null;
  status: string;
  source: string;
  buyer_score: number | null;
  created_at: string;
};

export type LeadPage = { items: Lead[]; total: number };

/** Upload a file as the raw request body (the API streams it to disk). */
export async function uploadFile<T>(path: string, file: File): Promise<T> {
  return api<T>(path, { method: "POST", body: file, headers: { "content-type": file.type || "text/csv" } });
}

export type Message = {
  id: string;
  lead_id: string;
  lead_email: string;
  lead_name: string | null;
  lead_company: string | null;
  step: number;
  channel: Channel;
  subject: string | null;
  body: string | null;
  status: "pending" | "ok" | "failed" | "approved" | "pushed";
  validation_errors: string[];
  error_code: string | null;
  model: string;
  prompt_version: number;
  updated_at: string;
};

export type MessagePage = { items: Message[]; total: number };

// ---- Replies (backend/app/domain/replies/schemas.py) ----

export type Intent =
  | "interested"
  | "not_interested"
  | "question"
  | "referral"
  | "out_of_office"
  | "unsubscribe"
  | "bounce"
  | "other";

export type Reply = {
  id: string;
  channel: Channel;
  status: "received" | "classified" | "drafted" | "awaiting_approval" | "sent" | "failed" | "ignored";
  intent: Intent | null;
  confidence: number | null;
  rationale: string | null;
  inbound_body: string | null;
  draft_body: string | null;
  final_body: string | null;
  error_code: string | null;
  received_at: string;
  sent_at: string | null;
  lead_id: string | null;
  lead_name: string | null;
  lead_email: string | null;
  lead_company: string | null;
  campaign_id: string | null;
  campaign_name: string | null;
  our_message: string | null;
  will_add_link: boolean;
};

export type ReplyPage = { items: Reply[]; total: number; waiting: number };
