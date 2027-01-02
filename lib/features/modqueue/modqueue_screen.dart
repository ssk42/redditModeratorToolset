import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:reddit_moderator_toolset/features/shared/reddit_load_problem.dart';
import 'package:reddit_moderator_toolset/features/shared/reddit_listing_notice.dart';
import 'package:reddit_moderator_toolset/data/reddit_api/modqueue_repository.dart';

class ModqueueScreen extends ConsumerWidget {
  const ModqueueScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final modqueue = ref.watch(modqueueProvider);
    return Scaffold(
      appBar: AppBar(title: const Text('Mod Queue')),
      body: modqueue.when(
        skipLoadingOnRefresh: false,
        data: (items) {
          if (items.isEmpty) {
            return const Center(
              child: SingleChildScrollView(
                child: RedditListingNotice(emptyTitle: 'No items returned'),
              ),
            );
          }
          return ListView.builder(
            itemCount: items.length + 1,
            itemBuilder: (context, i) {
              if (i == 0) return const RedditListingNotice();
              final data = items[i - 1]['data'] as Map<String, dynamic>?;
              final title =
                  data?['title']?.toString() ??
                  data?['subject']?.toString() ??
                  'Item';
              return ListTile(title: Text(title));
            },
          );
        },
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (e, st) => RedditLoadProblem(
          error: e,
          onRetry: () => ref.invalidate(modqueueProvider),
        ),
      ),
    );
  }
}
