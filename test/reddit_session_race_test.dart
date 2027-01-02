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
import 'package:reddit_moderator_toolset/features/modmail/modmail_screen.dart';
import 'package:reddit_moderator_toolset/features/modqueue/modqueue_screen.dart';

class _DelayedStorage extends AuthService {
  final first = Completer<String?>();
  String? current = 'old-fixture-token';
  int reads = 0;

  @override
  Future<String?> getAccessToken() async {
    reads++;
    if (reads == 1) return first.future;
    return current;
  }

  @override
  Future<void> signOut() async {
    current = null;
  }
}

class _FixtureAuth extends AuthService {
  String? token = 'old-fixture-token';
  @override
  Future<String?> getAccessToken() async => token;
  @override
  Future<void> signOut() async => token = null;
  @override
  Future<void> signIn() async => token = 'new-fixture-token';
}

void main() {
  test(
    'a late secure-storage read cannot start queue or mail requests after sign-out',
    () async {
      final auth = _DelayedStorage();
      final requests = <String?>[];
      final mock = MockClient((request) async {
        requests.add(request.headers['Authorization']);
        return http.Response('unexpected', 500);
      });
      final container = ProviderContainer(
        overrides: [
          authServiceProvider.overrideWith((ref) => auth),
          redditClientProvider.overrideWith(
            (ref) => RedditClient(httpClient: mock),
          ),
          modmailClientProvider.overrideWith(
            (ref) => ModmailClient(httpClient: mock),
          ),
        ],
      );
      addTearDown(container.dispose);
      final queue = container.listen(
        modqueueProvider,
        (_, __) {},
        fireImmediately: true,
      );
      final mail = container.listen(
        modmailInboxProvider,
        (_, __) {},
        fireImmediately: true,
      );
      addTearDown(queue.close);
      addTearDown(mail.close);
      await Future<void>.delayed(Duration.zero);
      expect(auth.reads, 1);
      await container.read(authActionsProvider).signOut();
      expect(await container.read(authStateProvider.future), isNull);
      auth.first.complete('old-fixture-token');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(requests, isEmpty);
      expect(container.read(modqueueProvider).hasError, isTrue);
      expect(container.read(modmailInboxProvider).hasError, isTrue);
    },
  );

  for (final kind in ['queue', 'mail']) {
    testWidgets(
      '$kind late old-account response never becomes visible after sign-out and sign-in',
      (tester) async {
        final auth = _FixtureAuth();
        final oldResponse = Completer<http.Response>();
        final credentials = <String?>[];
        final mock = MockClient((request) async {
          final token = request.headers['Authorization'];
          credentials.add(token);
          if (token == 'Bearer old-fixture-token') return oldResponse.future;
          if (token == 'Bearer new-fixture-token') {
            return http.Response(
              kind == 'queue'
                  ? '{"data":{"after":null,"children":[{"data":{"title":"NEW_ACCOUNT_FIXTURE"}}]}}'
                  : '{"conversationIds":["new"],"conversations":{"new":{"subject":"NEW_ACCOUNT_FIXTURE"}}}',
              200,
            );
          }
          return http.Response('unexpected', 500);
        });
        final container = ProviderContainer(
          overrides: [
            authServiceProvider.overrideWith((ref) => auth),
            redditClientProvider.overrideWith(
              (ref) => RedditClient(httpClient: mock),
            ),
            modmailClientProvider.overrideWith(
              (ref) => ModmailClient(httpClient: mock),
            ),
          ],
        );
        addTearDown(container.dispose);
        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              home: kind == 'queue'
                  ? const ModqueueScreen()
                  : const ModmailScreen(),
            ),
          ),
        );
        await tester.pump();
        await tester.pump();
        expect(credentials, ['Bearer old-fixture-token']);
        await container.read(authActionsProvider).signOut();
        await tester.pumpAndSettle();
        expect(find.text('Reddit sign-in required'), findsOneWidget);
        await container.read(authActionsProvider).signIn();
        await tester.pumpAndSettle();
        expect(find.text('NEW_ACCOUNT_FIXTURE'), findsOneWidget);
        oldResponse.complete(
          http.Response(
            kind == 'queue'
                ? '{"data":{"after":null,"children":[{"data":{"title":"OLD_ACCOUNT_PRIVATE"}}]}}'
                : '{"conversationIds":["old"],"conversations":{"old":{"subject":"OLD_ACCOUNT_PRIVATE"}}}',
            200,
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('OLD_ACCOUNT_PRIVATE'), findsNothing);
        expect(find.text('NEW_ACCOUNT_FIXTURE'), findsOneWidget);
        expect(credentials, [
          'Bearer old-fixture-token',
          'Bearer new-fixture-token',
        ]);
      },
    );
  }
}
