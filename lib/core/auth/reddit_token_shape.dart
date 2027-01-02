/// Reject missing or malformed bearer text without attempting to validate
/// whether Reddit has granted access. Only a successful approved API response
/// establishes actual access.
bool isRedditBearerToken(String? token) =>
    token != null &&
    token.isNotEmpty &&
    token.codeUnits.every((c) => c > 0x20 && c < 0x7f);
