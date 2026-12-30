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
