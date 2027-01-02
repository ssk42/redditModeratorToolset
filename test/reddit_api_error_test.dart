import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modmail_repository.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_client.dart';

Matcher failure(RedditApiFailure kind, [int? status]) =>
    isA<RedditApiException>()
        .having((e) => e.failure, 'failure', kind)
        .having((e) => e.statusCode, 'statusCode', status);

void main() {
  for (final (status, kind) in <(int, RedditApiFailure)>[
    (401, RedditApiFailure.signInRequired),
    (403, RedditApiFailure.accessDenied),
    (429, RedditApiFailure.rateLimited),
    (503, RedditApiFailure.temporary),
    (404, RedditApiFailure.unavailable),
    (302, RedditApiFailure.unavailable),
  ]) {
    test('HTTP $status is a typed, sanitized failure, not a retry', () async {
      var calls = 0;
      final client = MockClient((req) async {
        calls++;
        expect(req.method, 'GET');
        expect(req.followRedirects, isFalse);
        expect(req.headers['Authorization'], 'Bearer private_fixture_token');
        return http.Response(
          'SECRET_RESPONSE_SENTINEL',
          status,
          headers: {'location': 'https://example.invalid/'},
        );
      });
      final queue = RedditClient(httpClient: client);
      final mail = ModmailClient(httpClient: client);
      for (final read in [
        () => queue.fetchModqueue(accessToken: 'private_fixture_token'),
        () => mail.fetchInbox(accessToken: 'private_fixture_token'),
      ]) {
        try {
          await read();
          fail('Expected failure');
        } on RedditApiException catch (e) {
          expect(e, failure(kind, status));
          expect(e.toString(), isNot(contains('SECRET_RESPONSE_SENTINEL')));
          expect(e.toString(), isNot(contains('private_fixture_token')));
        }
      }
      expect(calls, 2); // one explicit call per source, no retry/redirect
    });
  }

  test('blank token is rejected locally, without any request', () async {
    final client = MockClient(
      (_) async => throw StateError('unexpected request'),
    );
    await expectLater(
      RedditClient(httpClient: client).fetchModqueue(accessToken: '  '),
      throwsA(failure(RedditApiFailure.signInRequired)),
    );
    await expectLater(
      ModmailClient(httpClient: client).fetchInbox(accessToken: ''),
      throwsA(failure(RedditApiFailure.signInRequired)),
    );
  });

  for (final body in [
    'not json',
    '[]',
    'null',
    '{}',
    '{"data":[]}',
    '{"data":{"children":null}}',
    '{"data":{"children":[{"data":{"title":"ok"}},7]}}',
    '{"data":{"children":[{"kind":"t3"}]}}',
    '{"error":403,"data":{"children":[]}}',
    '{"errors":[["bad"]],"data":{"children":[]}}',
  ]) {
    test(
      'malformed or error-shaped queue never returns partial/empty data: $body',
      () async {
        final client = MockClient((_) async => http.Response(body, 200));
        await expectLater(
          RedditClient(
            httpClient: client,
          ).fetchModqueue(accessToken: 'fixture'),
          throwsA(failure(RedditApiFailure.invalidResponse)),
        );
      },
    );
  }
  for (final body in [
    'not json',
    '[]',
    'null',
    '{}',
    '{"conversations":null}',
    '{"conversations":[]}',
    '{"conversations":{"a":7}}',
    '{"conversations":{"":{"subject":"bad"}}}',
    '{"conversations":{"a":{"id":"b","subject":"wrong"}}}',
    '{"error":403,"conversations":{}}',
  ]) {
    test(
      'malformed or error-shaped mail never returns partial/empty data: $body',
      () async {
        final client = MockClient((_) async => http.Response(body, 200));
        await expectLater(
          ModmailClient(httpClient: client).fetchInbox(accessToken: 'fixture'),
          throwsA(failure(RedditApiFailure.invalidResponse)),
        );
      },
    );
  }

  test('correctly shaped empty listings remain valid', () async {
    final client = MockClient(
      (req) async => http.Response(
        req.url.path.endsWith('modqueue')
            ? '{"data":{"children":[],"after":null}}'
            : '{"conversationIds":[],"conversations":{}}',
        200,
      ),
    );
    expect(
      await RedditClient(
        httpClient: client,
      ).fetchModqueue(accessToken: 'fixture'),
      isEmpty,
    );
    expect(
      await ModmailClient(
        httpClient: client,
      ).fetchInbox(accessToken: 'fixture'),
      isEmpty,
    );
  });

  test(
    'verified UTF-8 content and canonical modmail ID are preserved',
    () async {
      final client = MockClient(
        (req) async => http.Response.bytes(
          utf8.encode(
            req.url.path.endsWith('modqueue')
                ? jsonEncode({
                    'data': {
                      'children': [
                        {
                          'data': {'title': 'mañana 🌤'},
                        },
                      ],
                    },
                  })
                : jsonEncode({
                    'conversationIds': ['abc'],
                    'conversations': {
                      'abc': {'id': 'abc', 'subject': 'mañana 🌤'},
                    },
                  }),
          ),
          200,
        ),
      );
      final queue = await RedditClient(
        httpClient: client,
      ).fetchModqueue(accessToken: 'fixture');
      final mail = await ModmailClient(
        httpClient: client,
      ).fetchInbox(accessToken: 'fixture');
      expect(queue.single['data']['title'], 'mañana 🌤');
      expect(mail.single, {'id': 'abc', 'subject': 'mañana 🌤'});
    },
  );

  test(
    'invalid UTF-8 and oversized bodies are rejected without an empty claim',
    () async {
      for (final body in [
        Uint8List.fromList([0xff]),
        Uint8List(4 * 1024 * 1024 + 1),
      ]) {
        final client = MockClient((_) async => http.Response.bytes(body, 200));
        await expectLater(
          RedditClient(
            httpClient: client,
          ).fetchModqueue(accessToken: 'fixture'),
          throwsA(failure(RedditApiFailure.invalidResponse)),
        );
      }
    },
  );

  test(
    'network exceptions are not exposed to a user or used for retries',
    () async {
      var calls = 0;
      final client = MockClient((_) async {
        calls++;
        throw http.ClientException('PRIVATE transport error fixture');
      });
      try {
        await ModmailClient(
          httpClient: client,
        ).fetchInbox(accessToken: 'fixture');
        fail('Expected error');
      } on RedditApiException catch (e) {
        expect(e, failure(RedditApiFailure.temporary));
        expect(e.toString(), isNot(contains('PRIVATE')));
      }
      expect(calls, 1);
    },
  );

  test(
    'malformed bearer and unapproved origin never transmit a credential',
    () async {
      final client = MockClient(
        (_) async => throw StateError('unexpected request'),
      );
      await expectLater(
        RedditClient(
          httpClient: client,
        ).fetchModqueue(accessToken: 'bad\nvalue'),
        throwsA(failure(RedditApiFailure.signInRequired)),
      );
      for (final uri in [
        Uri.parse('http://oauth.reddit.com/r/all/about/modqueue'),
        Uri.parse('https://oauth.reddit.com.example.invalid/path'),
        Uri.parse('https://oauth.reddit.com:8443/path'),
        Uri.parse('https://user@oauth.reddit.com/path'),
      ]) {
        await expectLater(
          readRedditJson(client, endpoint: uri, accessToken: 'fixture'),
          throwsA(failure(RedditApiFailure.unavailable)),
        );
      }
    },
  );
}
