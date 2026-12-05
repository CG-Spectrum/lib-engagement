# @cgsi/engagement

The one engagement emitter for CGSI apps. Every screen that shows learning
(the lesson viewer, the student portal, the library) uses this package to tell
the CGSI records endpoint what a student opened, watched and completed. No app writes its own
tracking.

**Status: v0.3. Not installed in any app yet, and the endpoint behind it is off.**

It has no runtime dependencies. It ships TypeScript source with no build step,
like `@cgsi/session`: add it to `transpilePackages` in `next.config`.

## Install

Public, installed from a release tag, like `@cgsi/session`. No registry and no
token. In the app's `package.json`:

```
"@cgsi/engagement": "https://github.com/CG-Spectrum/lib-engagement/archive/refs/tags/v0.4.0.tar.gz"
```

- Always a **tag**, never a branch. Commit the lockfile: it holds the
  tarball's integrity hash, so every build installs the same bytes and a
  changed tag fails the install.
- Install with `npm ci --ignore-scripts` where the build allows it.
- The browser half is bundled into the app at build time and served from the
  app's own origin. Never load it from a CDN.

**Releasing:** bump `version` in package.json in a pull request, merge to main,
then an admin tags that commit `v<version>`. Tags are admin-only and never
moved or deleted.

## Use

```ts
import { createEmitter } from "@cgsi/engagement";
import { bindBrowser, observeBlocks } from "@cgsi/engagement/browser";
import { vimeoSource } from "@cgsi/engagement/vimeo";
import { trackHtml5Video } from "@cgsi/engagement/html5";

const emitter = createEmitter({
  path: "/api/engagement",       // a route on the app's OWN origin (see below)
  surface: "lessons",            // lessons, portal, library or player
  staffPreview: viewer.isStaffPreview,
  enabled: viewer.isStudent,     // the host decides who is recorded
});

const unbind = bindBrowser(emitter);            // visibility, page hide, the two activity flags

emitter.startView({ kind: "lesson", ref: lesson.lineageId, version: lesson.version });
const blocks = observeBlocks(emitter, document); // `reached`, from data attributes

const video = emitter.trackVideo(vimeoSource(player), { ref: video.lineageId, version: video.version });
const clip = trackHtml5Video(emitter, videoElement);  // a native <video>, named by its data-cgsi-video attribute

emitter.blockCompleted(block.lineageId, "answered", block.version);
emitter.interacted(block.lineageId, "tab_opened", block.version);
emitter.openedLink(href);

// when the lesson is left without the page closing (client-side navigation)
video.stop(); clip.stop(); blocks.disconnect(); emitter.endView();
```

```ts
// app/api/engagement/route.ts, on the app's server
import { forwardEvents } from "@cgsi/engagement/server";

export async function POST(request: Request) {
  const session = await readAppSession(/* ... */);       // the app's own check
  if (!session) return new Response(null, { status: 401 });
  if (!session.isStudent || session.isStaffPreview) return new Response(null, { status: 403 });
  return forwardEvents(request, {
    endpoint: process.env.ENGAGEMENT_ENDPOINT!,
    allowedOrigin: process.env.APP_ORIGIN!,             // required: e.g. "https://portal.example", never taken from the request
    getToken: ({ fresh }) => tokenFor(session, { fresh }), // held by the server, never sent to the page
    onError: (error) => console.error("[engagement]", error.code),
  });
}
```

Mark each block in the page so the emitter can see it:

```html
<section data-cgsi-block="blk_lineage_id" data-cgsi-block-version="v4">...</section>
```

A portal page is a view too: `emitter.startView({ kind: "page", ref: "portal/my-record" })`.

**Ids are UUIDs.** A lesson, block, video, assessment, document or talk is
named by its lineage id, which is a UUID. An event carrying any other value as
an id is not sent, and is counted in `stats().invalid`. Only a page is named
by a path.

### The API

