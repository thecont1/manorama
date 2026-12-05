const QUESTIONS = [
  {
    q: 'Does Manorama store or move my original photographs?',
    a: [
      'No. Manorama keeps a list of what is in the gallery and streams the photographs when you look. Nothing is copied to Manorama’s storage, and nothing at the source is changed.',
      'On iPhone and iPad you can choose to keep an encrypted copy on that device.',
    ],
  },
  {
    q: 'Which cloud links can I add?',
    a: [
      'Dropbox shared folders, Google Drive folders shared with anyone, iCloud Photos Shared Album links, Google Photos shared albums, MEGA folders and collections, Ente albums, and Proton Drive share links in the apps. Local folders work in the Mac and Windows apps.',
      'The full list is under Supported cloud drives. Ente opens in the browser too.',
    ],
  },
  {
    q: 'Can a gallery hold video?',
    a: [
      'Yes. iCloud Photos Shared Album links, Google Photos shared albums and Dropbox folders carry video as well as photographs, and a clip plays in the gallery beside the stills.',
      'Google Drive, MEGA, Ente and Proton Drive galleries are photographs only.',
    ],
  },
  {
    q: 'What happens when I add photographs to an album?',
    a: [
      'When you open your Library, it quietly checks each editable gallery at its provider, compares the album with what it already has, and brings in whatever is new. You do not have to press a button to find out that you have added photographs.',
      'The check runs at most once a day for each gallery, and it stays quiet — nothing moves on screen unless something actually changed.',
    ],
  },
  {
    q: 'Can I keep galleries someone else shares with me?',
    a: [
      'Yes. Add to Library saves your own copy to view. It counts toward your allowance, and it does not let you edit the original.',
    ],
  },
  {
    q: 'Can I use local folders, and do they sync?',
    a: [
      'Local folders open in place in the Mac and Windows apps. Cloud and Local galleries share the same allowance: 9 for Free, 99 for Visionary. The same folder on two devices counts twice.',
      'Only titles and counts sync to your account, never the photographs, and a local gallery opens only on the computer that has the folder.',
      'The names show up in your Library on the web and on your phone too, so you can see what your Mac is holding without opening it.',
    ],
  },
  {
    q: 'Do galleries expire?',
    a: ['No. Galleries stay until you delete them. Photographs still depend on their source link working; Manorama is not a backup service.'],
  },
  {
    q: 'What happens when I return to Free?',
    a: [
      'Your first 9 galleries, oldest first, stay editable. The rest become read-only: their public links and photographs stay available, but you cannot edit or remove them.',
      'Returning to Visionary restores control of every gallery. Camera Roll access ends when you downgrade.',
    ],
  },
  {
    q: 'Can I use Manorama offline?',
    a: [
      'On iPhone and iPad, the galleries you have kept a copy of open without a connection. Free includes up to 256 MB; Visionary lets you choose a larger allowance.',
      'Free keeps browsing within this gallery. Visionary can browse all saved galleries. The web needs a connection.',
    ],
  },
  {
    q: 'How do billing and cancellation work?',
    a: [
      'Visionary costs $12 for your first year, then $20 a year. It renews yearly; subscribe on the web or in the iPhone and iPad app.',
      'On iPhone and iPad it is billed and managed through your Apple account.',
    ],
  },
  {
    q: 'Are my gallery links private?',
    a: [
      'Gallery links are unlisted and are not indexed, but anyone with a link can view it. Do not share a link you need kept private.',
      'Provider sign-ins and share links are handled by each provider in its own way. The Privacy Policy says more.',
    ],
  },
]

/**
 * The questions people actually ask, answered in a sentence each. A
 * disclosure, so the page stays quiet until the question is asked.
 */
export default function Faq() {
  return (
    <section class="home-band" id="faq">
      <div class="home-wrap">
        <div class="home-faq">
          <h2 class="home-h2 home-rise home-rise-1">FAQ</h2>
          <div class="home-faq-list">
            {QUESTIONS.map((item, index) => (
              <details key={item.q} class={`home-faq-item home-rise home-rise-${(index % 4) + 2}`}>
                <summary>{item.q}</summary>
                <div class="home-faq-answer">
                  {item.a.map((paragraph) => (
                    <p key={paragraph}>{paragraph}</p>
                  ))}
                </div>
              </details>
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
