import { describe, expect, test } from 'bun:test'
import { setAndroidImmersiveViewing } from './system-bars'

const recorder = (fail = false) => {
  const calls: string[] = []
  const controller = {
    hide: async () => { calls.push('hide'); if (fail) throw new Error('no bridge') },
    show: async () => { calls.push('show'); if (fail) throw new Error('no bridge') },
  }
  return { calls, controller }
}

describe('Android immersive viewing', () => {
  test('hides the system bars only on Android while a gallery is open', async () => {
    const { calls, controller } = recorder()
    await setAndroidImmersiveViewing(true, controller, 'android')
    expect(calls).toEqual(['hide'])

    await setAndroidImmersiveViewing(false, controller, 'android')
    expect(calls).toEqual(['hide', 'show'])
  })

  test('never touches iOS or the web preview', async () => {
    const { calls, controller } = recorder()
    await setAndroidImmersiveViewing(true, controller, 'ios')
    await setAndroidImmersiveViewing(false, controller, 'ios')
    await setAndroidImmersiveViewing(true, controller, 'web')
    expect(calls).toEqual([])
  })

  test('a failing native call is swallowed, never thrown into the viewer', async () => {
    const { calls, controller } = recorder(true)
    await setAndroidImmersiveViewing(true, controller, 'android')
    await setAndroidImmersiveViewing(false, controller, 'android')
    expect(calls).toEqual(['hide', 'show'])
  })
})
