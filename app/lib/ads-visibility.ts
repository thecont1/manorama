/** Legacy wire shape until the native Settings controls retire. */
export type AdSuppressionKind = 'day' | 'region'

export type AdSuppression = {
  id: number
  kind: AdSuppressionKind
  /** 'YYYY-MM-DD' for days, ISO-3166 alpha-2 for regions. */
  value: string
  createdAt: string
}
