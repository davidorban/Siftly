import { NextRequest, NextResponse } from 'next/server'
import prisma from '@/lib/db'
import { getXOAuthContext, TWEET_FIELDS, TWEET_EXPANSIONS, MEDIA_FIELDS, USER_FIELDS } from '@/lib/x-oauth-token'
import { XV2Tweet, XV2User, tweetFullTextV2, quoteSuffix, captureSelfThread, withinRecentSearchWindow } from '@/lib/x-v2'

interface XMedia {
  media_key: string
  type: string
  url?: string
  preview_image_url?: string
  alt_text?: string
  variants?: Array<{ content_type?: string; bit_rate?: number; url: string }>
}

function bestVideoUrl(variants: NonNullable<XMedia['variants']>): string | null {
  return variants
    .filter((v) => v.content_type === 'video/mp4' && v.url)
    .sort((a, b) => (b.bit_rate ?? 0) - (a.bit_rate ?? 0))[0]?.url ?? null
}

function extractMedia(tweet: XV2Tweet, mediaMap: Map<string, XMedia>) {
  return (tweet.attachments?.media_keys ?? [])
    .map((key) => {
      const m = mediaMap.get(key)
      if (!m) return null
      if (m.type === 'photo') {
        const url = m.url ?? m.preview_image_url ?? ''
        return url ? { type: 'photo', url, thumbnailUrl: url } : null
      }
      if (m.type === 'video' || m.type === 'animated_gif') {
        const url = m.variants ? (bestVideoUrl(m.variants) ?? m.preview_image_url ?? '') : (m.preview_image_url ?? '')
        return url ? { type: m.type === 'animated_gif' ? 'gif' : 'video', url, thumbnailUrl: m.preview_image_url ?? url } : null
      }
      return null
    })
    .filter(Boolean) as { type: string; url: string; thumbnailUrl: string }[]
}

/** rawJson payload: the tweet plus the response includes it depends on. */
function buildRawJson(tweet: XV2Tweet, mediaMap: Map<string, XMedia>, includedTweets: Map<string, XV2Tweet>): string {
  const media = (tweet.attachments?.media_keys ?? [])
    .map((k) => mediaMap.get(k))
    .filter(Boolean)
  const quoted = (tweet.referenced_tweets ?? [])
    .map((r) => includedTweets.get(r.id))
    .filter(Boolean)
  const includes = { ...(media.length ? { media } : {}), ...(quoted.length ? { quoted } : {}) }
  return JSON.stringify(Object.keys(includes).length ? { ...tweet, _includes: includes } : tweet)
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let maxPages = 10
  try {
    const body = await request.json()
    if (typeof body.maxPages === 'number') maxPages = Math.min(body.maxPages, 50)
  } catch { /* use default */ }

  try {
    const ctx = await getXOAuthContext()
    if ('error' in ctx) {
      return NextResponse.json({ error: ctx.error }, { status: 401 })
    }
    const { accessToken, userId } = ctx

    let imported = 0, skipped = 0, total = 0, threads = 0
    let nextToken: string | undefined

    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({
        max_results: '100',
        expansions: TWEET_EXPANSIONS,
        'tweet.fields': TWEET_FIELDS,
        'user.fields': USER_FIELDS,
        'media.fields': MEDIA_FIELDS,
        ...(nextToken ? { pagination_token: nextToken } : {}),
      })

      const res = await fetch(`https://api.twitter.com/2/users/${userId}/bookmarks?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })

      if (!res.ok) {
        const errText = await res.text()
        return NextResponse.json(
          { error: `X API ${res.status}: ${errText.slice(0, 200)}`, imported, skipped, total },
          { status: 502 },
        )
      }

      const data = await res.json()
      if (!data.data?.length) break
      total += data.data.length

      const userMap = new Map<string, XV2User>((data.includes?.users ?? []).map((u: XV2User) => [u.id, u]))
      const mediaMap = new Map<string, XMedia>((data.includes?.media ?? []).map((m: XMedia) => [m.media_key, m]))
      const includedTweets = new Map<string, XV2Tweet>((data.includes?.tweets ?? []).map((t: XV2Tweet) => [t.id, t]))

      for (const tweet of data.data as XV2Tweet[]) {
        const exists = await prisma.bookmark.findUnique({ where: { tweetId: tweet.id }, select: { id: true } })
        if (exists) { skipped++; continue }

        const author = tweet.author_id ? userMap.get(tweet.author_id) : undefined
        const media = extractMedia(tweet, mediaMap)
        const text = tweetFullTextV2(tweet) + quoteSuffix(tweet, includedTweets, userMap)

        const created = await prisma.bookmark.create({
          data: {
            tweetId: tweet.id,
            text,
            authorHandle: author?.username ?? 'unknown',
            authorName: author?.name ?? 'Unknown',
            tweetCreatedAt: tweet.created_at ? new Date(tweet.created_at) : null,
            conversationId: tweet.conversation_id ?? null,
            rawJson: buildRawJson(tweet, mediaMap, includedTweets),
            source: 'bookmark',
          },
        })

        if (media.length > 0) {
          await prisma.mediaItem.createMany({
            data: media.map((m) => ({
              bookmarkId: created.id,
              type: m.type,
              url: m.url,
              thumbnailUrl: m.thumbnailUrl ?? null,
            })),
          })
        }

        // Best-effort self-thread capture (recent search only reaches ~7 days back)
        if (tweet.conversation_id && author?.username && withinRecentSearchWindow(tweet.created_at)) {
          try {
            const thread = await captureSelfThread(accessToken, tweet.conversation_id, author.username)
            if (thread && thread.length > 0) {
              await prisma.bookmark.update({
                where: { id: created.id },
                data: { threadJson: JSON.stringify(thread) },
              })
              threads++
            }
          } catch { /* thread capture must never fail the import */ }
        }

        imported++
      }

      nextToken = data.meta?.next_token
      if (!nextToken) break
    }

    return NextResponse.json({ imported, skipped, total, threads })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Fetch failed' },
      { status: 500 },
    )
  }
}
