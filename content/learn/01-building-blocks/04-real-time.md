---
title: "Real-time updates"
description: "Polling, long polling, server-sent events, WebSockets and managed real-time services: how each pushes updates to the browser, why WebSockets fit awkwardly on serverless hosts, and how to stream AI responses."
level: builder
---

## What it is

**Real-time** means the browser shows changes as they happen: a new chat message, a notification, an order status, an AI answer appearing word by word. Plain HTTP can't do this on its own, because the server can only answer when the browser asks ([HTTP](../00-foundations/06-http.md)). So there are five ways to fake or fix it: **polling** (ask every few seconds), **long polling** (ask, and the server holds the answer until something happens), **server-sent events** or **SSE** (one long response the server keeps writing to), **WebSockets** (a connection both sides can send on at any time), and **managed real-time services**, which hold the connections for you.

## Why it matters

The choice decides cost, speed and what breaks:

- Polling is simple, but every open tab keeps asking, and nearly every answer is "nothing new".
- WebSockets on a serverless host lose connections at the time limit and can't see each other across copies of your code, which is how chat messages go missing.
- A real-time channel with no access check broadcasts private data to anyone who knows its name.
- An AI answer that isn't streamed leaves users staring at a spinner for 20 seconds.

## How it works

```text
  Polling          browser: "anything new?"  server: "no"     (every 5 s)
                   browser: "anything new?"  server: "yes, 1 message"

  Long polling     browser: "anything new?"  server: ...holds...  "yes" (or "no" after 30 s)
                   browser asks again straight away

  SSE              browser: GET /stream      server: event, event, ... event
                   one response that stays open; server to browser only

  WebSocket        browser: GET + "Upgrade: websocket"  server: "101 Switching Protocols"
                   then both send messages whenever they like, on one connection

  Managed service  browser <==== WebSocket ====> Supabase Realtime / Pusher / Ably
                   your server <--- publish --->
```

**SSE** is plain HTTP: the response has `Content-Type: text/event-stream`, and each message is a line starting `data:` followed by a blank line. `EventSource` reconnects by itself and sends the last event ID it saw, so a server that keeps recent events can resend the ones you missed. Most don't, so plan to refetch. Over HTTP/1.1, browsers allow only 6 open connections per site across all tabs, so a seventh tab's stream stalls.

**WebSockets** start as an HTTP request that asks to switch protocols. After that, the connection carries messages both ways until someone closes it. WebSockets aren't covered by CORS, the rule that stops other sites reading your API's responses, and the browser sends your cookies with the upgrade request whenever they're allowed: always for `SameSite=None` cookies, and for `Lax` ones when the page opening the socket is on the same site, such as another of your subdomains. So the server must check the `Origin` header on the upgrade, and check who the user is.

**Why WebSockets fit awkwardly on serverless.** A plain serverless function starts for one request and stops when it answers, so it can't hold a connection open. Platforms that do support them (Cloudflare Workers and AWS API Gateway have for years, and Vercel added WebSocket support in 2026) still have three limits that last:

1. The connection closes when the function reaches its maximum duration, so every client needs reconnect logic. Reconnecting doesn't bring back messages sent while the client was disconnected, so after every reconnect the app must refetch the current state.
2. A reconnecting client may land on a different copy of your code.
3. Memory belongs to one copy. A list of "who's in this room" only reaches the clients connected to that copy.

So shared state and fan-out (sending one message to everyone who should get it) go through a shared store, like Redis publish/subscribe, or a managed real-time service.

**Streaming AI responses.** Models produce text a few words at a time, so stream it: return an SSE response and write each chunk as it arrives. `EventSource` can only send `GET` requests with no custom headers, so a chat that `POST`s a prompt reads the stream with `fetch` instead; AI SDKs do this for you. A stream is one function call, so it also ends at the maximum duration. When the tab closes, stop the model call too, or you pay for tokens nobody reads.

```ts
// Next.js 16 route handler: an SSE stream of model output.
export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const { prompt } = await req.json(); // validate and rate-limit before paying for a model call

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // generateText is your model client's streaming call; req.signal stops it if the tab closes.
      for await (const text of generateText(prompt, { signal: req.signal })) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text })}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
```

## Trade-offs

| Method | Direction | Delay | Server cost | On serverless | Use for |
|---|---|---|---|---|---|
| Polling | Browser asks | Up to the interval | A request per tab per interval | Fine | Dashboards that can be a minute stale |
| Long polling | Browser asks, server waits | Low | A held request per tab | Fine, within the time limit | Older clients, rare events |
| SSE | Server to browser | Low | One open response per tab | Fine, until the time limit | AI streaming, notifications, progress |
| WebSockets | Both ways | Lowest | One open connection per tab | Awkward: time limits, per-copy memory | Chat, multiplayer, live cursors |
| Managed service | Both ways | Low | Their bill, not your server's | Built for it | Most real-time features in early apps |

