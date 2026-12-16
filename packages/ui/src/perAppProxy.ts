import type { InstalledAppInfo, PerAppProxyConfig } from '@prismflow/core'

const COMMON_CHINA_ANDROID_PACKAGES: ReadonlySet<string> = new Set([
  'com.ss.android.ugc.aweme', 'com.tencent.mm', 'com.eg.android.AlipayGphone', 'com.tencent.mobileqq',
  'com.taobao.taobao', 'com.tmall.wireless', 'com.jingdong.app.mall', 'com.xunmeng.pinduoduo',
  'com.sankuai.meituan', 'com.dianping.v1', 'com.autonavi.minimap', 'com.baidu.BaiduMap',
  'tv.danmaku.bili', 'com.xingin.xhs', 'com.sina.weibo', 'com.netease.cloudmusic', 'com.tencent.qqmusic',
  'com.sdu.didi.psnger', 'com.MobileTicket', 'com.unionpay', 'com.icbc', 'com.chinamworld.main',
  'com.android.bankabc', 'com.chinamworld.bocmbci', 'cmb.pb', 'com.bankcomm.Bankcomm',
  'me.ele', 'com.zhihu.android', 'com.ss.android.article.news', 'com.smile.gifmaker', 'com.douban.frodo',
  'cn.wps.moffice_eng', 'com.alibaba.android.rimet', 'com.tencent.wework', 'com.ss.android.lark', 'ctrip.android.view',
  'com.ss.android.ugc.aweme.lite', 'com.ss.android.ugc.live', 'com.ss.android.article.video',
  'com.kuaishou.nebula', 'com.taobao.idlefish',
])

export function excludeCommonCnApps(current: PerAppProxyConfig, apps: readonly InstalledAppInfo[]) {
  const matched = new Set<string>()
  for (const { packageName } of apps) {
    if (COMMON_CHINA_ANDROID_PACKAGES.has(packageName)) matched.add(packageName)
  }
  if (!matched.size) return undefined
  const packages = [...new Set([...current.packages, ...matched])]
  const config: PerAppProxyConfig = { mode: 'exclude', packages }
  return { config, count: matched.size }
}
