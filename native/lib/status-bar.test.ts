import { describe, expect, test } from 'bun:test'
import { createStatusBarGround, type Ground } from './status-bar'

const recorder = () => {
  const painted: Ground[] = []
  return { painted, bar: createStatusBarGround(async (ground) => { painted.push(ground) }) }
}

describe('status bar ground', () => {
  test('a gallery canvas outranks the owner theme in both directions', async () => {
    const { painted, bar } = recorder()
    await bar.theme('dark')
    await bar.stage('light')
    await bar.stage(null)
    await bar.theme('light')
    await bar.stage('dark')
    await bar.stage(null)
    expect(painted).toEqual(['dark', 'light', 'dark', 'light', 'dark', 'light'])
  })

  test('the picker is dark over a light canvas and gives it back', async () => {
    const { painted, bar } = recorder()
    await bar.stage('light')
    await bar.picker(true)
    await bar.theme('light')
    await bar.picker(false)
    expect(painted).toEqual(['light', 'dark', 'light'])
  })

  test('a refused paint never escapes', async () => {
    const bar = createStatusBarGround(async () => { throw new Error('no plugin') })
    await bar.theme('light')
  })
})
