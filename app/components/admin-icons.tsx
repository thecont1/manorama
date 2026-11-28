/**
 * The dashboard's icon set, shared by the web workbench and the native account
 * screen. Both surfaces offer the same actions on a gallery — copy its link,
 * open its cloud folder, refresh it from that folder, remove it — so the
 * drawings live here once, on the same 24px grid, and cannot drift apart.
 *
 * Every icon is decorative: the button that carries it supplies the accessible
 * name, which is also what keeps the two surfaces' controls identical to a
 * screen reader.
 */

export const CopyIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="8" y="8" width="11" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5" />
    <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v10A1.5 1.5 0 0 0 5.5 17H8" fill="none" stroke="currentColor" stroke-width="1.5" />
  </svg>
)

export const TrashIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M5 7h14M10 4h4l1 3H9l1-3ZM8 7l.7 13h6.6L16 7M10 10v7M14 10v7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

export const OpenIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M14 4h6v6M20 4l-9 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M19 13v5.5A1.5 1.5 0 0 1 17.5 20h-11A1.5 1.5 0 0 1 5 18.5v-11A1.5 1.5 0 0 1 6.5 6H12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

export const RefreshIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" width="15" height="15">
    <path d="M4 12a8 8 0 0 1 13.66-5.66L20 8M20 4v4h-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M20 12a8 8 0 0 1-13.66 5.66L4 16M4 20v-4h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

export const SourceIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3.5 8.5v9A1.5 1.5 0 0 0 5 19h14a1.5 1.5 0 0 0 1.5-1.5v-8A1.5 1.5 0 0 0 19 8h-7.5L9.5 5.5A1.5 1.5 0 0 0 8.5 5H5a1.5 1.5 0 0 0-1.5 1.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
    <path d="M3.5 8.5h17" fill="none" stroke="currentColor" stroke-width="1.5" />
  </svg>
)

export const ReorderIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 8h13M14 4.5 17.5 8 14 11.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M20 16H7M10 12.5 6.5 16l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

/* The chain-link glyph the Share row carries in the card menu. */
export const LinkIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.7 1.7M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.7-1.7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

export const CloseIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
)

/* The Quiet view toggle — a crossed type glyph: the words go away, the
   photographs stay. Filled rather than stroked, so it reads at 18px inside
   the round rail button. */
export const QuietIcon = () => (
  <svg viewBox="0 0 512 512" aria-hidden="true" width="22" height="22" fill="currentColor" stroke="currentColor" stroke-width="30" stroke-linecap="round" stroke-linejoin="round">
    <path d="M 36.01223241590214 59.49847094801223 Q 21.137614678899084 50.103975535168196 9.394495412844037 62.62996941896024 Q 0 77.5045871559633 12.525993883792049 89.24770642201835 L 475.98776758409787 452.50152905198775 L 475.98776758409787 452.50152905198775 Q 490.86238532110093 461.8960244648318 502.60550458715596 449.37003058103977 Q 512 434.4954128440367 499.47400611620793 422.7522935779817 L 284.1834862385321 254.43425076452598 L 284.1834862385321 254.43425076452598 L 318.62996941896023 130.7400611620795 L 318.62996941896023 130.7400611620795 L 399.26605504587155 130.7400611620795 L 399.26605504587155 130.7400611620795 L 394.56880733944956 149.5290519877676 L 394.56880733944956 149.5290519877676 Q 392.2201834862385 159.70642201834863 397.70030581039754 168.31804281345566 Q 402.3975535168196 176.9296636085627 412.5749235474006 180.0611620795107 Q 423.53516819571865 182.40978593272172 432.1467889908257 176.9296636085627 Q 439.97553516819573 172.23241590214067 443.1070336391437 162.05504587155963 L 451.71865443425077 127.6085626911315 L 451.71865443425077 127.6085626911315 Q 455.6330275229358 108.81957186544342 444.6727828746177 94.72782874617737 Q 434.4954128440367 81.41896024464832 415.70642201834863 80.63608562691131 L 299.84097859327215 80.63608562691131 L 299.84097859327215 80.63608562691131 L 299.84097859327215 80.63608562691131 L 299.84097859327215 80.63608562691131 L 165.96941896024464 80.63608562691131 L 165.96941896024464 80.63608562691131 Q 152.6605504587156 80.63608562691131 142.48318042813455 88.46483180428135 Q 132.30581039755353 96.29357798165138 129.1743119266055 108.81957186544342 L 124.4770642201835 129.1743119266055 L 124.4770642201835 129.1743119266055 L 36.01223241590214 59.49847094801223 L 36.01223241590214 59.49847094801223 Z M 167.53516819571865 162.83792048929664 Q 167.53516819571865 162.83792048929664 167.53516819571865 162.05504587155963 L 167.53516819571865 162.05504587155963 L 167.53516819571865 162.05504587155963 Q 167.53516819571865 162.05504587155963 167.53516819571865 162.05504587155963 L 175.36391437308868 130.7400611620795 L 175.36391437308868 130.7400611620795 L 266.96024464831805 130.7400611620795 L 266.96024464831805 130.7400611620795 L 241.12538226299694 220.77064220183487 L 241.12538226299694 220.77064220183487 L 167.53516819571865 162.83792048929664 L 167.53516819571865 162.83792048929664 Z M 261.480122324159 332.7217125382263 L 219.20489296636086 299.0581039755352 L 261.480122324159 332.7217125382263 L 219.20489296636086 299.0581039755352 L 195.71865443425077 381.2599388379205 L 195.71865443425077 381.2599388379205 L 155.79204892966362 381.2599388379205 L 155.79204892966362 381.2599388379205 Q 144.83180428134557 381.2599388379205 137.78593272171253 388.3058103975535 Q 130.7400611620795 395.35168195718654 130.7400611620795 406.3119266055046 Q 130.7400611620795 417.27217125382265 137.78593272171253 424.31804281345563 Q 144.83180428134557 431.3639143730887 155.79204892966362 431.3639143730887 L 281.0519877675841 431.3639143730887 L 281.0519877675841 431.3639143730887 Q 292.01223241590213 431.3639143730887 299.0581039755352 424.31804281345563 Q 306.1039755351682 417.27217125382265 306.1039755351682 406.3119266055046 Q 306.1039755351682 395.35168195718654 299.0581039755352 388.3058103975535 Q 292.01223241590213 381.2599388379205 281.0519877675841 381.2599388379205 L 248.17125382262998 381.2599388379205 L 248.17125382262998 381.2599388379205 L 261.480122324159 332.7217125382263 L 261.480122324159 332.7217125382263 Z" />
  </svg>
)

/* The Tabler cog the Settings pill carries. Sizing stays on the element —
   admin-settings-pill has no svg rule, so attribute-less would fill the
   44px button instead of sitting at 20px like its siblings. The 2px stroke
   sits level with the filled Quiet glyph beside it in the rail. */
export const FolderIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M3 7a2 2 0 0 1 2 -2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z" />
  </svg>
)

export const SettingsIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065z" />
    <path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />
  </svg>
)