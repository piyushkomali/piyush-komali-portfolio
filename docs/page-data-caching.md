# Music and reviews loading

The public layout preloads `/api/reviews` from the initial HTML. The shared shell
consumes the preload as soon as it hydrates and starts a music prefetch one second
later. Hover, keyboard focus, and touch can also start either prefetch.
The scheduled music request is skipped for Save-Data and 2G connections.
The first three review posters and the music hero/first three album covers are
warmed. The browser loads other posters lazily and selects the same responsive
poster source as the page.

`lib/browser-resource.ts` shares completed results and in-flight requests across
client navigation. `useSyncExternalStore` supplies a stable empty server snapshot
for static export/hydration, then restores the browser snapshot. No API data is
stored in module state during server rendering. This small cache needs no new
package or infrastructure binding.

| Data | Client freshness | Session snapshot retention | Refresh |
| --- | --- | --- | --- |
| Music dashboard | 30 seconds from the ListenBrainz dashboard fetch | 15 minutes | Every 30 seconds while music is mounted and visible; stale mount/focus/resume |
| Reviews | 5 minutes | 24 hours | Stale mount/focus/resume; no polling |

Fresh snapshots suppress navigation requests. Stale snapshots display immediately
while a request runs. API errors preserve the last successful result and allow
retry after a five-second cooldown. Mounted, visible pages automatically retry
failed requests when the cooldown expires, including reviews (which have no
polling interval). Retry timers are removed on unmount; hidden tabs defer retries
until visibility resumes. A failed/expired music snapshot does not
present a cached track as live. The live indicator expires even while a slow
refresh is pending. Session persistence is best effort, schema checked, versioned,
and bounded by age; memory caching works when storage is blocked.

Music polling forces revalidation rather than checking freshness at each interval:
a slow previous response must not cause every other 30-second tick to be skipped.
Concurrent requests still share one promise. Leaving the music page removes its
polling interval. Hidden pages skip requests and refresh stale data on resume.

The Pages Function requests ListenBrainz's playing-now, recent listens, and
monthly artist and album rankings in parallel. Upstream requests time out after
eight seconds and client requests after 15 seconds. A 204 from either
statistics endpoint represents uncalculated statistics. Other upstream errors
or malformed payloads trigger the full Neon backup for the configured account
with the original timestamp and live playback disabled.

The public music URL is stable and responses require browser revalidation.
The shared browser resource controls freshness. The ListenBrainz cutover uses
the `portfolio-music-v2` session storage key and a provider-specific Neon key
to prevent the previous provider's cached dashboard from appearing.

The public Reviews function stores successful responses in the Cloudflare
Cache API for 60 seconds per data center. Cache misses and cache outages fall
back to Neon. The `Server-Timing` response header reports a cache hit or the
time spent on the database request, and `X-Reviews-Fetched-At` preserves the age
of cached results across layers. The first visit to an uncached data center still
needs a database request. The Reviews placeholder only becomes visible after
180 ms, so fast requests and restored sessions can render without a loading flash.

## Validation

Unit tests cover prefetch/mount deduplication, persistence restoration/expiry,
blocked storage, failure preservation/retry, force polling, and ListenBrainz
payload mapping and upstream failure behavior. Browser checks should cover:

1. Throttle the network; load home and confirm music/review requests start before
   navigation. Navigate during the request and after it finishes; neither should
   start a duplicate API request.
2. Switch repeatedly between music and reviews, then reload music. Fresh results
   should render without another music request.
3. Keep music visible for two polling ticks. Data should update without a skeleton.
4. Fail the next refresh. Previous content should remain and live status expire.
5. Hide the browser tab, wait, and return: no hidden polling requests; stale data
   refreshes on return. Navigate away: no recurring music requests.
6. Test an empty session/direct load, unavailable APIs, and blocked sessionStorage.
