// Shared helpers for the X API v2 (OAuth) import paths: full-text extraction,
// quote inlining, and self-thread capture. The legacy GraphQL importer
// (app/api/import/twitter/route.ts) has equivalents for the GraphQL shapes;
// the v2 REST shapes are different enough to need their own extractors.

export interface XV2Tweet {
  id: string
  text: string
  author_id?: string
  created_at?: string
  conversation_id?: string
  attachments?: { media_keys?: string[] }
  note_tweet?: { text?: string }
  article?: { title?: string; plain_text?: string; preview_text?: string }
  referenced_tweets?: Array<{ type: 'quoted' | 'replied_to' | 'retweeted'; id: string }>
  public_metrics?: Record<string, number>
}

export interface XV2User { id: string; username: string; name: string }

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
}

/**
 * Best available text for a v2 tweet: full long-post text (note_tweet),
 * else article title + body, else the (possibly truncated) text field.
 */
export function tweetFullTextV2(tweet: XV2Tweet): string {
  if (tweet.note_tweet?.text) {
    return decodeHtmlEntities(tweet.note_tweet.text)
  }
  const article = tweet.article
  if (article) {
    const parts: string[] = []
    if (article.title) parts.push(article.title)
    const body = article.plain_text || article.preview_text
    if (body) parts.push(body)
    if (parts.length > 0) return decodeHtmlEntities(parts.join('\n\n'))
  }
  return decodeHtmlEntities(tweet.text ?? '')
}

/**
 * Inline the text of a quoted tweet so it is searchable alongside the
 * bookmark. Returns '' when the tweet quotes nothing or the quoted tweet
 * was not included in the response.
 */
export function quoteSuffix(
  tweet: XV2Tweet,
  includedTweets: Map<string, XV2Tweet>,
  users: Map<string, XV2User>,
): string {
  const quotedRef = tweet.referenced_tweets?.find((r) => r.type === 'quoted')
  if (!quotedRef) return ''
  const quoted = includedTweets.get(quotedRef.id)
  if (!quoted) return ''
  const handle = quoted.author_id ? users.get(quoted.author_id)?.username : undefined
  const quotedText = tweetFullTextV2(quoted)
  if (!quotedText) return ''
  return `\n\n↳ Quoted ${handle ? '@' + handle : 'post'}: ${quotedText}`
}

export interface ThreadPost { id: string; text: string; createdAt?: string }

const RECENT_SEARCH_WINDOW_MS = 6.5 * 24 * 60 * 60 * 1000 // stay inside the 7-day recent-search limit

export function withinRecentSearchWindow(createdAt?: string | Date | null): boolean {
  if (!createdAt) return false
  const t = typeof createdAt === 'string' ? Date.parse(createdAt) : createdAt.getTime()
  return Number.isFinite(t) && Date.now() - t < RECENT_SEARCH_WINDOW_MS
}

/**
 * Capture the author's own thread for a conversation via recent search
 * (covers posts from the last ~7 days only). Walks the reply chain from the
 * root so the author's side-replies to other people are excluded.
 *
 * Returns the thread INCLUDING continuation posts, excluding the root
 * (the bookmark itself), ordered chronologically — or null when there is
 * no self-thread or the search fails.
 */
export async function captureSelfThread(
  accessToken: string,
  conversationId: string,
  authorUsername: string,
): Promise<ThreadPost[] | null> {
  const params = new URLSearchParams({
    query: `conversation_id:${conversationId} from:${authorUsername}`,
    max_results: '100',
    'tweet.fields': 'created_at,note_tweet,referenced_tweets,author_id',
  })
  const res = await fetch(`https://api.twitter.com/2/tweets/search/recent?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!res.ok) return null
  const data = await res.json()
  const posts: XV2Tweet[] = data.data ?? []
  if (posts.length === 0) return null

  // Chain walk: keep only posts that reply (transitively) to the root.
  const byRepliedTo = new Map<string, XV2Tweet[]>()
  for (const p of posts) {
    const repliedTo = p.referenced_tweets?.find((r) => r.type === 'replied_to')?.id
    if (!repliedTo) continue
    const list = byRepliedTo.get(repliedTo) ?? []
    list.push(p)
    byRepliedTo.set(repliedTo, list)
  }

  const chain: XV2Tweet[] = []
  const queue = [conversationId]
  const seen = new Set<string>(queue)
  while (queue.length > 0) {
    const parentId = queue.shift() as string
    for (const child of byRepliedTo.get(parentId) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      chain.push(child)
      queue.push(child.id)
    }
  }
  if (chain.length === 0) return null

  chain.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
  return chain.map((p) => ({ id: p.id, text: tweetFullTextV2(p), createdAt: p.created_at }))
}
