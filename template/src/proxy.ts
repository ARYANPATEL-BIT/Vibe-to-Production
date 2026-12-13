import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  // A fresh ID for every request. Any x-request-id the client sent is overwritten, never trusted.
  const id = crypto.randomUUID();
  request.headers.set("x-request-id", id);
  const response = await updateSession(request);
  response.headers.set("x-request-id", id);
  return response;
}

export const config = {
  // Skip static files and images; everything else gets a session check.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
