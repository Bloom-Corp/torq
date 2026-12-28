import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PATCH_REASONS, type ReleaseResponse } from 'torq-protocol'
import { PatchLine } from '@/components/release-panels'
import { copy } from '@/copy'

/** The line's text for these days, without the tags around it. Empty when there is no line. */
function line(days: { downloaded: number; patches?: Record<string, number> }[], range = 14): string {
  const data = { days } as unknown as ReleaseResponse
  return renderToStaticMarkup(<PatchLine data={data} range={range} />).replace(/<[^>]*>/g, '')
}

describe('the patch line on a release page', () => {
  test('says how many downloads tried a patch, and how many of those fell back, by reason', () => {
    const patches = { patch: 3822, 'patch:network': 30, 'patch:base': 88 }
    expect(line([{ downloaded: 8000, patches }])).toBe(
      'Patches: tried on 3,940 of 8,000 downloads (49%); 118 of those (3%) fell back to the full update: ' +
        'installed file did not match (88), connection failed (30).',
    )
  })

  test('says when none fell back, and counts one download as one', () => {
    expect(line([{ downloaded: 1, patches: { patch: 1 } }])).toBe(
      'Patches: tried on 1 of 1 download (100%); none fell back to the full update.',
    )
  })

  test('counts the days of the range only', () => {
    const days = [
      { downloaded: 9, patches: { 'patch:base': 9 } },
      ...Array.from({ length: 7 }, () => ({ downloaded: 1 })),
    ]
    expect(line(days, 7)).toBe('')
    expect(line(days, 14)).toContain('tried on 9 of 16 downloads')
  })

  test('is left out when no patch was tried', () => {
    expect(line([{ downloaded: 10 }])).toBe('')
  })

  test('has plain words for every reason a patch can fail with', () => {
    const failures = PATCH_REASONS.filter((reason) => reason !== 'patch')
    expect(Object.keys(copy.release.patches.reasons).sort()).toEqual([...failures].sort())
  })
})
