/**
 * The privacy policy as platform-free structured data. This is the single
 * source of the policy wording. The web route (`app/routes/privacy.tsx`) and
 * the native Privacy view both render it through `PrivacyPolicy`. When the
 * policy changes, edit the wording here and update the `updated` value.
 */

export type PrivacyInline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; label: string; href: string }

export interface PrivacyParagraph {
  parts: PrivacyInline[]
}

export interface PrivacyCard {
  /** id of the h3 that labels this card; mirrors the route's aria-labelledby. */
  headingId: string
  heading: string
  paragraph: PrivacyParagraph
}

export interface PrivacySection {
  heading: string
  /** Present on the "On your device" section, which the web route anchors. */
  id?: string
  /** True for the "Who this is for" group whose body is a card grid. */
  personas?: boolean
  cards?: PrivacyCard[]
  paragraphs?: PrivacyParagraph[]
}

export interface PrivacyDocument {
  title: string
  updated: string
  lede: string
  sections: PrivacySection[]
}

const t = (text: string): PrivacyInline => ({ kind: 'text', text })
const strong = (text: string): PrivacyInline => ({ kind: 'strong', text })
const code = (text: string): PrivacyInline => ({ kind: 'code', text })
const link = (label: string, href: string): PrivacyInline => ({ kind: 'link', label, href })

