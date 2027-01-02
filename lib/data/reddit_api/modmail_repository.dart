import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:reddit_moderator_toolset/core/auth/reddit_token_shape.dart';
import 'package:http/http.dart' as http;
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';
import 'package:reddit_moderator_toolset/features/auth/auth_provider.dart';

final _conversationId = RegExp(r'^[a-z0-9]{1,120}$');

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
    // Reddit supplies an ordered list of conversation IDs and a map. Reconcile
    // them exactly: an omitted/extra map entry, missing ordering, or duplicate
    // ID could otherwise make an incomplete response look empty or reorder mail.
    final convs = body['conversations'];
    final ids = body['conversationIds'];
    if (convs is! Map<String, dynamic> ||
        ids is! List ||
        convs.length != ids.length) {
      throw invalidRedditResponse;
    }
    final after = body['after'];
    if (after != null &&
        (after is! String || !_conversationId.hasMatch(after) || ids.isEmpty)) {
      throw invalidRedditResponse;
    }
    final result = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final id in ids) {
      if (id is! String ||
          !_conversationId.hasMatch(id) ||
          !seen.add(id) ||
          !convs.containsKey(id)) {
        throw invalidRedditResponse;
      }
      final value = convs[id];
      if (value is! Map<String, dynamic> ||
          (value['id'] != null && value['id'] != id)) {
        throw invalidRedditResponse;
      }
      result.add({...value, 'id': id});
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
