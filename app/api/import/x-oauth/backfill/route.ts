import { NextRequest, NextResponse } from 'next/server'
import prisma from '@/lib/db'
import { getXOAuthContext, TWEET_FIELDS, TWEET_EXPANSIONS, MEDIA_FIELDS, USER_FIELDS } from '@/lib/x-oauth-token'
import { XV2Tweet, XV2User, tweetFullTextV2, quoteSuffix, captureSelfThread, withinRecentSearchWindow } from '@/lib/x-v2'

// One-off enrichment backfill: re-fetch existing bookmarks with the full
// v2 field set (note_tweet, article, conversation_id, referenced_tweets,
// public_metrics) and upgrade stored text, conversationId, threadJson and
// rawJson. Records whose text changes get enrichedAt reset so the AI
// pipeline re-processes them on real content.
//
// POST /api/import/x-oauth/backfill
//   { "limit": 200, "dryRun": false, "onlyPending": true }
//
// onlyPending (default true) restricts to bookmarks not yet backfilled
// (conversationId IS NULL), making the route safely re-runnable in chunks.

const BATCH_SIZE = 100 // max ids per /2/tweets lookup

interface XMedia { media_key: string; type: string; url?: string; preview_image_url?: string; alt_text?: string; variants?: Array<{ content_type?: string; bit_rate?: number; url: string }> }

function buildRawJson(tweet: XV2Tweet, mediaMap: Map<string, XMedia>, includedTweets: Map<string, XV2Tweet>): string {
  const media = (tweet.attachments?.media_keys ?? []).map((k) => mediaMap.get(k)).filter(Boolean)
  const quoted = (tweet.referenced_tweets ?? []).map((r) => includedTweets.get(r.id)).filter(Boolean)
  const includes = { ...(media.length ? { media } : {}), ...(quoted.length ? { quoted } : {}) }
  return JSON.stringify(Object.keys(includes).length ? { ...tweet, _includes: includes } : tweet)
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let limit = 1000
  let dryRun = false
  let onlyPending = true
  try {
    const body = await request.json()
    if (typeof body.limit === 'number') limit = body.limit
    if (typeof body.dryRun === 'boolean') dryRun = body.dryRun
    if (typeof body.onlyPending === 'boolean') onlyPending = body.onlyPending
  } catch { /* use defaults */ }

  try {
    const ctx = await getXOAuthContext()
    if ('error' in ctx) {
      return NextResponse.json({ error: ctx.error }, { status: 401 })
    }
    const { accessToken } = ctx

    const bookmarks = await prisma.bookmark.findMany({
      where: onlyPending ? { conversationId: null } : {},
      select: { id: true, tweetId: true, text: true, authorHandle: true, tweetCreatedAt: true },
      orderBy: { importedAt: 'asc' },
      take: limit,
    })

    const stats = {
      scanned: bookmarks.length,
      textUpgraded: 0,
      articles: 0,
      longPosts: 0,
      quotes: 0,
      threadsCaptured: 0,
      unavailable: 0, // deleted/protected posts the API no longer returns
      unchanged: 0,
    }
    if (bookmarks.length === 0) return NextResponse.json({ ...stats, dryRun })

    const byTweetId = new Map(bookmarks.map((b) => [b.tweetId, b]))

    for (let i = 0; i < bookmarks.length; i += BATCH_SIZE) {
      const batch = bookmarks.slice(i, i + BATCH_SIZE)
      const params = new URLSearchParams({
        ids: batch.map((b) => b.tweetId).join(','),
        expansions: TWEET_EXPANSIONS,
        'tweet.fields': TWEET_FIELDS,
        'user.fields': USER_FIELDS,
        'media.fields': MEDIA_FIELDS,
      })

      const res = await fetch(`https://api.twitter.com/2/tweets?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!res.ok) {
        const errText = await res.text()
        return NextResponse.json(
          { error: `X API ${res.status}: ${errText.slice(0, 200)}`, ...stats, dryRun },
          { status: 502 },
        )
      }

      const data = await res.json()
      const tweets: XV2Tweet[] = data.data ?? []
      const userMap = new Map<string, XV2User>((data.includes?.users ?? []).map((u: XV2User) => [u.id, u]))
      const mediaMap = new Map<string, XMedia>((data.includes?.media ?? []).map((m: XMedia) => [m.media_key, m]))
      const includedTweets = new Map<string, XV2Tweet>((data.includes?.tweets ?? []).map((t: XV2Tweet) => [t.id, t]))

      const returnedIds = new Set(tweets.map((t) => t.id))
      stats.unavailable += batch.filter((b) => !returnedIds.has(b.tweetId)).length

      for (const tweet of tweets) {
        const bookmark = byTweetId.get(tweet.id)
        if (!bookmark) continue

        const newText = tweetFullTextV2(tweet) + quoteSuffix(tweet, includedTweets, userMap)
        const textChanged = newText.length > bookmark.text.length + 10 // meaningfully richer, not just entity decoding

        if (tweet.note_tweet?.text && textChanged) stats.longPosts++
        else if (tweet.article && textChanged) stats.articles++
        if (tweet.referenced_tweets?.some((r) => r.type === 'quoted')) stats.quotes++

        let threadJson: string | undefined
        if (tweet.conversation_id && withinRecentSearchWindow(tweet.created_at) && !dryRun) {
          try {
            const author = tweet.author_id ? userMap.get(tweet.author_id)?.username : bookmark.authorHandle
            const thread = author ? await captureSelfThread(accessToken, tweet.conversation_id, author) : null
            if (thread && thread.length > 0) {
              threadJson = JSON.stringify(thread)
              stats.threadsCaptured++
            }
          } catch { /* best-effort */ }
        }

        if (textChanged) stats.textUpgraded++
        else stats.unchanged++

        if (!dryRun) {
          await prisma.bookmark.update({
            where: { id: bookmark.id },
            data: {
              // Reset the full enrichment state: enrichedAt drives the pipeline
              // worklist, semanticTags gates tag regeneration inside it.
              ...(textChanged ? { text: newText, enrichedAt: null, semanticTags: null, enrichmentMeta: null } : {}),
              conversationId: tweet.conversation_id ?? bookmark.tweetId,
              ...(threadJson ? { threadJson } : {}),
              rawJson: buildRawJson(tweet, mediaMap, includedTweets),
            },
          })
        }
      }
    }

    return NextResponse.json({ ...stats, dryRun })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Backfill failed' },
      { status: 500 },
    )
  }
}
