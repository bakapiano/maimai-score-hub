import { ICONS } from '../../utils/icons'
import {
  BadgeFilter,
  BadgeFilterKind,
  cycleBadgeFilter,
  ScoreSummaryPayload,
} from '../../utils/plate'

const CARD_COLLAPSED_RANKS = ['SSS+', 'SSS']
const CARD_COLLAPSED_FC = ['ap', 'fc']
const SECTION_COLLAPSED_RANKS = ['SSS+', 'SSS']
const SECTION_COLLAPSED_FC = ['ap', 'fc']

interface StatRowItem {
  kind: BadgeFilterKind
  bucket: string
  label: string
  asset: string
  count: number
  total: number
  active: 'include' | 'exclude' | ''
}

Component({
  properties: {
    mode: { type: String, value: 'card' }, // 'card' | 'section'
    title: { type: String, value: '' },
    summary: { type: Object, value: {} },
    filter: { type: Object, value: {} },
    defaultExpanded: { type: Boolean, value: false },
  },

  data: {
    rankExpanded: false,
    statusExpanded: false,
    sectionExpanded: false,
    rankItems: [] as StatRowItem[],
    statusItems: [] as StatRowItem[],
    sectionItems: [] as StatRowItem[],
    totalText: 0,
    averageText: '-',
    plusIcon: ICONS.plusBlue,
    minusIcon: ICONS.minusBlue,
  },

  observers: {
    'summary, filter, mode, rankExpanded, statusExpanded, sectionExpanded'(
      this: WechatMiniprogram.Component.TrivialInstance,
    ) {
      this.rebuild()
    },
  },

  lifetimes: {
    attached(this: WechatMiniprogram.Component.TrivialInstance) {
      const def = Boolean(this.properties.defaultExpanded)
      this.setData(
        { rankExpanded: def, statusExpanded: def, sectionExpanded: def },
        () => this.rebuild(),
      )
    },
  },

  methods: {
    rebuild(this: WechatMiniprogram.Component.TrivialInstance) {
      const s = this.properties.summary as ScoreSummaryPayload | null
      if (!s || !Array.isArray(s.ranks)) {
        this.setData({ rankItems: [], statusItems: [], sectionItems: [], totalText: 0, averageText: '-' })
        return
      }
      const f = this.properties.filter as BadgeFilter | null
      const activeOf = (kind: BadgeFilterKind, bucket: string): 'include' | 'exclude' | '' =>
        f && f.kind === kind && f.bucket === bucket ? f.mode : ''

      const ranks = s.ranks
      const fcs = s.fcCounts || []
      const fss = s.fsCounts || []

      if (this.properties.mode === 'section') {
        const exp = Boolean(this.data.sectionExpanded)
        const rList = exp ? ranks : ranks.filter((r) => SECTION_COLLAPSED_RANKS.includes(r.key))
        const fcList = exp ? fcs : fcs.filter((c) => SECTION_COLLAPSED_FC.includes(c.key))
        const fsList = exp ? fss : []
        const sectionItems: StatRowItem[] = [
          ...rList.map((r) => ({
            kind: 'rank' as BadgeFilterKind,
            bucket: r.key,
            label: r.key,
            asset: r.asset,
            count: r.count,
            total: r.total,
            active: activeOf('rank', r.key),
          })),
          ...fcList.map((c) => ({
            kind: 'fc' as BadgeFilterKind,
            bucket: c.key,
            label: c.label,
            asset: c.asset,
            count: c.count,
            total: c.total,
            active: activeOf('fc', c.key),
          })),
          ...fsList.map((c) => ({
            kind: 'fs' as BadgeFilterKind,
            bucket: c.key,
            label: c.label,
            asset: c.asset,
            count: c.count,
            total: c.total,
            active: activeOf('fs', c.key),
          })),
        ]
        this.setData({
          sectionItems,
          totalText: s.total,
          averageText: s.averageText || '-',
        })
        return
      }

      const rExp = Boolean(this.data.rankExpanded)
      const sExp = Boolean(this.data.statusExpanded)

      const rankItems: StatRowItem[] = (rExp ? ranks : ranks.filter((r) => CARD_COLLAPSED_RANKS.includes(r.key))).map(
        (r) => ({
          kind: 'rank',
          bucket: r.key,
          label: r.key,
          asset: r.asset,
          count: r.count,
          total: r.total,
          active: activeOf('rank', r.key),
        }),
      )
      const statusItems: StatRowItem[] = [
        ...(sExp ? fcs : fcs.filter((c) => CARD_COLLAPSED_FC.includes(c.key))).map((c) => ({
          kind: 'fc' as BadgeFilterKind,
          bucket: c.key,
          label: c.label,
          asset: c.asset,
          count: c.count,
          total: c.total,
          active: activeOf('fc', c.key),
        })),
        ...(sExp ? fss : []).map((c) => ({
          kind: 'fs' as BadgeFilterKind,
          bucket: c.key,
          label: c.label,
          asset: c.asset,
          count: c.count,
          total: c.total,
          active: activeOf('fs', c.key),
        })),
      ]
      this.setData({
        rankItems,
        statusItems,
        totalText: s.total,
        averageText: s.averageText || '-',
      })
    },

    onToggleRankExpand(this: WechatMiniprogram.Component.TrivialInstance) {
      this.setData({ rankExpanded: !this.data.rankExpanded })
    },

    onToggleStatusExpand(this: WechatMiniprogram.Component.TrivialInstance) {
      this.setData({ statusExpanded: !this.data.statusExpanded })
    },

    onToggleSectionExpand(this: WechatMiniprogram.Component.TrivialInstance) {
      this.setData({ sectionExpanded: !this.data.sectionExpanded })
    },

    onTapStat(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.TouchEvent,
    ) {
      const ds = e.currentTarget.dataset as { kind?: BadgeFilterKind; bucket?: string }
      if (!ds.kind || !ds.bucket) return
      const current = (this.properties.filter as BadgeFilter | null) || null
      const next = cycleBadgeFilter(current, ds.kind, ds.bucket)
      this.triggerEvent('filterchange', { filter: next })
    },
  },
})
