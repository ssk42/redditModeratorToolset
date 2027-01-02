import 'package:flutter/material.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';

class RedditLoadProblem extends StatelessWidget {
  const RedditLoadProblem({
    super.key,
    required this.error,
    required this.onRetry,
  });

  final Object error;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final failure = switch (error) {
      RedditApiException e => e.failure,
      _ => RedditApiFailure.temporary,
    };
    final (title, detail, retry) = switch (failure) {
      RedditApiFailure.signInRequired => (
        'Reddit sign-in required',
        'Your Reddit session is unavailable or expired. Go back, sign out, then sign in again.',
        false,
      ),
      RedditApiFailure.accessDenied => (
        'Reddit access is unavailable',
        'Reddit denied the request. Check your moderator permissions and whether the app has approved Reddit Data API access.',
        false,
      ),
      RedditApiFailure.rateLimited => (
        'Reddit is rate limiting requests',
        'Wait before opening this view again. No automatic retry was started.',
        false,
      ),
      RedditApiFailure.temporary => (
        'Reddit is temporarily unavailable',
        'The request did not complete. Your queue or inbox could not be verified.',
        true,
      ),
      RedditApiFailure.invalidResponse => (
        'Unexpected Reddit response',
        'The queue or inbox could not be verified. It may not be empty.',
        true,
      ),
      RedditApiFailure.unavailable => (
        'Reddit request unavailable',
        'The request did not succeed. Check the app’s access before trying again.',
        false,
      ),
    };
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Semantics(
          liveRegion: true,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                title,
                style: Theme.of(context).textTheme.titleLarge,
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(detail, textAlign: TextAlign.center),
              if (retry) ...[
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: onRetry,
                  child: const Text('Try again'),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
