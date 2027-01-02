import 'package:http/http.dart' as http;
import 'package:reddit_moderator_toolset/data/reddit_api/reddit_api_error.dart';

final _queueFullname = RegExp(r'^t[13]_[a-z0-9]{1,120}$');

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
    final rawChildren = data['children'] as List;
    final after = data['after'];
    final count = data['dist'];
    // A Reddit Listing advertises its continuation with 'after'. The app
    // intentionally makes one request, not a complete-inbox scan. An empty
    // page with a cursor (or no terminal cursor evidence) is not a valid empty
    // response. A known nonempty sample can still be displayed as a sample.
    if ((after != null &&
            (after is! String || !_queueFullname.hasMatch(after))) ||
        (rawChildren.isEmpty &&
            (!data.containsKey('after') || after != null)) ||
        (count != null && (count is! int || count != rawChildren.length))) {
      throw invalidRedditResponse;
    }
    final children = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final child in rawChildren) {
      if (child is! Map<String, dynamic> ||
          child['data'] is! Map<String, dynamic>) {
        throw invalidRedditResponse;
      }
      final row = child['data'] as Map<String, dynamic>;
      final kind = child['kind'];
      final fullname = row['name'];
      if (child.containsKey('kind') && kind != 't1' && kind != 't3') {
        throw invalidRedditResponse;
      }
      if (row.containsKey('name') &&
          (fullname is! String ||
              !_queueFullname.hasMatch(fullname) ||
              (kind != null && !fullname.startsWith('${kind}_')) ||
              !seen.add(fullname))) {
        throw invalidRedditResponse;
      }
      children.add(child);
    }
    return children;
  }
}
