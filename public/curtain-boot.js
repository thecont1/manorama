/* The gallery curtain's dismissal listeners live in the viewer island, so a
 * tap or upward swipe landing before hydration used to die silently — or sit
 * invisible in a replay queue — while the veil looked dead on stage. Registered
 * at parse time, this is the pre-hydration half of the gesture: a real tap or
 * upward swipe starts the same dissolve immediately.
 *
 * Once hydrated, the island's own handlers run on the curtain in the target
 * phase before these document-level bubble listeners and mark the veil `fading`
 * synchronously, so the boot path never double-fires. A swipe can also straddle
 * hydration — start before it, end after — which the island's own tracking
 * misses entirely; the dismissal is then handed over through the synchronous
 * `manorama:curtain-dismiss` event so the island's entry state never drifts
 * from the veil. The pointer bookkeeping mirrors the island's own suppression
 * rule — a click released after a >12px drag is not a tap. If the island
 * arrives mid-dissolve its remount path treats the fading veil as entry; the
 * timer here hides it even when the island never arrives. script-src 'self'
 * forbids inline script, so this loads from /public. */
(function () {
  var pointerStart = null
  var suppressClick = false
  var dismiss = function (curtain) {
    if (!curtain || curtain.hidden || curtain.classList.contains('fading')) return
    // A mounted island owns both the dissolve and the gallery-entry state.
    // dispatchEvent is synchronous: when the island is live, its listener
    // has already run the island dismissal — `fading` is set — by the time
    // this call returns, and the direct path below no-ops. When nothing
    // hears the event the island has not mounted, and boot runs the
    // dissolve itself.
    curtain.dispatchEvent(new CustomEvent('manorama:curtain-dismiss'))
    if (curtain.classList.contains('fading')) return
    if (document.activeElement === curtain) curtain.blur()
    curtain.setAttribute('aria-hidden', 'true')
    curtain.classList.add('fading')
    var finished = false
    var finish = function () {
      if (finished) return
      finished = true
      window.clearTimeout(finishTimer)
      curtain.removeEventListener('transitionend', onFadeEnd)
      curtain.classList.remove('fading')
      curtain.hidden = true
      document.body.classList.add('gallery-entered')
    }
    var onFadeEnd = function (event) {
      if (event.target === curtain && event.propertyName === 'opacity') finish()
    }
    curtain.addEventListener('transitionend', onFadeEnd)
    // The dissolve is 1.1s — the timer is only a backstop for engines that
    // drop transitionend on an interrupted backdrop-filter.
    var finishTimer = window.setTimeout(finish, 1400)
  }
  document.addEventListener('pointerdown', function (event) {
    var target = event.target
    var curtain = target && target.closest ? target.closest('[data-curtain]') : null
    if (curtain) {
      pointerStart = { x: event.clientX, y: event.clientY, id: event.pointerId, curtain: curtain }
    }
  })
  document.addEventListener('pointerup', function (event) {
    if (!pointerStart || pointerStart.id !== event.pointerId) return
    var horizontal = Math.abs(event.clientX - pointerStart.x)
    var upward = pointerStart.y - event.clientY
    suppressClick = horizontal > 12 || Math.abs(upward) > 12
    var curtain = pointerStart.curtain
    pointerStart = null
    // The island's own rule: a ≥48px upward swipe dismisses. The drag still
    // suppresses the click it would otherwise produce.
    if (upward >= 48 && upward > horizontal * 1.25) dismiss(curtain)
  })
  document.addEventListener('click', function (event) {
    if (suppressClick) { suppressClick = false; return }
    var target = event.target
    var curtain = target && target.closest ? target.closest('[data-curtain]') : null
    if (!curtain) return
    dismiss(curtain)
  })
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' && event.key !== ' ') return
    var target = event.target
    var curtain = target && target.closest ? target.closest('[data-curtain]') : null
    if (!curtain) return
    event.preventDefault()
    dismiss(curtain)
  })
  // Older touch engines do not pair a swipe with pointer events; the same
  // intent dismisses there too. A qualifying pointer swipe has already put the
  // veil in `fading`, so this second path is inert where both exist.
  var touchStart = null
  document.addEventListener('touchstart', function (event) {
    var target = event.target
    var curtain = target && target.closest ? target.closest('[data-curtain]') : null
    var touch = event.touches && event.touches[0]
    touchStart = curtain && touch ? { y: touch.clientY, curtain: curtain } : null
  }, { passive: true })
  document.addEventListener('touchend', function (event) {
    if (!touchStart) return
    var start = touchStart
    touchStart = null
    var touch = event.changedTouches && event.changedTouches[0]
    if (!touch) return
    if (start.y - touch.clientY >= 48) dismiss(start.curtain)
  }, { passive: true })
})()
