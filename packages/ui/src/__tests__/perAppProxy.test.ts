import { describe, expect, it } from 'vitest'
import { excludeCommonCnApps } from '../perAppProxy'

const douyin = { label: '抖音', packageName: 'com.ss.android.ugc.aweme' }
const wechat = { label: '微信', packageName: 'com.tencent.mm' }
const chrome = { label: 'Chrome', packageName: 'com.android.chrome' }

describe('excludeCommonCnApps', () => {
  it('matches only installed packages with exact casing, regardless of display name', () => {
    const apps = [chrome, douyin, { label: 'Alipay', packageName: 'com.eg.android.AlipayGphone' },
      { label: '微信', packageName: 'com.tencent.mm.clone' }, { label: 'Railway', packageName: 'com.mobileticket' }]
    expect(excludeCommonCnApps({ mode: 'all', packages: [] }, apps)).toEqual({
      config: { mode: 'exclude', packages: [douyin.packageName, 'com.eg.android.AlipayGphone'] }, count: 2,
    })
  })

  it('matches the lite, live, video and marketplace app variants by exact package name', () => {
    const packages = [
      'com.ss.android.ugc.aweme.lite', 'com.ss.android.ugc.live', 'com.ss.android.article.video',
      'com.kuaishou.nebula', 'com.taobao.idlefish',
    ]
    const apps = [...packages, 'com.ss.android.ugc.aweme.lite.clone'].map((packageName) => ({ packageName, label: 'App' }))
    expect(excludeCommonCnApps({ mode: 'all', packages: [] }, apps)).toEqual({
      config: { mode: 'exclude', packages }, count: packages.length,
    })
  })

  it('merges existing selections, deduplicates and counts matched apps even on repeated taps', () => {
    const current = { mode: 'include' as const, packages: [chrome.packageName, chrome.packageName, wechat.packageName] }
    const apps = [douyin, wechat, douyin]
    const result = excludeCommonCnApps(current, apps)
    expect(result).toEqual({
      config: { mode: 'exclude', packages: [chrome.packageName, wechat.packageName, douyin.packageName] }, count: 2,
    })
    expect(excludeCommonCnApps(result!.config, apps)).toEqual(result)
    expect(current.packages).toEqual([chrome.packageName, chrome.packageName, wechat.packageName])
  })

  it('leaves the current selection and mode unchanged when there are no matches', () => {
    const current = { mode: 'include' as const, packages: [chrome.packageName] }
    expect(excludeCommonCnApps(current, [])).toBeUndefined()
    expect(excludeCommonCnApps(current, [chrome])).toBeUndefined()
    expect(current).toEqual({ mode: 'include', packages: [chrome.packageName] })
  })
})
