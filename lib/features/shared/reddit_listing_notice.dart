import 'package:flutter/material.dart';

/// A one-response native view is not an authoritative queue/inbox snapshot.
/// This informational notice is shared by both moderator surfaces.
class RedditListingNotice extends StatelessWidget {
  const RedditListingNotice({super.key, this.emptyTitle});

  final String? emptyTitle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (emptyTitle != null) ...[
            Text(
              emptyTitle!,
              style: theme.textTheme.titleMedium,
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 8),
          ],
          Text(
            'Only this response is shown; full coverage is not verified.',
            style: theme.textTheme.bodySmall,
            textAlign: TextAlign.center,
          ),
        ],
      ),
    );
  }
}