## Numbers to remember

- 1,000 tabs polling every 5 seconds is 200 requests a second, about 17 million a day.
- Browsers allow 6 HTTP/1.1 connections per site, across all tabs; HTTP/2 negotiates more, 100 by default.
- Vercel functions run for 300 seconds by default, so streams and sockets there close after 5 minutes unless you configure more.
- Supabase Realtime's Free plan allows 200 concurrent connections and 100 messages per second.
- Supabase suggests Broadcast instead of Postgres Changes once about 3,000 clients subscribe to the same changes, because Postgres Changes checks access per subscriber for every change.

## Where it bites a vibe-coded app

You ask for chat. The AI writes a WebSocket route that keeps rooms in memory:

```ts
// Works on your laptop, where there's one copy of the server.
const rooms = new Map<string, Set<WebSocket>>();

function broadcast(roomId: string, text: string) {
  for (const socket of rooms.get(roomId) ?? []) socket.send(text); // only sockets on THIS copy
}
```

In production there are several copies, so two people in one room, on different copies, never see each other's messages. Every connection drops at the time limit and nothing reconnects. Messages live only in memory, so a reload shows an empty room.

The fix: save each message to a `messages` table first; that's what a reconnecting user reloads. Deliver it through a managed service. With Supabase Realtime (`@supabase/supabase-js` 2.x), use a private channel:

```ts
const channel = supabase
  .channel(`room:${roomId}`, { config: { private: true } })
  .on("broadcast", { event: "message" }, ({ payload }) => addMessage(payload))
  .subscribe();
```

While "Allow public access" is on in Realtime Settings, channels can be public, and anyone with your public key who guesses `room:42` can join one and listen. Turn that setting off, use private channels, and add Row Level Security policies on `realtime.messages`; with no policy, nobody gets in:

```sql
create policy "room members receive messages" on realtime.messages
  for select to authenticated
  using (
    exists (
      select 1 from public.room_members
      where user_id = (select auth.uid())
        and 'room:' || room_id::text = (select realtime.topic())
    )
    and realtime.messages.extension in ('broadcast')
  );
```

Sending needs a matching `for insert` policy. supabase-js reconnects by itself, but by default a broadcast sent while you were offline isn't redelivered, so after every reconnect, reload recent messages from the table.

## Tell your AI

```text
List every real-time feature in this app: polling, SSE or streaming responses, WebSockets, and any managed service (Supabase Realtime, Pusher, Ably, Firebase).

For each one, tell me:
1. Where the connection is held, and what happens when it closes at the host's maximum function duration. Is there reconnect logic with backoff, and does it reload missed data?
2. Whether any state (rooms, online users, subscriptions) lives in server memory. If so, what happens with two copies of the server?
3. How access is checked: who may subscribe to each channel, and who may send. For Supabase Realtime: are channels private, is "Allow public access" off, and what RLS policies exist on realtime.messages?
4. For self-hosted WebSockets: is the Origin header checked on the upgrade request?
5. For AI streaming: is the user authenticated and rate-limited before the model call, and is the model call stopped when the client disconnects?
6. For polling: the interval, and whether it pauses when the tab is hidden.
Don't change any code yet.
```

## Check your code

- [ ] No real-time state lives only in one server's memory; messages are saved to the database first.
- [ ] Clients reconnect with backoff, and refetch current state from the database after every reconnect, because messages sent while they were disconnected aren't replayed.
- [ ] Every channel checks who may listen and who may send; Supabase channels are private, with RLS on `realtime.messages`.
- [ ] Self-hosted WebSocket upgrades check `Origin` and the user's session.
- [ ] AI streams check the user and a rate limit first, and stop the model call when the client goes away.
- [ ] Polling intervals are as long as the feature allows, and pause in hidden tabs.

## Check yourself

1. You're streaming AI answers. Why SSE rather than WebSockets?
2. A chat works perfectly in development and loses messages in production on a serverless host. What's the likely cause?
3. Why must a WebSocket server check the `Origin` header?

**Answers**

1. Data flows one way, server to browser, and the next prompt is a normal request. SSE is plain HTTP, so it works with ordinary routes.
2. Rooms are kept in memory, and production runs several copies, so users connected to different copies never see each other's messages. Fan-out has to go through a shared store or a managed service.
3. CORS doesn't apply to WebSockets, and the browser may send your session cookie with the upgrade, for example from a page on another of your subdomains. Without an `Origin` check, that page could open a socket as your signed-in user.

## Go deeper

- [Using server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) (MDN): the event format, reconnection and the connection limit.
- [Do Vercel Functions support WebSocket connections?](https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections) (Vercel): how connections pin to copies, close at the time limit, and share state.
- [Realtime Authorization](https://supabase.com/docs/guides/realtime/authorization) (Supabase): private channels and RLS policies on `realtime.messages`.
