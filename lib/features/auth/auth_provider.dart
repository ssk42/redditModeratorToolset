import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:reddit_moderator_toolset/core/auth/reddit_token_shape.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_service.dart';

final authServiceProvider = Provider<AuthService>((ref) {
  return AuthService();
});

final authBusyProvider = StateProvider<bool>((ref) => false);

final authStateProvider = FutureProvider<String?>((ref) async {
  // Do not lend an old cached bearer to a new queue request while a session
  // transition is in flight.
  if (ref.watch(authBusyProvider)) return null;
  final authService = ref.watch(authServiceProvider);
  final token = await authService.getAccessToken();
  return isRedditBearerToken(token) ? token : null;
});

// Keep actions in the provider's lifetime, rather than relying on a screen
// still being mounted after an external sign-in round trip.
class AuthActions {
  AuthActions(this._authService, this._busy, this._refresh);
  final AuthService _authService;
  final StateController<bool> _busy;
  final void Function() _refresh;

  Future<void> _run(Future<void> Function() operation) async {
    if (_busy.state) return;
    _busy.state = true;
    try {
      await operation();
    } finally {
      _busy.state = false;
      _refresh();
    }
  }

  Future<void> signIn() => _run(_authService.signIn);
  Future<void> signOut() => _run(_authService.signOut);
}

final authActionsProvider = Provider<AuthActions>((ref) {
  return AuthActions(
    ref.watch(authServiceProvider),
    ref.read(authBusyProvider.notifier),
    () {
      ref.invalidate(authStateProvider);
    },
  );
});
