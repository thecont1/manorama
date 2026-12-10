import { friendlySourceErrorClass } from './source-errors'

/**
 * Action-queue drafts — the console prepares, it never sends (owner
 * decision). Each template uses only the display name, the gallery count
 * and the friendly error text: never a source link, title, caption or
 * media name, so a draft can be copied or mailed without leaking the
 * owner's content.
 */

export type OpsDraftKind =
  | 'stalled'
  | 'neverShared'
  | 'nearCap'
  | 'upgradeOffer'
  | 'lapsing'
  | 'sourceTrouble'
  | 'newPaid'

export type OpsDraftContext = {
  displayName: string
  ownerSlug: string
  galleryCount: number
  /** Stable error class for source-trouble drafts. */
  errorClass?: string | null
  provider?: string | null
}

export type OpsDraft = {
  kind: OpsDraftKind
  subject: string
  body: string
}

const greeting = (name: string) => (name && name !== 'Photographer' ? `Hi ${name}` : 'Hi there')

export const opsDraft = (kind: OpsDraftKind, ctx: OpsDraftContext): OpsDraft => {
  const name = ctx.displayName || 'there'
  const galleries = `${ctx.galleryCount} ${ctx.galleryCount === 1 ? 'gallery' : 'galleries'}`
  switch (kind) {
    case 'stalled':
      return {
        kind,
        subject: 'Getting started with manorama',
        body: `${greeting(name)},\n\nYou created a manorama account ${ctx.ownerSlug ? `(${ctx.ownerSlug})` : ''} but haven't added a gallery yet. If something got in the way — a link that wouldn't read, a step that confused you — I'd genuinely like to hear about it. A one-line reply helps more than you might think.\n\n— The manorama team`,
      }
    case 'neverShared':
      return {
        kind,
        subject: 'Your manorama galleries are ready to share',
        body: `${greeting(name)},\n\nYou have ${galleries} on manorama but haven't shared a link yet. Sharing is one tap: open a gallery and copy its link — viewers never need an account.\n\nIf sharing felt like too many steps, tell me where it snagged.\n\n— The manorama team`,
      }
    case 'nearCap':
      return {
        kind,
        subject: 'You\'re close to the free gallery limit',
        body: `${greeting(name)},\n\nYour ${galleries} put you near manorama's free limit of 9. Visionary raises it to 99 and removes the cap pressure entirely — $12 for the first year, then $20 a year.\n\nHappy to answer anything before you decide.\n\n— The manorama team`,
      }
    case 'upgradeOffer':
      return {
        kind,
        subject: 'Visionary, on the house — for now',
        body: `${greeting(name)},\n\nYou're at manorama's free gallery limit (${galleries}). I'd like to comp you Visionary while we learn what you want from it — no strings, and you can downgrade anytime.\n\n— The manorama team`,
      }
    case 'lapsing':
      return {
        kind,
        subject: 'We miss you at manorama',
        body: `${greeting(name)},\n\nIt's been a couple of weeks since your last visit. Your ${galleries} are all still there — links keep working, nothing expires.\n\nIf something changed on your end, or a source stopped reading, a reply here reaches a human.\n\n— The manorama team`,
      }
    case 'sourceTrouble':
      return {
        kind,
        subject: 'A source link needs a fresh look',
        body: `${greeting(name)},\n\nWe've seen repeated read failures${ctx.provider ? ` on your ${ctx.provider} source` : ' on a source'} recently. The usual cause is a link that expired or lost public access.\n\nWhat the scanner reports: ${friendlySourceErrorClass(ctx.errorClass, ctx.provider)}\n\nRe-pasting a fresh public link usually fixes it. If not, reply and I'll take a look.\n\n— The manorama team`,
      }
    case 'newPaid':
      return {
        kind,
        subject: 'Welcome to Visionary — thank you',
        body: `${greeting(name)},\n\nThank you for upgrading to Visionary. Your ${galleries} all keep full life, and you now have room for 99 galleries across cloud and local.\n\nIf anything about the upgrade felt unclear, or you have a feature request, reply here — it lands with me.\n\n— The manorama team`,
      }
  }
}

/** mailto: link prefilled with the owner's address, when we have one. */
export const opsMailto = (email: string | null | undefined, draft: OpsDraft): string => {
  // RFC 6068: mailto fields are percent-encoded, not form-encoded — spaces
  // must be %20 (a '+' is ambiguous), while a literal plus stays %2B.
  const params = new URLSearchParams({ subject: draft.subject, body: draft.body })
    .toString().replace(/\+/g, '%20')
  return email ? `mailto:${encodeURIComponent(email)}?${params}` : `mailto:?${params}`
}

/** Clipboard payload — subject and body as one block, per the plan. */
export const opsDraftText = (draft: OpsDraft): string => `${draft.subject}\n\n${draft.body}`