| Call | Does |
|---|---|
| `createEmitter(options)` | Makes the emitter. With an off switch set it returns one that does nothing |
| `startView(object)`, `endView()`, `resumeView()` | One `view_id` per view. `viewed` on start, `left` with the seconds visible on end |
| `reached(blockId, version)` | Once per view per block |
| `blockCompleted(blockId, how, version)` | `how` is `seen`, `answered` or `marked_done`. Once per view per block |
| `interacted(blockId, kind, version)` | Use of an interactive block |
| `openedLink(url)` | http and https links only: the host name, and the first path segment when it is plainly a word |
| `trackVideo(source, video)` | The video verbs, from any player (see Video) |
| `setVisible`, `noteInput`, `noteScroll`, `pageHide` | What `bindBrowser` calls. An app with no DOM can call them itself |
| `flush()`, `stats()`, `stop()` | Send now; counts for the host; stop for good |
| `bindBrowser(emitter)` | Attaches the listeners. Returns a function that removes them |
| `observeBlocks(emitter, root)` | IntersectionObserver over `[data-cgsi-block]`. `rescan()` after adding blocks |
| `vimeoSource(player)` | A Vimeo player as a player source |
| `html5Source(element)`, `trackHtml5Video(emitter, element)` from `@cgsi/engagement/html5` | A native `<video>` as a player source; and the same, tracked against its `data-cgsi-video` lineage id |
| `forwardEvents(request, { endpoint, allowedOrigin, getToken, onError })` from `@cgsi/engagement/server` | The app's route: checks the request is same-origin JSON, then forwards the batch with the server-held token. `allowedOrigin` is required |
| `buildSearchedEvent(...)` from `@cgsi/engagement/server` | For a **service**, not the browser (see Search) |

The parts are exported too (`buildEvent`, `createQueue`, `createTransport`,
`createViewTracker`, `createActivityTracker`, `createBlockTracker`,
`createVideoTracker`), each pure and tested without a browser.

## What is sent

```
POST <path>                 same origin, with the app's session cookie
{ "events": [ { event_id, occurred_at, verb, view_id, object_kind, object_ref, object_version, payload, contract_version } ] }
```

Those nine fields and nothing else. Each event is built field by field from a
fixed list, and a payload keeps only the keys its verb takes, so nothing a
caller passes can add a field.

- **No person, ever.** The records endpoint takes the person from the token
  the app's server sends.
- **No surface.** `surface` is an option here so a wrong value fails early, but
  it is not sent.
- `event_id` is a random UUID made in the browser. A retry sends the same
  event with the same id, so it is stored once.
- `occurred_at` is the wall clock, in UTC with its `Z`. Every duration (time
  visible, the 60-second activity window) is measured with a monotonic clock
  instead, so a corrected system clock or a laptop left asleep does not add to
  time visible. One limit: on some systems the monotonic clock keeps running
  through sleep.
- **Links.** `openedLink` records http and https links only, as the host name
  (no port) and one path segment at most. The host must pass the store's own
  rule, label by label: each label 1 to 63 letters, digits and hyphens,
  starting and ending with a letter or digit, 253 characters in all. The URL
  parser lets `a..b`, `-docs.example`, `docs-.example`, a trailing dot and a
  64-character label through; the emitter counts each as `bad_link` and sends
  nothing, rather than sending an event the store would refuse. The first segment is sent only when
  it is plainly a word: letters and hyphens, 32 characters at most. Anything
  else is sent as `/`, so `/eyJhbGci...`, `/reset-abc123`, a phone number in
  `wa.me/614...` and `/A%20b` all become `/`. The rest of the path, the query
  and the fragment are never sent. A mailto, tel, data, javascript, blob or
  file link, or an app's own scheme, sends nothing.

### Batching, retry and the buffer

- Events wait in memory and go out **every 30 seconds**, on `flush()`, when the
  tab is hidden and when the page goes away. That is at most two calls a minute
  to the app for each active student. Heartbeats ride on the same send and lose
  nothing by waiting: each is filed under the minute in its own `occurred_at`,
  not the minute it arrived.
- At most 100 events and 60,000 bytes a call. 100 is the endpoint's cap. 60,000
  bytes is under the endpoint's 256 kB and under the 64 KiB a browser allows a
  beacon, so the same batch can be sent from a closing page.
