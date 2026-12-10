import { describe, expect, test } from 'bun:test'
import { OpsFunnel } from './Funnel'

const cohort = (week: string, counts: { signedUp: number; firstGallery7d: number; shared7d: number; returnedW2: number; onNative: number }) => ({
  week,
  ...counts,
  byProvider: {},
  byVia: {},
})

describe('OpsFunnel outcome shares', () => {
  test('the summary uses shares of signups and chooses the biggest drop on that population', () => {
    const html = String(<OpsFunnel funnel={[cohort('2027-06-07', {
      signedUp: 100,
      firstGallery7d: 90,
      shared7d: 50,
      returnedW2: 11,
      onNative: 5,
    })]} />)
    expect(html).toContain('Outcomes as shares of all 100 signups')
    expect(html).toMatch(/90%[\s\S]*50%[\s\S]*11%[\s\S]*5%/)
    // Sequential conversion would misleadingly mark Returned W2: 11/50
    // is a much larger relative loss than 50/90. In shares of signups the
    // first-gallery-to-shared loss is larger (40 points vs 39).
    expect(html).toContain('biggest drop: Shared ≤7d')
    expect(html).not.toContain('biggest drop: Returned W2')
  })

  test('outcome percentages are shares of signups — 2 of 10 and 8 of 10 render 20% and 80%', () => {
    const html = String(<OpsFunnel funnel={[cohort('2027-06-07', {
      signedUp: 10,
      firstGallery7d: 2,
      shared7d: 8,
      returnedW2: 4,
      onNative: 1,
    })]} />)
    expect(html).toContain('Outcomes as shares of all 10 signups')
    expect(html).toMatch(/<span>20%<\/span><span> → 80%<\/span>/)
  })

  test('zero signups render empty shares and no drop marker', () => {
    const html = String(<OpsFunnel funnel={[cohort('2027-06-07', {
      signedUp: 0,
      firstGallery7d: 0,
      shared7d: 0,
      returnedW2: 0,
      onNative: 0,
    })]} />)
    expect(html).toContain('Outcomes as shares of all 0 signups')
    expect(html).toContain('<span>—</span>')
    expect(html).not.toContain('ops-drop-mark')
  })

  test('the drop marker is absent when no outcome decreases', () => {
    const html = String(<OpsFunnel funnel={[cohort('2027-06-07', {
      signedUp: 10,
      firstGallery7d: 10,
      shared7d: 10,
      returnedW2: 10,
      onNative: 10,
    })]} />)
    expect(html).not.toContain('ops-drop-mark')
  })
})
