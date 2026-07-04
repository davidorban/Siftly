import prisma from '@/lib/db'

// OAuth 2.0 token management for the X API, shared by the fetch and
// backfill import routes. Tokens live in the Setting table (written by
// the authorize/callback flow).

async function tryRefreshToken(
  refreshToken: string,
  clientId: string,
  clientSecret?: string,
): Promise<string | null> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  })
  const authHeader = clientSecret
    ? 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    : undefined
  const res = await fetch('https://api.twitter.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body,
  })
  if (!res.ok) return null
  const data = await res.json()
  if (!data.access_token) return null

  const expiresAt = data.expires_in
    ? String(Date.now() + data.expires_in * 1000)
    : String(Date.now() + 7200 * 1000)

  await Promise.all([
    prisma.setting.upsert({ where: { key: 'x_oauth_access_token' }, update: { value: data.access_token }, create: { key: 'x_oauth_access_token', value: data.access_token } }),
    prisma.setting.upsert({ where: { key: 'x_oauth_token_expires_at' }, update: { value: expiresAt }, create: { key: 'x_oauth_token_expires_at', value: expiresAt } }),
    data.refresh_token && prisma.setting.upsert({ where: { key: 'x_oauth_refresh_token' }, update: { value: data.refresh_token }, create: { key: 'x_oauth_refresh_token', value: data.refresh_token } }),
  ].filter(Boolean))

  return data.access_token
}

export interface XOAuthContext { accessToken: string; userId: string }

/**
 * Load a valid access token (auto-refreshing when expired) plus the
 * connected user's id. Returns an error string when not connected or
 * the refresh fails.
 */
export async function getXOAuthContext(): Promise<XOAuthContext | { error: string }> {
  const [accessTokenS, refreshTokenS, userIdS, clientIdS, clientSecretS, expiresAtS] = await Promise.all([
    prisma.setting.findUnique({ where: { key: 'x_oauth_access_token' } }),
    prisma.setting.findUnique({ where: { key: 'x_oauth_refresh_token' } }),
    prisma.setting.findUnique({ where: { key: 'x_oauth_user_id' } }),
    prisma.setting.findUnique({ where: { key: 'x_oauth_client_id' } }),
    prisma.setting.findUnique({ where: { key: 'x_oauth_client_secret' } }),
    prisma.setting.findUnique({ where: { key: 'x_oauth_token_expires_at' } }),
  ])

  if (!accessTokenS?.value || !userIdS?.value) {
    return { error: 'Not connected to X. Please authenticate first.' }
  }

  let accessToken = accessTokenS.value

  if (expiresAtS?.value && Date.now() > parseInt(expiresAtS.value)) {
    if (refreshTokenS?.value && clientIdS?.value) {
      const newToken = await tryRefreshToken(refreshTokenS.value, clientIdS.value, clientSecretS?.value)
      if (newToken) {
        accessToken = newToken
      } else {
        return { error: 'Token expired and refresh failed. Please reconnect your X account.' }
      }
    } else {
      return { error: 'Token expired and no refresh token available. Please reconnect your X account.' }
    }
  }

  return { accessToken, userId: userIdS.value }
}

/** Field set requested on every v2 tweet payload (fetch + backfill). */
export const TWEET_FIELDS = 'created_at,text,attachments,entities,note_tweet,article,conversation_id,referenced_tweets,public_metrics'
export const TWEET_EXPANSIONS = 'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id'
export const MEDIA_FIELDS = 'url,type,variants,preview_image_url,alt_text'
export const USER_FIELDS = 'username,name'