- **At most 100 events in any 60 seconds**, under the endpoint's limit of 120 a
  person a minute. The queue counts what it has sent in the last minute and
  will not send past the allowance, by timer, by `flush()` or from a closing
  page; what is left waits for the next minute, and if the buffer fills, the
  drop order below decides what is kept. An ordinary lesson is nowhere near
  it: four heartbeats and two video segments a minute, plus a handful of block
  events. The margin of 20 is there because the server's minute and the
  browser's do not start together. Two tabs open on one app each keep their
  own count.
- A failed send (network down, 5xx, 429) puts the batch back and tries again
  after 2, 4, 8 seconds and so on, up to 5 minutes. A `Retry-After` from the
  server is honoured when it is longer, up to 15 minutes. This never gives up.
- **401 means the app's own session has ended: the emitter goes quiet for the
  page**, and `stats().halted` says `session_ended`. So do 403 (the app will
  not take events from this viewer) and 404 (the route or the endpoint is off,
  or the person is not a student we record). 413 halves the batch. 400 drops
  it.
- A 503 carrying the code `upstream_unauthorised` means the app's server could
  not get its own token accepted. The emitter waits as asked (5 minutes) and,
  after three of these in a row, goes quiet for the page:
  `stats().halted` says `upstream_unauthorised`. Any other 5xx keeps backing
  off.
- **The buffer holds 1,000 events, in memory only.** When it is full the oldest
  attention event is dropped first (heartbeats, and the played, paused, seeked
  and rate events, whose loss costs least because segments carry the watching
  record), then the oldest of the rest. A `block_completed` is never dropped,
  even past the bound.
- **A closed tab loses whatever had not been sent.** Nothing is kept in a
  cookie or in storage to send next time.
- The contract has no place to say how many events were dropped, so the count
  is given to the host instead: `emitter.stats().dropped`. `stats()` also holds
  the server's own counts: `accepted`, `duplicate`, `inactive`, `rejected` by
  reason.

### Leaving the page

A hidden tab and a closing page send with `navigator.sendBeacon`, to the same
path. The browser delivers a beacon after the page has gone. A beacon gives no
answer, so a batch sent that way is counted as sent, its server counts are
unknown, and it cannot be retried. Where there is no beacon, or the browser
will not queue it, `fetch` with `keepalive` is used.

`visibilitychange` is the last event a phone reliably gives a page. A tab
killed in the background never sends `left` for its view; its heartbeats and
segments up to the moment it was hidden have been sent.

## Active time

The rule is applied by the **server**, which keeps one row per active minute
and never stores a heartbeat. The browser only reports signals:

- While a view is open and the tab is visible, every 15 seconds: an `active`
  event with three flags. `input`: a key, pointer, touch or wheel event in the
  last 60 seconds. `scrolled`: scrolling in the last 60 seconds. `playing`: a
  tracked video is playing, or stopped within the last 60 seconds.
- A heartbeat with all three flags false is not sent. The server would count it
  for nothing.
- A hidden tab sends no heartbeat, whatever is playing in it.
- **There is no cap on playback.** A playing video counts for as long as it
  plays, and a heartbeat is sent for every 15 seconds of it.
- After 30 minutes with no signal at all (no input, no scrolling, nothing
  playing) the heartbeat timer stops, since nothing could have been sent for 29
  of them. The next signal starts it. This is housekeeping, not a rule.
- 15 and 60 seconds are the values of the server's active-time rule. The
  browser cannot read that rule, so a change to it is a change here too
  (`heartbeatMs`).

⛔ The input and scroll listeners take no argument. They are never handed the
event, so they cannot read a key, a character, a pointer position or a field.
No listener is attached to a form field, and none listens for `input`,
`change`, `paste` or any event that carries text. There is a test for each.

## Video

`trackVideo` takes a **player source**: anything that reports `play`, `pause`,
`ended`, `time`, `seeked` and `rate` events (`PlayerSource` in `src/video.ts`).
It emits `video_played`, `video_paused`, `video_ended`, `video_seeked`, `video_rate` and
`video_segment` (`from`, `to`, `rate`).

- A segment closes on pause, seek, rate change, a hidden tab, the end of the
  view, and every 30 seconds. Its ends are always positions the player
  reported; the 30-second timer only decides when to close.
- Watching the same range twice sends two segments. Nothing is merged here.
- A jump is noticed from the playhead as well as from the player's `seeked`,
  so a seek cannot stretch a segment across seconds that were skipped.
