import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:reddit_moderator_toolset/core/auth/reddit_token_shape.dart';

enum RedditApiFailure {
  signInRequired,
  accessDenied,
  rateLimited,
  temporary,
  invalidResponse,
  unavailable,
}

/// A safe, typed failure. Never stores a token, response body, URL, or raw
/// transport exception; these errors can be shown in the native UI.
class RedditApiException implements Exception {
  const RedditApiException(this.failure, {this.statusCode});

  final RedditApiFailure failure;
  final int? statusCode;

  @override
  String toString() =>
      'RedditApiException(${failure.name}${statusCode == null ? '' : ', $statusCode'})';
}

const _maxJsonBytes = 4 * 1024 * 1024;
const _requestTimeout = Duration(seconds: 20);

RedditApiException _statusError(int code) {
  final failure = switch (code) {
    401 => RedditApiFailure.signInRequired,
    403 => RedditApiFailure.accessDenied,
    429 => RedditApiFailure.rateLimited,
    >= 500 && <= 599 => RedditApiFailure.temporary,
    _ => RedditApiFailure.unavailable,
  };
  return RedditApiException(failure, statusCode: code);
}

const invalidRedditResponse = RedditApiException(
  RedditApiFailure.invalidResponse,
);

/// Reads the existing configured endpoint once. An error, malformed success
/// envelope, or absent credential is never equivalent to an empty listing.
/// Do not follow redirects with a bearer credential or automatically retry.
Future<Map<String, dynamic>> readRedditJson(
  http.Client client, {
  required Uri endpoint,
  required String accessToken,
}) async {
  if (!isRedditBearerToken(accessToken)) {
    throw const RedditApiException(RedditApiFailure.signInRequired);
  }
  // This legacy adapter is intentionally limited to its existing official
  // origin. A future approved Devvit/external client needs a separate path.
  if (endpoint.scheme != 'https' ||
      endpoint.host != 'oauth.reddit.com' ||
      endpoint.port != 443 ||
      endpoint.userInfo.isNotEmpty ||
      endpoint.hasFragment) {
    throw const RedditApiException(RedditApiFailure.unavailable);
  }
  final request = http.Request('GET', endpoint)
    ..followRedirects = false
    ..headers.addAll({
      'Authorization': 'Bearer $accessToken',
      'User-Agent': 'modtoolset/0.1',
    });
  final elapsed = Stopwatch()..start();
  Duration remaining() {
    final time = _requestTimeout - elapsed.elapsed;
    if (time <= Duration.zero) {
      throw const RedditApiException(RedditApiFailure.temporary);
    }
    return time;
  }

  try {
    final response = await client.send(request).timeout(remaining());
    if (response.statusCode != 200 ||
        (response.contentLength ?? 0) > _maxJsonBytes) {
      // No reason to read or render an error/oversized body.
      try {
        unawaited(
          response.stream.listen(null).cancel().catchError((Object _) {}),
        );
      } catch (_) {
        // The known response outcome takes precedence over transport cleanup.
      }
      if (response.statusCode != 200) throw _statusError(response.statusCode);
      throw invalidRedditResponse;
    }
    final bytes = BytesBuilder(copy: false);
    final chunks = StreamIterator(response.stream);
    try {
      while (await chunks.moveNext().timeout(remaining())) {
        final chunk = chunks.current;
        if (bytes.length + chunk.length > _maxJsonBytes) {
          throw invalidRedditResponse;
        }
        bytes.add(chunk);
      }
    } finally {
      // Cancel a bounded read promptly without letting cleanup delay an
      // error or replace the already determined response outcome.
      unawaited(chunks.cancel().catchError((Object _) {}));
    }
    final Object? decoded;
    try {
      decoded = jsonDecode(utf8.decode(bytes.takeBytes()));
    } on FormatException {
      throw invalidRedditResponse;
    }
    if (decoded is! Map<String, dynamic>) throw invalidRedditResponse;
    final reportedError = decoded['error'];
    final errors = decoded['errors'];
    if ((reportedError != null &&
            reportedError != 0 &&
            reportedError != false &&
            reportedError != '') ||
        (errors != null && (errors is! List || errors.isNotEmpty))) {
      throw invalidRedditResponse;
    }
    return decoded;
  } on RedditApiException {
    rethrow;
  } on Exception {
    throw const RedditApiException(RedditApiFailure.temporary);
  }
}
