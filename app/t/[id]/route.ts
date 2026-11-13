import { NextResponse } from "next/server";
import { getServerSupabase } from "@/lib/supabase/server";
import { notFound } from "next/navigation";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  const id = resolvedParams.id;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  if (!id || !uuidRe.test(id)) {
    notFound();
  }

  const sb = getServerSupabase();
  if (!sb) {
    notFound();
  }

  try {
    const { data, error } = await sb
      .from("shared_link")
      .select("state_qs")
      .eq("id", id)
      .single();

    if (error || !data) {
      notFound();
    }

    return NextResponse.redirect(new URL(`/plan?${data.state_qs}&sid=${id}`, req.url));
  } catch {
    notFound();
  }
}
