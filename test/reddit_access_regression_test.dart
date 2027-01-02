import 'dart:convert';
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modmail_repository.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modqueue_repository.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_client.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_provider.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_service.dart';
import 'package:reddit_moderator_toolset/features/modqueue/modqueue_screen.dart';
import 'package:reddit_moderator_toolset/features/modmail/modmail_screen.dart';
import 'package:reddit_moderator_toolset/main.dart';

class _FixtureAuth extends AuthService {
  _FixtureAuth(this.token);
  String? token;
  @override
  Future<String?> getAccessToken() async => token;
  @override
  Future<void> signIn() async {
    token = 'fixture-token';
  }

  @override
  Future<void> signOut() async {
    token = null;
  }
}

void main() {
  test(
    'missing authentication is never a confirmed empty queue or inbox',
    () async {
      var calls = 0;
      final mock = MockClient((_) async {
        calls++;
        return http.Response('unexpected', 500);
      });
      final container = ProviderContainer(
        overrides: [
          authStateProvider.overrideWith((ref) async => null),
          redditClientProvider.overrideWith(
            (ref) => RedditClient(httpClient: mock),
          ),
          modmailClientProvider.overrideWith(
            (ref) => ModmailClient(httpClient: mock),
          ),
        ],
      );
      addTearDown(container.dispose);
      await expectLater(
        container.read(modqueueProvider.future),
        throwsA(isA<Exception>()),
      );
      await expectLater(
        container.read(modmailInboxProvider.future),
        throwsA(isA<Exception>()),
      );
      expect(calls, 0);
    },
  );

  test('200 error-shaped modmail is not an empty inbox', () async {
    final mock = MockClient(
      (_) async => http.Response(
        json.encode({'message': 'Forbidden', 'error': 403}),
        200,
      ),
    );
    await expectLater(
      ModmailClient(httpClient: mock).fetchInbox(accessToken: 'fixture'),
      throwsA(isA<Exception>()),
    );
  });

  testWidgets('sign-in refreshes auth state and routes to home', (
    tester,
  ) async {
    final auth = _FixtureAuth(null);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [authServiceProvider.overrideWith((ref) => auth)],
        child: const MyApp(),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Sign In with Reddit'), findsOneWidget);
    await tester.tap(find.text('Sign In with Reddit'));
    await tester.pumpAndSettle();
    expect(find.text('Welcome!'), findsOneWidget);
  });

  testWidgets('sign-out clears cached auth state and routes to sign-in', (
    tester,
  ) async {
    final auth = _FixtureAuth('fixture-token');
    await tester.pumpWidget(
      ProviderScope(
        overrides: [authServiceProvider.overrideWith((ref) => auth)],
        child: const MyApp(),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Welcome!'), findsOneWidget);
    await tester.tap(find.byIcon(Icons.logout));
    await tester.pumpAndSettle();
    expect(find.text('Sign In with Reddit'), findsOneWidget);
  });

  testWidgets('blank stored access token does not authenticate the router', (
    tester,
  ) async {
    final auth = _FixtureAuth('   ');
    await tester.pumpWidget(
      ProviderScope(
        overrides: [authServiceProvider.overrideWith((ref) => auth)],
        child: const MyApp(),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Sign In with Reddit'), findsOneWidget);
  });

  testWidgets(
    '403 queue response explains access instead of claiming empty data',
    (tester) async {
      var calls = 0;
      final mock = MockClient((_) async {
        calls++;
        return http.Response('PRIVATE_RESPONSE_FIXTURE', 403);
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authStateProvider.overrideWith((ref) async => 'fixture-token'),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(httpClient: mock),
            ),
          ],
          child: const MaterialApp(home: ModqueueScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Reddit access is unavailable'), findsOneWidget);
      expect(find.textContaining('PRIVATE_RESPONSE_FIXTURE'), findsNothing);
      expect(find.text('No items'), findsNothing);
      expect(calls, 1);
    },
  );

  testWidgets(
    'rate-limited modmail has no immediate auto retry or empty claim',
    (tester) async {
      var calls = 0;
      final mock = MockClient((_) async {
        calls++;
        return http.Response('PRIVATE_RESPONSE_FIXTURE', 429);
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authStateProvider.overrideWith((ref) async => 'fixture-token'),
            modmailClientProvider.overrideWith(
              (ref) => ModmailClient(httpClient: mock),
            ),
          ],
          child: const MaterialApp(home: ModmailScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Reddit is rate limiting requests'), findsOneWidget);
      expect(find.text('No conversations'), findsNothing);
      expect(find.text('Try again'), findsNothing);
      expect(calls, 1);
    },
  );

  testWidgets(
    'home opens actual queue; explicit retry recovers a temporary failure',
    (tester) async {
      var queueCalls = 0;
      final auth = _FixtureAuth('fixture-token');
      final queue = MockClient((req) async {
        queueCalls++;
        expect(req.headers['Authorization'], 'Bearer fixture-token');
        if (queueCalls == 1) return http.Response('not shown', 503);
        return http.Response(
          jsonEncode({
            'data': {
              'children': [
                {
                  'data': {'title': 'Recovered item'},
                },
              ],
            },
          }),
          200,
        );
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authServiceProvider.overrideWith((ref) => auth),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(httpClient: queue),
            ),
          ],
          child: const MyApp(),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Mod Queue'));
      await tester.pumpAndSettle();
      expect(find.text('Reddit is temporarily unavailable'), findsOneWidget);
      expect(queueCalls, 1);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(find.text('Recovered item'), findsOneWidget);
      expect(queueCalls, 2);
    },
  );

  testWidgets(
    'home opens actual modmail; structurally empty response remains usable',
    (tester) async {
      final auth = _FixtureAuth('fixture-token');
      var calls = 0;
      final mail = MockClient((req) async {
        calls++;
        expect(req.headers['Authorization'], 'Bearer fixture-token');
        return http.Response('{"conversationIds":[],"conversations":{}}', 200);
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authServiceProvider.overrideWith((ref) => auth),
            modmailClientProvider.overrideWith(
              (ref) => ModmailClient(httpClient: mail),
            ),
          ],
          child: const MyApp(),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Modmail'));
      await tester.pumpAndSettle();
      expect(find.text('No conversations returned'), findsOneWidget);
      expect(calls, 1);
    },
  );

  testWidgets(
    'sign-out then sign-in does not reuse the old cached credential in queue',
    (tester) async {
      final auth = _FixtureAuth('old-fixture-token');
      final seen = <String?>[];
      final queue = MockClient((req) async {
        seen.add(req.headers['Authorization']);
        return http.Response('{"data":{"children":[],"after":null}}', 200);
      });
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authServiceProvider.overrideWith((ref) => auth),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(httpClient: queue),
            ),
          ],
          child: const MyApp(),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Mod Queue'));
      await tester.pumpAndSettle();
      expect(seen, ['Bearer old-fixture-token']);
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.logout));
      await tester.pumpAndSettle();
      expect(find.text('Sign In with Reddit'), findsOneWidget);
      await tester.tap(find.text('Sign In with Reddit'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Mod Queue'));
      await tester.pumpAndSettle();
      expect(seen, ['Bearer old-fixture-token', 'Bearer fixture-token']);
    },
  );

  test(
    'session transition does not lend stale bearer to a new read or allow competing sign-in',
    () async {
      final auth = _DelayedAuth('old-fixture-token');
      var calls = 0;
      final mock = MockClient((_) async {
        calls++;
        return http.Response('unexpected', 500);
      });
      final container = ProviderContainer(
        overrides: [
          authServiceProvider.overrideWith((ref) => auth),
          redditClientProvider.overrideWith(
            (ref) => RedditClient(httpClient: mock),
          ),
        ],
      );
      addTearDown(container.dispose);
      expect(
        await container.read(authStateProvider.future),
        'old-fixture-token',
      );
      final pending = container.read(authActionsProvider).signOut();
      expect(container.read(authBusyProvider), isTrue);
      expect(await container.read(authStateProvider.future), isNull);
      await expectLater(
        container.read(modqueueProvider.future),
        throwsA(isA<Exception>()),
      );
      expect(calls, 0);
      await container.read(authActionsProvider).signIn();
      expect(auth.signInCalls, 0);
      auth.finishSignOut.complete();
      await pending;
      expect(container.read(authBusyProvider), isFalse);
      expect(await container.read(authStateProvider.future), isNull);
    },
  );

  testWidgets('duplicate sign-ins cannot start concurrent authorization', (
    tester,
  ) async {
    final auth = _DelayedSignIn();
    await tester.pumpWidget(
      ProviderScope(
        overrides: [authServiceProvider.overrideWith((ref) => auth)],
        child: const MyApp(),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign In with Reddit'));
    await tester.pumpAndSettle();
    final button = tester.widget<ElevatedButton>(find.byType(ElevatedButton));
    expect(button.onPressed, isNull);
    expect(auth.calls, 1);
    auth.finish.complete();
    await tester.pumpAndSettle();
    expect(find.text('Welcome!'), findsOneWidget);
  });
}

class _DelayedAuth extends _FixtureAuth {
  _DelayedAuth(super.token);
  final finishSignOut = Completer<void>();
  int signInCalls = 0;

  @override
  Future<void> signOut() async {
    await finishSignOut.future;
    token = null;
  }

  @override
  Future<void> signIn() async {
    signInCalls++;
    await super.signIn();
  }
}

class _DelayedSignIn extends _FixtureAuth {
  _DelayedSignIn() : super(null);
  final finish = Completer<void>();
  int calls = 0;
  @override
  Future<void> signIn() async {
    calls++;
    await finish.future;
    token = 'fixture-token';
  }
}
