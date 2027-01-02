import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:reddit_moderator_toolset/features/shared/reddit_load_problem.dart';
import 'package:reddit_moderator_toolset/features/shared/reddit_listing_notice.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modmail_repository.dart';

class ModmailScreen extends ConsumerWidget {
  const ModmailScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final inbox = ref.watch(modmailInboxProvider);
    return Scaffold(
      appBar: AppBar(title: const Text('Modmail')),
      body: inbox.when(
        skipLoadingOnRefresh: false,
        data: (items) {
          if (items.isEmpty) {
            return const Center(
              child: SingleChildScrollView(
                child: RedditListingNotice(
                  emptyTitle: 'No conversations returned',
                ),
              ),
            );
          }
          return ListView.builder(
            itemCount: items.length + 1,
            itemBuilder: (context, i) {
              if (i == 0) return const RedditListingNotice();
              final m = items[i - 1];
              final subject = (m['subject'] ?? m['id'] ?? 'Conversation')
                  .toString();
              return ListTile(title: Text(subject));
            },
          );
        },
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (e, st) => RedditLoadProblem(
          error: e,
          onRetry: () => ref.invalidate(modmailInboxProvider),
        ),
      ),
    );
  }
}
