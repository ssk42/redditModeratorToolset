import 'package:http/http.dart' as http;
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';

class RedditClient {
  RedditClient({http.Client? httpClient}) : _http = httpClient ?? http.Client();

  final http.Client _http;

  Future<List<Map<String, dynamic>>> fetchModqueue({
    required String accessToken,
  }) async {
    final body = await readRedditJson(
      _http,
      endpoint: Uri.parse('https://oauth.reddit.com/r/all/about/modqueue'),
      accessToken: accessToken,
    );
    final data = body['data'];
    if (data is! Map<String, dynamic> || data['children'] is! List) {
      throw invalidRedditResponse;
    }
    final children = <Map<String, dynamic>>[];
    for (final child in data['children'] as List) {
      if (child is! Map<String, dynamic> ||
          child['data'] is! Map<String, dynamic>) {
        throw invalidRedditResponse;
      }
      children.add(child);
    }
    return children;
  }
}