export const PRIVACY_POLICY: PrivacyDocument = {
  title: 'Privacy Policy',
  updated: '5 December 2026',
  lede:
    'Manorama is a place to share and look at photographs. This policy covers manorama.xyz, the Manorama mobile app, and the Manorama desktop app for macOS, Windows, and Linux. Start with the part that sounds like you; if you both view and publish galleries, both parts apply.',
  sections: [
    {
      heading: 'Who this is for',
      personas: true,
      cards: [
        {
          headingId: 'policy-just-looking',
          heading: 'Just looking',
          paragraph: {
            parts: [
              t(
                'Open a public gallery link without an account. We do not keep a history of galleries you view or run page-view analytics. A link is unlisted, not private: anyone who has it can open it. When the native app is installed and the platform association is active, a public two-segment Manorama link may open in the app instead of the browser. A direct Dropbox, Google Drive, iCloud, or MEGA URL remains the provider’s link; only when someone deliberately wraps a supported public folder or album as ',
              ),
              code('https://manorama.xyz/<provider-url>'),
              t(
                ' may the native app receive an import intent. After sign-in, that intent sends the provider URL to Manorama to create the gallery; a signed-out app waits for sign-in. Your browser may remember display choices; the app may keep encrypted offline copies on your device.',
              ),
            ],
          },
        },
        {
          headingId: 'policy-making-galleries',
          heading: 'Making galleries',
          paragraph: {
            parts: [
              t(
                'Sign in with Apple, Google, or Dropbox. We keep your account ID, name, email (which may be an Apple private-relay address), public address, plan, and the details needed to show your galleries. You can link more than one sign-in method to the same account. We never see your sign-in password or keep the provider’s sign-in token. Photos stay at the source; deleting a gallery here never deletes the originals. We also note the country your most recent signed-in visit came from, as our host Cloudflare reports it, so we can see where Manorama is used. We also keep a short record of the days you were signed in and the kind of app you used — website, iPhone, iPad, Android, Mac, Windows or Linux — and of account events: creating or deleting a gallery, copying or sharing a gallery’s link, a source that could not be read, starting a Camera Roll trial, and plan changes. These records never include a gallery’s link, title, caption or photographs. If you signed up from a link on someone’s gallery, we note that, and whose gallery it was. Sign-in days are kept for about 13 months; the rest stays until you delete your account, which removes all of it. We don’t keep your IP address or city.',
              ),
            ],
          },
        },
        {
          headingId: 'policy-pro',
          heading: 'Pro',
          paragraph: {
            parts: [
              t(
                'Paid plans use the same account data. On mobile, RevenueCat and your app store handle purchases; on the web, Stripe does. Manorama receives plan status, not card details. Both plans allow unlimited galleries and offer the same device Vault sizes. You may still see Manorama’s own labeled placements, but not third-party ad-network placements.',
              ),
            ],
          },
        },
      ],
    },
    {
      heading: 'Where photographs go',
      paragraphs: [
        {
          parts: [
            t(
              'For a cloud-source gallery, your photographs and videos stay with the public source you chose: Dropbox, Google Drive, iCloud Shared Albums, or MEGA. For each gallery, we keep its title, caption, public source link, media names and descriptive details, order, and read-only state. When someone opens a gallery, Manorama fetches media from that source and passes it through to the viewer; we do not keep copies of ordinary image or video bytes on our server. Today only iCloud Shared Albums can include video — the other sources supply photographs. Source services may process requests under their own privacy policies. A shared album or folder must remain publicly reachable for a cloud-source gallery to work.',
            ),
          ],
        },
        {
          parts: [
            t(
              'The desktop app can also scan a folder you choose on that computer. Its local catalogue keeps the folder path and file list on the device; the catalogue metadata may sync to Manorama and contains only a title, source type, item count, and an anonymous device identifier. Opening, rescanning, launching, or mounting a folder does not upload the original files. If you explicitly choose ',
            ),
            strong('Share'),
            t(
              ', the app uploads supported originals to your connected Dropbox or Google Drive, creates a public provider link, and sends Manorama that link plus the gallery metadata. Local paths, file lists, and image bytes are not sent to the Manorama Worker.',
            ),
          ],
        },
        {
          parts: [
            t(
              'The apps keep a short device list on your account so you can see which devices your Local galleries live on. Signing in on the Mac app, iPhone, iPad or Android app registers a random identifier for that device and its general type — Mac, Windows, Linux, iPhone, iPad or Android. Your device’s name, model, serial number and hardware identifiers are never sent. Signing in on the website records no device, because the website keeps no lasting device identifier. A device you remove drops off the list along with its Local gallery entries. One unused for 180 days leaves only the device list; its gallery mirrors do not expire. Deleting your account removes the list and all gallery mirrors.',
            ),
          ],
        },
        {
          parts: [
            t(
              'If an image includes Content Credentials — information about where an image came from and how it changed — verification happens on the viewer’s device when requested. We do not upload its provenance record for that check. Link previews may fetch a cover image transiently; they are not a stored photo library.',
            ),
          ],
        },
        {
          parts: [
            t('MEGA galleries work differently. The decryption key travels in the part of the link after the '),
            code('#'),
            t(
              ' — the fragment — which browsers never send to a server. Listing the folder, fetching the encrypted files, and decrypting them all happen on the viewer’s device; Manorama’s server never receives the key and never caches decrypted photographs or thumbnails. Anyone holding the complete link can also open the folder at MEGA directly, because the fragment is the folder’s own capability. And because no key reaches the server, every encrypted-source gallery shares one static social preview image rather than a per-gallery card.',
            ),
          ],
        },
        {
          parts: [
            t(
              'Galleries created before this change are a temporary exception: until they are migrated, the server may still decrypt their media for viewers who open them without the fragment. The stored server copy of the folder key is deleted when the owner chooses “Remove server key now” in the gallery’s migration note, or after the owner verifies the gallery on a second device; for the remaining legacy cohort, an operator-run migration may retire it without either step or a warning. Once the server copy is gone, only the complete Manorama link — or a device that already holds the key — can open the gallery, so viewers should keep their full link. We recommend rotating the MEGA share link after migration, because earlier logs or backups may retain the old key.',
            ),
          ],
        },
      ],
    },
    {
      heading: 'On your device',
      id: 'on-your-device',
      paragraphs: [
        {
          parts: [
            t(
              'The web app may remember gallery display choices and the editor’s theme in browser storage. These preferences are not sent to Manorama. Clearing site data removes them.',
            ),
          ],
        },
        {
          parts: [
            t(
              'The mobile app can keep photographs and gallery details in a vault — the app’s encrypted, app-private storage on your device — for offline viewing. ',
            ),
            strong('Download to encrypted vault'),
            t(' is the default for newly opened still-image galleries; '),
            strong('Stream from cloud when needed'),
            t(
              ' avoids starting a new vault fill, while existing encrypted copies remain available. Galleries that include video are cached as well: a video keeps its poster image and its clip — and today a clip too large for a single vault entry keeps its whole gallery from caching. The vault’s keys stay on that device and its files are excluded from cloud backup. Vault copies are readable through Manorama’s vault APIs only: they are not exported as ordinary photographs and should not appear in Files, Photos, Finder, or another image viewer. A cached image is either the source’s own bytes or a smaller version the source provides; nothing from the vault is saved to Manorama’s servers.',
            ),
          ],
        },
        {
          parts: [
            t('The optional '),
            strong('photo picker'),
            t(
              ' switch lives in the native app’s Settings, not inside each gallery. When enabled, it is a device-local contact sheet of photographs already held in the encrypted vault. It decrypts thumbnails only on the device, lazily as needed, and sends neither image bytes nor the contact sheet to Manorama. Native local compute may also persist compact versioned feature records in that same vault for grouping and sequencing suggestions; it does not send image bytes, thumbnails, vectors, or feature records to the Worker. Offline copies and local records stay until the app evicts them, you remove a gallery from the vault, you choose “Forget everything,” or you uninstall the app. Removing an online gallery or account does not automatically clear copies already on another device; clear the local vault separately.',
            ),
          ],
        },
        {
          parts: [
            t(
              'The desktop app keeps its catalogue — the local folders and cards you have opened and your linked galleries — on your device, along with its app-private session and provider connection records. On macOS it keeps the same encrypted vault as the mobile app — the same custody model, with keys held by your device’s credential store — so galleries can be cached for offline viewing there too; the guarantee holds only on builds that keep vault keys in a persistent credential store. Desktop local-folder publication is a separate, explicit Share action as described above.',
            ),
          ],
        },
      ],
    },
    {
      heading: 'Ads and purchases',
      paragraphs: [
        {
          parts: [
            t(
              'Today the website and apps show only Manorama’s labeled house placements. On the website, signed-in paying viewers see only house placements. We plan non-personalized third-party website ads in gallery strips for visitors without a sign-in and signed-in Free viewers; these ads are not enabled yet. A paid viewer must sign in on the web for us to recognize their plan; while signed out, they appear anonymous. We will identify the website ad provider and explain its data use, consent choices, and browser storage before enabling it. In the mobile app, Google AdMob ads for Free users are also planned but not enabled. Even non-personalized ad providers may receive technical request data such as IP address and device details. We do not plan to request Apple’s advertising identifier.',
            ),
          ],
        },
        {
          parts: [
            t(
              'RevenueCat and your app store process purchases and restores on mobile; Stripe processes them on the web. They may process purchase, device, and account-linked information under their own policies. Manorama receives active-plan status and purchase-event references to set your plan — never your payment-card details. A purchase made in the app and one made on the web update the same account plan.',
            ),
          ],
        },
      ],
    },
    {
      heading: 'Cookies, retention, and your choices',
      paragraphs: [
        {
          parts: [
            t(
              'Looking at a gallery without signing in does not require a Manorama login cookie. Signing in on the web uses short-lived safety cookies, a seven-day note of the link that brought you here — read only if you sign up — a login cookie lasting up to seven days, and a returning-visitor hint lasting up to one year. Signing out clears the login cookie; you can clear the returning hint with browser site data. In the apps, a sign-in token is kept in secure device storage.',
            ),
          ],
        },
        {
          parts: [
            t(
              'An owner’s account and gallery details remain until deleted. Galleries never expire. Neither plan limits the number of Cloud or Local galleries. Changing plans never affects your ability to open or edit existing galleries, including those made with Camera Roll. Creating a new gallery through Camera Roll requires Visionary or an active Camera Roll trial. Removing a linked gallery removes its Manorama record, not the original photographs. On mobile, removing a copy gallery also deletes the copies Manorama extracted into the app. On desktop, copied files remain in their folder. Manorama never deletes the source files.',
            ),
          ],
        },
        {
          parts: [
            t(
              'You can delete your account yourself, from your dashboard or in the app under account settings. Deletion removes your account, gallery records, device catalogue, and linked sign-in methods from Manorama. It does not delete files at the photo source, and app stores or Stripe keep their own billing records under their policies. You can also ask us to access, correct, or export your account information. Rights vary by location, and service providers may keep their own records under their policies.',
            ),
          ],
        },
      ],
    },
    {
      heading: 'Services and what comes next',
      paragraphs: [
        {
          parts: [
            t(
              'Cloudflare hosts Manorama and may handle request details such as IP address and time for delivery and security. Apple, Google, or Dropbox handles sign-in, depending on which you choose. The linked photo provider supplies the media. RevenueCat and the app store handle mobile purchases; Stripe handles web purchases. If you install the app through the App Store, Apple may share crash reports and diagnostics under Apple\'s own policies and your device settings. If you install through TestFlight, crash reports and any feedback you submit reach us automatically as part of beta testing, regardless of the device\'s diagnostics setting. We do not sell your account or gallery records or use them to personalize ads.',
            ),
          ],
        },
        {
          parts: [
            t(
              'We are exploring opt-in, session-only nearby sharing and on-device photo suggestions. These are not active collection or sharing practices today. We will update this policy before any of them changes what leaves your device or who receives it.',
            ),
          ],
        },
      ],
    },
    {
      heading: 'Contact and changes',
      paragraphs: [
        {
          parts: [
            t('For privacy questions or requests, contact '),
            link('Mahesh Shantaram', 'https://thecontrarian.in/#contact'),
            t('. If our practices change, we will update this page and its date.'),
          ],
        },
      ],
    },
  ],
}
