import type { LaunchPolicy } from '../lib/offline-key-store'

export function LibraryUnlock({ policy, online }: { policy: LaunchPolicy | null; online: () => void }) {
  return <main class="desktop-shell">
    <div class="desktop-titlebar" data-tauri-drag-region />
    {!policy ? <p role="status" class="desktop-notice">Checking Library protection…</p> :
      policy === 'repair' ? <p role="alert" class="desktop-notice">Library needs repair. Your files have not been replaced.</p> :
      <section class="library-storage-error">
        <h1 role="alert">Secure storage unavailable</h1>
        <p>Hidden galleries will stay locked.</p>
        <button type="button" onClick={online}>Continue online</button>
      </section>}
  </main>
}
