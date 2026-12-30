import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_appauth/flutter_appauth.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_service.dart';

class _FakeAppAuth extends FlutterAppAuth {
  _FakeAppAuth();
  int calls = 0;
  @override
  Future<AuthorizationTokenResponse?> authorizeAndExchangeCode(
    AuthorizationTokenRequest request,
  ) async {
    calls++;
    // Return null to simulate user cancel or no response; ensures no crash
    return null;
  }
}

class _MemoryStorage extends FlutterSecureStorage {
  final Map<String, String> _m = {};
  _MemoryStorage();
  @override
  Future<void> write({
    required String key,
    String? value,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    if (value == null) {
      _m.remove(key);
    } else {
      _m[key] = value;
    }
  }

  @override
  Future<String?> read({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    return _m[key];
  }

  @override
  Future<void> delete({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    _m.remove(key);
  }
}

void main() {
  test('AuthService signIn completes without error when canceled', () async {
    final auth = AuthService(
      appAuth: _FakeAppAuth(),
      secureStorage: _MemoryStorage(),
      clientId: 'fixture-client',
    );
    await auth.signIn();
    expect(await auth.getAccessToken(), isNull);
  });

  test('AuthService signOut clears tokens', () async {
    final storage = _MemoryStorage();
    final auth = AuthService(
      appAuth: _FakeAppAuth(),
      secureStorage: storage,
      clientId: 'fixture-client',
    );
    await auth.signIn();
    await auth.signOut();
    expect(await auth.getAccessToken(), isNull);
  });

  test('placeholder client does not start an external authorization', () async {
    final app = _FakeAppAuth();
    final auth = AuthService(
      appAuth: app,
      secureStorage: _MemoryStorage(),
      clientId: 'CHANGE_ME_CLIENT_ID',
    );
    await expectLater(
      auth.signIn(),
      throwsA(
        isA<AuthSignInException>().having(
          (e) => e.configurationMissing,
          'configuration missing',
          isTrue,
        ),
      ),
    );
    expect(app.calls, 0);
  });

  test('provider failures are sanitized and do not write a token', () async {
    final auth = AuthService(
      appAuth: _FailingAppAuth(),
      secureStorage: _MemoryStorage(),
      clientId: 'fixture-client',
    );
    try {
      await auth.signIn();
      fail('Expected failure');
    } on AuthSignInException catch (error) {
      expect(error.toString(), isNot(contains('PRIVATE')));
      expect(error.configurationMissing, isFalse);
    }
    expect(await auth.getAccessToken(), isNull);
  });

  test(
    'successful fake authorization writes usable token and sign-out clears it',
    () async {
      final auth = AuthService(
        appAuth: _SuccessfulAppAuth(),
        secureStorage: _MemoryStorage(),
        clientId: 'fixture-client',
      );
      await auth.signIn();
      expect(await auth.getAccessToken(), 'fixture-token');
      await auth.signOut();
      expect(await auth.getAccessToken(), isNull);
    },
  );
  test(
    'failed individual secure deletion still attempts all sign-out keys',
    () async {
      final storage = _PartlyFailingStorage();
      final auth = AuthService(
        appAuth: _SuccessfulAppAuth(),
        secureStorage: storage,
        clientId: 'fixture-client',
      );
      await auth.signIn();
      await expectLater(auth.signOut(), throwsA(isA<AuthSignOutException>()));
      expect(storage.attempts, ['access_token', 'refresh_token', 'id_token']);
      expect(await auth.getAccessToken(), isNull);
    },
  );
}

class _FailingAppAuth extends FlutterAppAuth {
  @override
  Future<AuthorizationTokenResponse?> authorizeAndExchangeCode(
    AuthorizationTokenRequest request,
  ) async {
    throw Exception('PRIVATE provider detail fixture');
  }
}

class _SuccessfulAppAuth extends FlutterAppAuth {
  @override
  Future<AuthorizationTokenResponse?> authorizeAndExchangeCode(
    AuthorizationTokenRequest request,
  ) async {
    return AuthorizationTokenResponse(
      'fixture-token',
      'fixture-refresh',
      null,
      null,
      'bearer',
      null,
      null,
      null,
    );
  }
}

class _PartlyFailingStorage extends _MemoryStorage {
  final attempts = <String>[];
  @override
  Future<void> delete({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    attempts.add(key);
    if (key == 'refresh_token') throw Exception('PRIVATE cleanup detail');
    await super.delete(key: key);
  }
}
