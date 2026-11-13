import { errorResponse, jsonResponse } from "@/lib/util/response";
import { getServerSupabase } from "@/lib/supabase/server";

export async function POST(req: Request) {
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return errorResponse("Invalid JSON payload", 400, "BAD_REQUEST");
    }

    const rawBody = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
    const stateQs = rawBody?.stateQs;
    if (
      !stateQs ||
      typeof stateQs !== "string" ||
      stateQs.length > 500 ||
      !/^[a-zA-Z0-9_=&.%+-]+$/.test(stateQs)
    ) {
      return errorResponse("Invalid stateQs parameter", 400, "VALIDATION_ERROR");
    }

    const sb = getServerSupabase();
    if (!sb) {
      return errorResponse("Database connection unavailable", 503, "CONFIG_ERROR");
    }

    // Use unguessable UUID v4 instead of 6-character random ID
    const id = crypto.randomUUID();

    const { error } = await sb.from("shared_link").insert({ id, state_qs: stateQs });
    
    if (error) {
      console.error("[arnfa.share] database insert error:", error);
      return errorResponse("Database error", 502, "DB_FAILURE");
    }

    return jsonResponse({ id });
  } catch (err) {
    console.error("[arnfa.share] internal error:", err);
    return errorResponse("Internal server error", 500, "INTERNAL_ERROR");
  }
}
