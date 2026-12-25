import type { Child } from 'hono/jsx'
import type { FoldSegment } from '../../packages/core/fold'
import { SIGN_IN_PROVIDERS } from '../../app/lib/signin'
import type { AuthProvider } from '../lib/session'
import { nativeFirstSignInProvider } from '../lib/platform-copy'

type Props = {
  regions?: readonly FoldSegment[]
  signedIn: boolean | null
  onSignIn?: (provider: AuthProvider) => void
  authError?: string | null
  pendingQuickAdd: boolean
  accountAdAside?: Child
  onPrivacy: () => void
  onAuthor: () => void
}

/** The native door: the wordmark, Library headline and full-width
 *  provider actions — Apple first on iOS, Google first on Android, where an
 *  Apple button leading the list reads as someone else's app. */
export default function Welcome({ regions, signedIn, onSignIn, authError, pendingQuickAdd, accountAdAside, onPrivacy, onAuthor }: Props) {
  const [first, second] = regions ?? []
  const divided = first && second && (second.x > first.x + first.width || second.y > first.y + first.height)
  const regionStyle = ({ x, y, width, height }: FoldSegment) => ({
    left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`,
  })
  const hero = (
      <div class="native-welcome-focal">
        <span class="native-welcome-logo">
          <img src="/manorama-merged-logo.png" width="760" height="258" alt="manorama" />
        </span>
        <h1><span>Your <em>photographic</em> life.</span> <span>One beautiful <em>Library</em>.</span></h1>
      </div>
  )
  const actions = <>
      {accountAdAside}
      {signedIn === false && onSignIn ? <div class="native-welcome-providers">
        {[...SIGN_IN_PROVIDERS]
          .sort((a, b) => {
            const first = nativeFirstSignInProvider()
            return a.id === first ? -1 : b.id === first ? 1 : 0
          })
          .map(({ id, label, Glyph }) => (
            <button key={id} type="button" class={`native-welcome-provider native-welcome-provider--${id}`} onClick={() => onSignIn(id)}>
              <Glyph />
              <span>Continue with {label}</span>
            </button>
          ))}
      </div> : null}
      {signedIn === null ? <p class="native-welcome-note">Checking your session…</p> : null}
      {authError ? <p class="native-welcome-note" role="alert">{authError}</p> : null}
      {pendingQuickAdd ? <p class="native-welcome-note">Sign in to turn this supported cloud folder into a Manorama gallery.</p> : null}
  </>
  const footer = (
      <footer class="site-footer">
        <button type="button" class="site-footer-link" onClick={onPrivacy}>Privacy Policy</button>
        <p class="site-footer-copy">© 2026 Mahesh Shantaram / <button type="button" onClick={onAuthor}>thecontrarian.in</button></p>
      </footer>
  )
  return (
    <main class="m-owner native-welcome" aria-live="polite" data-welcome-divided={divided || undefined}>
      {divided ? <>
        <div class="native-welcome-pane" style={regionStyle(first)}>{hero}{footer}</div>
        <div class="native-welcome-pane" style={regionStyle(second)}>{actions}</div>
      </> : <>{hero}{actions}{footer}</>}
    </main>
  )
}
