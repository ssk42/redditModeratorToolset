import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:reddit_moderator_toolset/core/auth/reddit_token_shape.dart';
import 'package:http/http.dart' as http;
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_provider.dart';

class ModmailClient {
  ModmailClient({http.Client? httpClient})
    : _http = httpClient ?? http.Client();
  final http.Client _http;

  Future<List<Map<String, dynamic>>> fetchInbox({
    required String accessToken,
  }) async {
    final body = await readRedditJson(
      _http,
      endpoint: Uri.parse(
        'https://oauth.reddit.com/api/mod/conversations?limit=25',
      ),
      accessToken: accessToken,
    );
    // A missing map or inconsistent ID cannot be silently treated as an empty
    // inbox. The key is the canonical conversation identity.
    final convs = body['conversations'];
    if (convs is! Map<String, dynamic>) throw invalidRedditResponse;
    final result = <Map<String, dynamic>>[];
    for (final entry in convs.entries) {
      final value = entry.value;
      if (entry.key.isEmpty ||
          value is! Map<String, dynamic> ||
          (value['id'] != null && value['id'] != entry.key)) {
        throw invalidRedditResponse;
      }
      result.add({...value, 'id': entry.key});
    }
    return result;
  }
}

final modmailClientProvider = Provider<ModmailClient>((ref) => ModmailClient());

final modmailInboxProvider =
    FutureProvider.autoDispose<List<Map<String, dynamic>>>((ref) async {
      final token = await ref.watch(authStateProvider.future);
      if (!isRedditBearerToken(token)) {
        throw const RedditApiException(RedditApiFailure.signInRequired);
      }
      final client = ref.watch(modmailClientProvider);
      return client.fetchInbox(accessToken: token!);
    });
