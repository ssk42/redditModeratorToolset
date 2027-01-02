import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_provider.dart';

class HomeScreen extends ConsumerWidget {
  const HomeScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final busy = ref.watch(authBusyProvider);
    return Scaffold(
      appBar: AppBar(
        title: const Text('Home'),
        actions: [
          IconButton(
            icon: const Icon(Icons.logout),
            tooltip: 'Sign out',
            onPressed: busy
                ? null
                : () async {
                    try {
                      await ref.read(authActionsProvider).signOut();
                    } catch (_) {
                      if (context.mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(
                            content: Text('Sign-out did not complete.'),
                          ),
                        );
                      }
                    }
                  },
          ),
        ],
      ),
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('Welcome!'),
              const SizedBox(height: 24),
              FilledButton.icon(
                onPressed: busy ? null : () => context.push('/modqueue'),
                icon: const Icon(Icons.inbox_outlined),
                label: const Text('Mod Queue'),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: busy ? null : () => context.push('/modmail'),
                icon: const Icon(Icons.mail_outline),
                label: const Text('Modmail'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