- The end of a video is sent as `video_ended` at its last second, after the
  segment that reached it. A pause is `video_paused`.
- **Buffering is capped.** A player waiting for data (HTML5 `waiting` or
  `stalled`, Vimeo `bufferstart`) is still playing to the person, but nothing
  is being watched. After 10 seconds of waiting with no progress the open
  segment closes and the heartbeat stops saying `playing`, with no verb.
  It counts again when the player has data (HTML5 `playing`, Vimeo
  `bufferend`) or the playhead moves on. A pause during the wait is still
  sent as `video_paused`. So a stalled video never inflates active time, and
  active time from video stays a lower bound (up to 10 seconds per stall).
- **A video playing in a hidden tab is not recorded** by default: the segment
  closes when the tab is hidden and a new one opens when it is seen again.
  `recordHiddenPlayback: true` keeps recording (a lecture listened to in a
  background tab). Which is right is a judgement about what "watched" means,
  and the owner has not ruled.

**Reporting rule: whether a video was watched comes from segment coverage**,
the union of `video_segment` ranges against the video's length, never from
`video_ended` alone. A seek to the last second sends `video_ended`, and a
`loop` video sends no `video_ended` at all (it is sent as a seek to 0, see
below). Coverage is right for both.

A source can also say a video **stopped** without anyone pressing pause (the
player left the page, or its video was replaced). That closes the open segment
and sends no verb.

### HTML5 `<video>`

```html
<!-- data-cgsi-video is the video's lineage id, a UUID; anything else is not tracked -->
<video src="..." data-cgsi-video="3f2b8c1e-7a4d-4e9b-9c61-2d5e8a0f4b17" data-cgsi-video-version="v2" controls></video>
```

```ts
import { trackHtml5Video } from "@cgsi/engagement/html5";

// every native player in the lesson, each against its own lineage id
const clips = Array.from(document.querySelectorAll<HTMLVideoElement>("video[data-cgsi-video]"))
  .map((element) => trackHtml5Video(emitter, element));

// on leaving the lesson without the page closing
clips.forEach((clip) => clip.stop());
```

