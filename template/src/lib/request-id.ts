import { headers } from "next/headers";

// The ID the proxy gave this request. Put it in every log line, so you can find all of one request's lines.
export async function requestId(): Promise<string | undefined> {
  return (await headers()).get("x-request-id") ?? undefined;
}
