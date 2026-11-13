import { createClient } from "@supabase/supabase-js";
import { rateLimit, clientIp, tooMany } from "@/lib/ratelimit";
import { z } from "zod";
import { errorResponse, jsonResponse } from "@/lib/util/response";

/**
 * /api/lead — the ONLY write path for a merchant lead. Direct anon INSERT on
 * arnfa.merchant_lead is revoked; this route validates + per-IP rate-limits, then
 * calls the validating SECURITY DEFINER fn arnfa.submit_lead (which also dedupes +
 * has a global throttle as a backstop). Closes the anon-spam hole on /partner.
 */
export const runtime = "nodejs";

// HTML Sanitizer to prevent Stored XSS
function sanitizeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;")
    .replace(/\//g, "&#x2F;");
}

// Contact validator schema (supports standard email and Thai mobile/landline numbers)
const contactSchema = z.string().trim().refine((val) => {
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
  const isThaiPhone = /^(?:\+?66|0)[689]\d{8}$|^0\d{8,9}$/.test(val.replace(/[-\s]/g, ""));
  return isEmail || isThaiPhone;
}, {
  message: "Contact must be a valid email or phone number"
});

export async function POST(req: Request) {
  const rl = rateLimit("lead:" + clientIp(req), 5, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);

  try {
    let body: { place?: unknown; contact?: unknown; note?: unknown; emailConfirm?: unknown };
    try {
      body = await req.json();
    } catch {
      return errorResponse("Invalid JSON payload", 400, "BAD_REQUEST");
    }

    // 1) Honeypot validation
    if (body.emailConfirm) {
      return errorResponse("Spam detected", 400, "SPAM_DETECTED");
    }

    const rawPlace = String(body.place ?? "").trim().slice(0, 120);
    const rawContact = String(body.contact ?? "").trim().slice(0, 160);
    const rawNote = body.note != null && String(body.note).trim() ? String(body.note).trim().slice(0, 1000) : null;

    if (rawPlace.length < 1) {
      return errorResponse("Place name is required", 400, "VALIDATION_ERROR");
    }

    // 2) Validate contact field
    const validatedContactResult = contactSchema.safeParse(rawContact);
    if (!validatedContactResult.success) {
      return errorResponse(validatedContactResult.error.issues[0].message, 400, "VALIDATION_ERROR");
    }
    const validatedContact = validatedContactResult.data;

    // 3) Sanitize fields to prevent stored XSS
    const place = sanitizeHtml(rawPlace);
    const contact = sanitizeHtml(validatedContact);
    const note = rawNote ? sanitizeHtml(rawNote) : null;

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return errorResponse("Configuration error", 503, "CONFIG_ERROR");

    const sb = createClient(url, key, { db: { schema: "arnfa" }, auth: { persistSession: false } });
    const { data, error } = await sb.rpc("submit_lead", { p_place: place, p_contact: contact, p_note: note });
    
    if (error) {
      console.error("[arnfa.lead] submit error:", error);
      return errorResponse("Database failure", 502, "DB_FAILURE");
    }

    return jsonResponse({ ok: data === true });
  } catch (err) {
    console.error("[arnfa.lead] internal error:", err);
    return errorResponse("Internal server error", 500, "INTERNAL_ERROR");
  }
}

