## OAuth2 PKCE Setup (Reddit)

1. Confirm that the existing installed OAuth app is registered and approved for this use case. See [Reddit app registration](https://developers.reddit.com/app-registration); Reddit begins removing unregistered Data API access January 12, 2027. A Devvit installation does not provide a native OAuth client credential. Do not create substitute clients to bypass access restrictions.
   - Redirect URI: `com.example.app:/` (or your custom scheme)
   - Scopes: `identity`, `modmail`, `modconfig`, `modposts`, `modflair`, `read`

2. Provide the registered client identifier and matching redirect URI at build/run time using Dart defines. The placeholder client ID is rejected before authorization:
   - `--dart-define=REDDIT_CLIENT_ID=your_client_id`
   - `--dart-define=REDDIT_REDIRECT_URI=your_scheme:/`

3. iOS setup:
   - Configure URL Types for the scheme in Xcode (Info tab) matching the redirect URI.

4. Android setup:
   - Add intent-filter for the scheme/host in `AndroidManifest.xml`.

5. Local run example:
```
flutter run -d macos \
  --dart-define=REDDIT_CLIENT_ID=abc123 \
  --dart-define=REDDIT_REDIRECT_URI=com.example.app:/
```


### Access errors

The native client distinguishes an unavailable session (401), denied access (403), rate limiting (429), temporary/network failure, and malformed success responses. A missing token or error-shaped response never claims an empty queue. No automatic retries or alternate API origins are attempted. Validate the actual approved scope before real sign-in; the regression tests use synthetic auth and HTTP fixtures only.

## One-response native moderation views

The native client has no new legacy endpoints or pagination calls. The queue
checks the documented Listing cursor and optional count; an empty page with
no explicit terminal cursor, a continuing cursor, duplicate known IDs or
contradictory count is unavailable rather than empty. Modmail reconciles
Reddit's ordered conversation IDs against the exact conversation map; missing,
extra, duplicate, malformed or mismatched entries are unavailable. Returned
rows follow the server ID order. Both views explicitly label a single response,
not a fully verified inbox. Synthetic widget tests cover late old-account
responses during sign-out/sign-in and a delayed secure-storage token read.
These are native hardening steps, not confirmation of Reddit access or a
replacement for the approved private Devvit playtest. See
[Reddit Listing documentation](https://www.reddit.com/dev/api/) and
[the SDK conversation response contract](https://developers.reddit.com/docs/api/redditapi/models/type-aliases/GetConversationsResponse).
