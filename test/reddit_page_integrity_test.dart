import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modmail_repository.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modqueue_repository.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_client.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_provider.dart';
import 'package:reddit_moderator_toolset/features/modmail/modmail_screen.dart';
import 'package:reddit_moderator_toolset/features/modqueue/modqueue_screen.dart';

const _token = 'fixture-token';
const _pageNotice =
    'Only this response is shown; full coverage is not verified.';
final _invalid = isA<RedditApiException>().having(
  (e) => e.failure,
  'failure',
  RedditApiFailure.invalidResponse,
);
MockClient _response(Object body) =>
    MockClient((_) async => http.Response(jsonEncode(body), 200));

void main() {
  test(
    'queue cannot claim empty when a next cursor exists or is absent',
    () async {
      for (final data in [
        {'children': [], 'after': 't3_next'},
        {'children': []},
        {'children': [], 'after': ''},
        {'children': [], 'after': 7},
        {'children': [], 'after': 't3_next\n'},
        {'children': [], 'after': null, 'dist': 1},
      ]) {
        await expectLater(
          RedditClient(
            httpClient: _response({'data': data}),
          ).fetchModqueue(accessToken: _token),
          throwsA(_invalid),
        );
      }
    },
  );

  test(
    'queue rejects contradictory count, malformed cursor and duplicate known thing IDs',
    () async {
      final row = {
        'kind': 't3',
        'data': {'name': 't3_seed', 'title': 'Synthetic'},
      };
      for (final data in [
        {
          'children': [row],
          'after': null,
          'dist': 0,
        },
        {
          'children': [row],
          'after': {'key': 'bad'},
        },
        {
          'children': [row, row],
          'after': null,
        },
        {
          'children': [
            {
              'kind': 't5',
              'data': {'name': 't5_wrong'},
            },
          ],
          'after': null,
        },
      ]) {
        await expectLater(
          RedditClient(
            httpClient: _response({'data': data}),
          ).fetchModqueue(accessToken: _token),
          throwsA(_invalid),
        );
      }
    },
  );

  test('mail must reconcile ordered IDs with exact conversation map', () async {
    for (final body in [
      {
        'conversations': {},
        'conversationIds': ['seed'],
      },
      {'conversations': {}, 'conversationIds': null},
      {'conversations': {}},
      {
        'conversations': {'seed': {}},
      },
      {
        'conversations': {'seed': {}},
        'conversationIds': [],
      },
      {
        'conversations': {'seed': {}},
        'conversationIds': ['seed', 'seed'],
      },
      {
        'conversations': {'seed': {}},
        'conversationIds': ['other'],
      },
      {
        'conversations': {'seed': {}, 'extra': {}},
        'conversationIds': ['seed'],
      },
      {
        'conversations': {'seed': {}},
        'conversationIds': [7],
      },
      {
        'conversations': {'mail/other': {}},
        'conversationIds': ['mail/other'],
      },
      {
        'conversations': {
          'seed': {'id': 'wrong'},
        },
        'conversationIds': ['seed'],
      },
    ]) {
      await expectLater(
        ModmailClient(
          httpClient: _response(body),
        ).fetchInbox(accessToken: _token),
        throwsA(_invalid),
      );
    }
  });

  test('mail respects server order, not JSON map insertion order', () async {
    final results = await ModmailClient(
      httpClient: _response({
        'conversations': {
          'first': {'subject': 'First'},
          'second': {'subject': 'Second'},
        },
        'conversationIds': ['second', 'first'],
      }),
    ).fetchInbox(accessToken: _token);
    expect(results.map((row) => row['id']), ['second', 'first']);
  });

  testWidgets('ambiguous empty queue renders an error, not empty UI', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          authStateProvider.overrideWith((ref) async => _token),
          redditClientProvider.overrideWith(
            (ref) => RedditClient(
              httpClient: _response({
                'data': {'children': [], 'after': 't3_next'},
              }),
            ),
          ),
        ],
        child: const MaterialApp(home: ModqueueScreen()),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Unexpected Reddit response'), findsOneWidget);
    expect(find.text('No items'), findsNothing);
    expect(find.text('No items returned'), findsNothing);
  });

  testWidgets('ambiguous empty mail renders an error, not empty UI', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          authStateProvider.overrideWith((ref) async => _token),
          modmailClientProvider.overrideWith(
            (ref) => ModmailClient(
              httpClient: _response({
                'conversations': {},
                'conversationIds': ['seed'],
              }),
            ),
          ),
        ],
        child: const MaterialApp(home: ModmailScreen()),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Unexpected Reddit response'), findsOneWidget);
    expect(find.text('No conversations'), findsNothing);
    expect(find.text('No conversations returned'), findsNothing);
  });

  testWidgets(
    'explicit terminal empty queue is labeled one response, not a full queue',
    (tester) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authStateProvider.overrideWith((ref) async => _token),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(
                httpClient: _response({
                  'data': {'children': [], 'after': null, 'dist': 0},
                }),
              ),
            ),
          ],
          child: const MaterialApp(home: ModqueueScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('No items returned'), findsOneWidget);
      expect(find.text(_pageNotice), findsOneWidget);
    },
  );

  testWidgets('explicit empty mail map and IDs are labeled one response', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          authStateProvider.overrideWith((ref) async => _token),
          modmailClientProvider.overrideWith(
            (ref) => ModmailClient(
              httpClient: _response({
                'conversations': {},
                'conversationIds': [],
              }),
            ),
          ),
        ],
        child: const MaterialApp(home: ModmailScreen()),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('No conversations returned'), findsOneWidget);
    expect(find.text(_pageNotice), findsOneWidget);
  });

  testWidgets(
    'a visible queue item with continuation is a limited response, not a total',
    (tester) async {
      var calls = 0;
      final mock = MockClient((_) async {
        calls++;
        return http.Response(
          '{"data":{"children":[{"kind":"t3","data":{"name":"t3_seed","title":"Synthetic item"}}],"after":"t3_seed"}}',
          200,
        );
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authStateProvider.overrideWith((ref) async => _token),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(httpClient: mock),
            ),
          ],
          child: const MaterialApp(home: ModqueueScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Synthetic item'), findsOneWidget);
      expect(find.text(_pageNotice), findsOneWidget);
      expect(calls, 1);
    },
  );
}
