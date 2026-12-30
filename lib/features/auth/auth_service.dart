import 'package:flutter_appauth/flutter_appauth.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:reddit_moderator_toolset/core/auth/reddit_token_shape.dart';
import 'package:reddit_moderator_toolset/core/env/env.dart';

class AuthSignInException implements Exception {
  const AuthSignInException({this.configurationMissing = false});
  final bool configurationMissing;

  String get message => configurationMissing
      ? 'This build needs a configured Reddit client ID and redirect URI.'
      : 'Reddit sign-in did not complete.';

  @override
  String toString() => message;
}

class AuthSignOutException implements Exception {
  const AuthSignOutException();
  @override
  String toString() => 'Reddit sign-out did not complete.';
}

class AuthService {
  final FlutterAppAuth _appAuth;
  final FlutterSecureStorage _secureStorage;
  final String _clientId;
  final String _redirectUri;

  const AuthService({
    FlutterAppAuth? appAuth,
    FlutterSecureStorage? secureStorage,
    String clientId = Env.redditClientId,
    String redirectUri = Env.redditRedirectUri,
  }) : _clientId = clientId,
       _redirectUri = redirectUri,
       _appAuth = appAuth ?? const FlutterAppAuth(),
       _secureStorage = secureStorage ?? const FlutterSecureStorage();

  Future<void> signIn() async {
    final redirect = Uri.tryParse(_redirectUri);
    if (!isRedditBearerToken(_clientId) ||
        _clientId == 'CHANGE_ME_CLIENT_ID' ||
        redirect == null ||
        !redirect.hasScheme ||
        redirect.userInfo.isNotEmpty) {
      // Never open a Reddit authorization request with a placeholder ID.
      throw const AuthSignInException(configurationMissing: true);
    }
    try {
      final AuthorizationTokenResponse? result = await _appAuth
          .authorizeAndExchangeCode(
            AuthorizationTokenRequest(
              _clientId,
              _redirectUri,
              serviceConfiguration: const AuthorizationServiceConfiguration(
                authorizationEndpoint:
                    'https://www.reddit.com/api/v1/authorize.compact',
                tokenEndpoint: 'https://www.reddit.com/api/v1/access_token',
              ),
              scopes: ['identity', 'modmail', 'modqueue'],
            ),
          );

      if (result != null) {
        if (!isRedditBearerToken(result.accessToken)) {
          throw const AuthSignInException();
        }
        await _secureStorage.write(
          key: 'refresh_token',
          value: result.refreshToken,
        );
        await _secureStorage.write(key: 'id_token', value: result.idToken);
        // Write the access token last so a failed auxiliary write does not
        // authenticate a previously signed-out client.
        await _secureStorage.write(
          key: 'access_token',
          value: result.accessToken,
        );
      }
    } on AuthSignInException {
      rethrow;
    } catch (_) {
      // Do not print provider exceptions containing credentials or user data.
      throw const AuthSignInException();
    }
  }

  Future<void> signOut() async {
    // A partial cleanup must not prevent attempts to remove the other tokens.
    // Report a generic failure and refresh actual storage state afterward.
    var failed = false;
    for (final key in ['access_token', 'refresh_token', 'id_token']) {
      try {
        await _secureStorage.delete(key: key);
      } catch (_) {
        failed = true;
      }
    }
    if (failed) throw const AuthSignOutException();
  }

  Future<String?> getAccessToken() async {
    return await _secureStorage.read(key: 'access_token');
  }
}