`trackHtml5Video(emitter, element, { ref, version })` takes the ref from the
options or, failing that, from `data-cgsi-video` and `data-cgsi-video-version`.
**The ref must be a UUID** (the video's lineage id), the same check the
emitter makes on every object ref; a version must have the shape the store
accepts. With no valid ref it tracks nothing: a slug, a URL or a typo is not
sent, not even to be refused. A ref passed in that is not valid is not
replaced by the attribute. `html5Source(element)` is the bare source, for
`emitter.trackVideo(html5Source(element), { ref })`, like `vimeoSource`.

| The element fires | Sent to the tracker | Verb |
|---|---|---|
| `play` | `play` | `video_played` |
| `pause` | `pause` | `video_paused` |
| `pause` with `ended` true, or `ended` | `ended` | `video_ended`, once |
| `timeupdate` | `time` | `video_segment`, when a segment closes |
| `seeking` then `seeked` | `seeked`, from the position before `seeking` | `video_seeked` |
| `ratechange` | `rate` | `video_rate` |

- **The URL is never read.** Not `src`, `currentSrc`, `poster` or a `<source>`.
  The video is named only by its lineage id. There is a test that fails if the
  adapter touches any of them.
- **Active time.** While it plays the heartbeat's `playing` flag is set,
  exactly as for Vimeo, until it has waited 10 seconds for data (above). A hidden tab is handled by the emitter, the
  same for both: the segment closes and no heartbeat is sent.
- **Muted autoplay** (the `autoplay` attribute, muted or at volume 0) is not
  counted by default: a muted loop playing beside the text is not watching.
  It is counted from the moment the sound is turned on, **or from a play that
  follows a pause**: someone who pauses a silent demo and plays it again has
  chosen to watch it. The video running out (`pause` with `ended` true) is
  not a pause. `countMutedAutoplay: true` counts it from the start.
  - **Content rule:** instructional video is not published as muted autoplay.
    Where a lesson does need it (a silent screen capture meant to play on
    arrival), the host sets `countMutedAutoplay: true` for that video, not
    for the page.
  - Some mobile browsers pause a muted autoplay video scrolled out of view and
    play it again when it comes back. That pause looks like a person's, so
    such a video may be counted from its return.
- **Taken out of the page.** The browser pauses it; that is sent as stopped,
  not as a pause. A check every 5 seconds while playing (`watchMs`) catches a
  removal that fires nothing, so a removed player cannot hold `playing` on.
- **A new src** (or `load()`) closes what played against the old ref. A ref
  read from `data-cgsi-video` is read again, so changing the src and the
  attribute together carries on against the new one. A ref passed in named
  the old video, so tracking stops: call `trackHtml5Video` again.
- **Several videos** on a page are tracked apart, each against its own ref.
  Active time counts while any of them plays.
- A `loop` video going back to the start is sent as a seek to 0, not as an
  end. Its completion comes from segment coverage (the reporting rule above),
  never from `video_ended`.
- Buffering: `waiting` and `stalled` are passed on as buffering, and a
  `playing` that ends a wait as data again. The 10-second cap is the
  tracker's, the same as for Vimeo.

### Vimeo

`vimeoSource(player)` takes a Vimeo Player SDK object the host app made. The
SDK is not a dependency; the player is typed by the few methods used.

⚠️ **Unverified: whether Vimeo's player events fire when the embed carries
`dnt=1`** (our lesson pages set it). Nothing in this package can tell. It must be
tested in a real page on a real embed before any report relies on video data.

## Search

`searched` carries the words searched, and **only a service may record it**:
a browser cannot send the verb. So the emitter has no search call. The service
that runs the search writes the event itself. `buildSearchedEvent` in
`@cgsi/engagement/server` builds that event to the contract so every service
does it the same way. It sends nothing.

The payload is `query` and `result_band`, and nothing else:

- **`query`**: the words, cut to 200 characters, control characters replaced
  by spaces. **Left out entirely** when the words contain an at sign (`@`,
  `＠` or `﹫`) or six or more digits in a row, allowing one space, dot or
  hyphen between each (an email address, a student, phone or card number,
  run together or written `0412 345 678`). The check runs on the NFKC form of
  the words, with control characters as spaces and any run of whitespace as
  one space, and before the cut. The event is still sent, so the search is
  still counted.

  This is the first filter, so the words never leave the service. **The store
  is the backstop**: it checks what it receives with its own rule and may drop
  words this lets through. Do not rely on the two agreeing exactly.
- **`result_band`**: the number of results as `"0"`, `"1-5"` or `"6+"`
  (`bandResultCount`). Never the exact count.
- **No length.** `query_length` is gone.

Why: the store keeps the words apart from the person's event, and that only
holds if the event carries nothing that fingerprints the words. An exact
length and an exact result count, on the same day and object, could match a
row of words back to its event and so to the person.

⚠️ **The store must agree.** A store that still requires `query_length` and an
integer `result_count` refuses these events. Deploy the store's change first.

## Off switches

`createEmitter` returns an emitter that does nothing (no timer, no listener,
no request) when:

- `enabled: false`. The host decides who is recorded; pass false for anyone
  who is not a student.
- `staffPreview: true`. "See what this student sees" and author previews are
  not student activity.
- `honourPrivacySignals: true` **and** the browser sends Do Not Track or Global
  Privacy Control. **This option is off by default: the owner has not ruled on
  whether these signals apply to a signed-in student's own learning record.**
  With it off, the signals are not read.
- the browser has no secure random source, or the options are wrong.

`emitter.enabled` and `emitter.offReason` say which.

## How events are authenticated

**The rule: the app's token never reaches page script.** The browser talks
only to its own app. The app's server forwards events to the records endpoint
with the token it already holds.

Why: an app's session token opens more than engagement. The Student Portal's
token also reads the student's own record. It lives in a host-only, httpOnly
cookie (`@cgsi/session`) so that a script injected into a page cannot take it,
and handing it to page script to post events would undo that.

So the emitter has no token option and no way to name another origin. `path`
must be a path on the app's own origin; anything else switches the emitter
off. Requests are made with `mode: "same-origin"` and carry only the app's own
cookie.

### What the app's route must do

1. **Verify its own session, and check its expiry as strictly as the records
   endpoint does.** No session, or one that has ended: answer 401. The emitter
   then goes quiet for the page. If the route is laxer than the endpoint, a
   session that has really ended shows up as a refused token further on
   instead of as the app's own 401.
2. **Refuse anyone who is not a student, and every staff preview.** Answer 403.
   The `enabled` and `staffPreview` switches in the page are the first guard;
   this is the one that cannot be skipped by editing the page.
3. Call `forwardEvents`.

### What `forwardEvents` does

Request in, Response out, no framework.

- **Refuses anything that is not from the app's own pages.** The request must
  carry `Sec-Fetch-Site: same-origin` and a content type of
  `application/json`. Otherwise it answers 403 or 415 and forwards nothing. A
  session cookie alone does not prove the page was ours: another subdomain of
  the same domain counts as "same-site" and its requests can carry the cookie,
  and a plain form post can carry valid JSON as `text/plain`. The emitter's
  fetch and its beacon both send `application/json`.
- ⚖️ **A fallback for older browsers, for the reviewer to confirm.** Safari
  before 16.4 sends no `Sec-Fetch-Site`, and refusing it would leave those
  students with no trail. So when the header is ABSENT, and only then, the
  request is accepted if its `Origin` header is exactly `allowedOrigin`. A `Sec-Fetch-Site` that is present with any other value is
  refused whatever `Origin` says, and a request with neither header is
  refused. `Origin` is a weaker proof than `Sec-Fetch-Site`, since a browser
  that old says less about where a request came from, which is why it is
  never used when the stronger header is there.
- **Forwards the batch unchanged** with the server-held token. It sends two
  headers of its own (the bearer token and the content type) and none of the
  browser's. It adds nothing about who the person is: the endpoint takes the
  person from the token alone.
- ⛔ **`allowedOrigin` is required**: the app's own public origin exactly as
  the browser writes it (`https://portal.example`: scheme, lower-case
  host, any port, no path, no trailing slash). It is never taken from the
  request. Behind a proxy or load balancer that ends HTTPS before the app, the
  request's own address reads `http://...` or an internal host, and every
  genuine request from an older browser would be refused. A missing or
  malformed value throws a `TypeError` on every call, not only for an older
  browser, so the fault shows the first time the route runs. Set it per
  environment (preview, staging, production each have their own origin).
- Refuses a body over 256 kB, and does not follow a redirect with the token.
- **Passes back the status**, the body and `Retry-After`.
- **When the endpoint answers 401 to the server's token**, it calls
  `getToken({ fresh: true })` and tries once more. If that is refused too, the
  browser is told 503 with `Retry-After: 300` and the code
  `upstream_unauthorised`, never 401: a refused server token is the app's
  fault, and 401 is kept to mean "your session with this app has ended".
  `onError` is called so the app can log it.

`createEmitter` has one escape hatch, `send`, which replaces the transport.
It is for tests only.

## What this package never does

- Writes a cookie, or reads or writes localStorage, sessionStorage or
  IndexedDB.
- Holds a token, or sends an Authorization header.
- Calls anything but `path` on the app's own origin.
- Reads what a student typed, or which key, or where the pointer was.
- Sends a person, an email or any identifier of one.

## Where it and the endpoint differ

- **Dropped events.** The contract has no field for a drop count. It is in
  `stats()` only, so the server cannot tell a quiet student from a full buffer.
- **Lessons framed inside another system** are not a surface a browser
  emitter may use. Nothing is built for them.
- **Heartbeats with no signal are not sent**, so the server's `inactive` count
  will stay near zero.
- **A minute keeps the flags of its first heartbeat** (a server limit). The
  emitter does nothing about it.
- **The verb list here is a copy.** The server holds it as data. A new verb or
  payload key needs a change here as well.

## Not built

- Any app using it, and any app's route.
- `block_completed` by rule. The host calls it; no block type's rule is here.
- Watching for blocks added after `observeBlocks` (call `rescan()`).
- Any player but Vimeo and the native `<video>` element (no YouTube, no
  HLS library's own events).
- Keeping unsent events across a closed tab.
- A check in a real browser. Everything is tested with fakes of the document,
  window, IntersectionObserver, player and video element.

## Develop

```
npm ci
npm test          # vitest
npm run typecheck # tsc --noEmit
```
