"use client";

import * as Sentry from "@sentry/nextjs";
import { unstable_isUnrecognizedActionError } from "next/navigation";
import { useEffect } from "react";

const RELOADED_AT = "reloaded-after-deploy";

// At most one automatic reload a minute, so a stale cached page can't cause a reload loop.
function mayReload(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) < 60_000) return false;
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    return true;
  } catch {
    return false; // storage blocked: don't risk a loop
  }
}

// Last-resort error screen. The customer sees a calm message;
// you get the full error in Sentry.
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  // A tab opened before a deploy called a server action the new build doesn't have.
  // That isn't a bug: reload to get the new version instead of reporting it.
  const staleTab = unstable_isUnrecognizedActionError(error);

  useEffect(() => {
    if (staleTab && mayReload()) {
      window.location.reload();
      return;
    }
    Sentry.captureException(error);
  }, [error, staleTab]);

  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", padding: 48 }}>
        {staleTab ? (
          <>
            <h1>This page was updated</h1>
            <p>Reload the page to continue.</p>
          </>
        ) : (
          <>
            <h1>Something went wrong</h1>
            <p>We&apos;ve been notified and are looking into it. Please try again.</p>
          </>
        )}
      </body>
    </html>
  );
}
